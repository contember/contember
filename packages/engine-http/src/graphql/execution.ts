import {
	DocumentNode,
	execute,
	ExecutionResult,
	GraphQLError,
	GraphQLSchema,
	Kind,
	OperationTypeNode,
	parse,
	validate,
	validateSchema,
} from 'graphql'
import { LRUCache } from '@contember/utilities'
import { createHash } from 'node:crypto'
import { Request, Response } from 'koa'
import { logger } from '@contember/logger'
import { ForbiddenError } from '@contember/graphql-utils'
import { UserError } from '@contember/engine-content-api'
import { QueryAbortedError, RequestMemoryBudget, RequestMemoryBudgetExceededError } from '@contember/database'
import { execute as executeJson, ResolverMap, ScalarMap, Schema as JsonSchema, validate as validateJson } from '@contember/graphql-json'

export interface GraphQLListener<Context> {
	onStart?: (ctx: {}) => Omit<GraphQLListener<Context>, 'onStart'> | void
	onExecute?: (ctx: {
		context: Context
		document: DocumentNode
		operation: OperationTypeNode
	}) => Omit<GraphQLListener<Context>, 'onStart' | 'onExecute'> | void
	onResponse?: (ctx: {
		response: any
		context: Context
	}) => Omit<GraphQLListener<Context>, 'onStart' | 'onExecute' | 'onResponse'> | void
	onShutdown?: (ctx: {
		response: any
	}) => Omit<GraphQLListener<Context>, 'onStart' | 'onExecute' | 'onResponse' | 'onShutdown'> | void
}

/** The GraphQL engine a handler runs on. */
export interface GraphQLExecutor<Context> {
	validateSchema(): readonly GraphQLError[]
	validate(document: DocumentNode): readonly GraphQLError[]
	execute(args: {
		document: DocumentNode
		operationName: string | null
		variableValues: Record<string, unknown> | undefined
		contextValue: Context
	}): Promise<Pick<ExecutionResult, 'data' | 'errors'>>
}

export const createGraphQLJsExecutor = <Context>(schema: GraphQLSchema): GraphQLExecutor<Context> => ({
	validateSchema: () => validateSchema(schema),
	validate: document => validate(schema, document),
	execute: async args => await execute({ schema, ...args }),
})

export const createGraphQLJsonExecutor = <Context>(
	{ schema, resolvers, scalars }: { schema: JsonSchema; resolvers: readonly ResolverMap<Context>[]; scalars: ScalarMap },
): GraphQLExecutor<Context> => ({
	// the content builder output is validated as a graphql-js schema in tests; there is no runtime schema validation
	validateSchema: () => [],
	validate: document => validateJson(schema, document, { scalars }),
	execute: async ({ document, operationName, variableValues, contextValue }) =>
		await executeJson({ schema, document, resolvers, scalars, operationName: operationName ?? undefined, variableValues, contextValue }),
})

interface FactoryArgs<Context> {
	executor: GraphQLExecutor<Context>
	listeners: GraphQLListener<Context>[]
	getMemoryBudget?: (context: Context) => RequestMemoryBudget | undefined
}

export type GraphQLQueryHandler<Context> = (
	args: { request: Request; response: Response; createContext: ({}: { operation: OperationTypeNode; queryHash: string }) => Context },
) => any

const memoryBudgetErrorCode = 'RESOURCE_EXHAUSTED'
// nginx's code for a request the client closed before the response; nobody reads the body, it only labels logs and metrics.
const clientClosedRequestStatus = 499

const hitCacheMaxAgeSeconds = 10 * 60
const documentCacheMaxAgeSeconds = hitCacheMaxAgeSeconds * 10
const pruneIntervalSeconds = documentCacheMaxAgeSeconds / 2
const documentCacheMax = 100
const hitCacheMax = documentCacheMax * 2

export const createGraphQLQueryHandler = <Context>({
	executor,
	listeners,
	getMemoryBudget,
}: FactoryArgs<Context>): GraphQLQueryHandler<Context> => {
	let schemaValidated = false
	const hitCache = new LRUCache<string, true>(hitCacheMax, { ttl: hitCacheMaxAgeSeconds * 1000 })
	const documentCache = new LRUCache<string, DocumentNode>(documentCacheMax, { ttl: documentCacheMaxAgeSeconds * 1000 })
	let lastPrune = Date.now()

	return async ({ request, response, createContext }) => {
		const now = Date.now()
		if ((now - lastPrune) > pruneIntervalSeconds * 1000) {
			documentCache.purgeStale()
			lastPrune = now
		}
		const listenersQueue = [...listeners]

		listenersQueue.forEach(it => {
			it.onStart && listenersQueue.push(it.onStart({}) || {})
		})

		const respond = (code: number, data: any) => {
			response.status = code
			response.body = JSON.stringify(data)
			response.set('Content-type', 'application/json')

			listenersQueue.forEach(it => {
				it.onShutdown && listenersQueue.push(it.onShutdown({ response: data }) || {})
			})
		}
		try {
			if (!schemaValidated) {
				const validationResult = executor.validateSchema()
				if (validationResult.length) {
					return respond(400, {
						errors: validationResult,
					})
				}
				schemaValidated = true
			}
			const resolvedRequest = request.method === 'POST' ? (request.body as any) : request.query
			if (!resolvedRequest.query) {
				return respond(400, {
					errors: [{ message: 'Missing request query' }],
				})
			}
			const queryHash = createHash('md5').update(resolvedRequest.query).digest('hex')
			let doc = documentCache.get(queryHash)
			if (!doc) {
				doc = parse(resolvedRequest.query)
				const validationResult = executor.validate(doc)
				if (validationResult.length) {
					return respond(400, { errors: validationResult })
				}
				if (hitCache.get(queryHash)) {
					documentCache.set(queryHash, doc)
				}
				hitCache.set(queryHash, true)
			}
			const document = doc
			const operationName = resolvedRequest.operationName ?? null
			const operation = resolveOperationType(document, operationName)
			// A GET needs no CORS preflight (a link or an <img> sends one cross-site), so only a POST may change data.
			if (request.method !== 'POST' && operation !== 'query') {
				response.set('Allow', 'POST')
				return respond(405, { errors: [{ message: `Can only perform a ${operation} operation from a POST request.` }] })
			}

			const context = createContext({ operation, queryHash })
			listenersQueue.forEach(it => {
				it.onExecute && listenersQueue.push(it.onExecute({ context, document, operation }) || {})
			})
			const executionResult = await executor.execute({
				document,
				operationName: operationName,
				variableValues: resolvedRequest.variables,
				contextValue: context,
			})
			// GraphQL turns a budget failure inside a nullable resolver into partial data; reject the whole response instead.
			// A mutation reports it in its own result, because sibling mutations may already be committed.
			const result = operation === 'query' && getMemoryBudget?.(context)?.exceeded
				? { data: null, errors: withMemoryBudgetError(executionResult.errors) }
				: executionResult
			listenersQueue.forEach(it => {
				it.onResponse && listenersQueue.push(it.onResponse({ context, response: result }) || {})
			})
			if (result.errors && result.errors.length > 0) {
				const [code, errors] = processErrors(result.errors)
				// An aborted request keeps 499 even with partial data, so logs and metrics count it as the client's cancellation.
				respond(code && (!result.data || code === clientClosedRequestStatus) ? code : 200, { ...result, errors })
			} else {
				respond(200, result)
			}
		} catch (e) {
			if (e instanceof GraphQLError) {
				return respond(e instanceof ForbiddenError ? 403 : 400, { errors: [e] })
			}
			logger.error(e)
			return respond(500, { errors: [{ message: 'Internal error' }] })
		}
	}
}

export const extractOriginalError = (e: Error): Error => {
	if (e instanceof GraphQLError && e.originalError) {
		return extractOriginalError(e.originalError)
	}
	if ('errors' in e && Array.isArray((e as any).errors) && (e as any).errors.length === 1) {
		return extractOriginalError((e as any).errors[0])
	}
	return e
}

const withMemoryBudgetError = (errors: readonly GraphQLError[] = []): readonly GraphQLError[] => {
	if (errors.some(it => extractOriginalError(it) instanceof RequestMemoryBudgetExceededError)) {
		return errors
	}
	// The resolver that hit the budget did not report it (its error was swallowed); the response still must not pass as valid.
	const originalError = new RequestMemoryBudgetExceededError()
	return [...errors, new GraphQLError(originalError.message, { originalError })]
}

const processErrors = (errors: readonly any[]): [number | null, any[]] => {
	const resultErrors = []
	let has400 = false
	let has403 = false
	let has500 = false
	let hasExhaustedMemoryBudget = false
	let hasAborted = false
	for (const error of errors) {
		const originalError = extractOriginalError(error)
		if (originalError instanceof GraphQLError) {
			resultErrors.push(error)
			has400 = true
		} else if (originalError instanceof ForbiddenError) {
			resultErrors.push(error)
			has403 = true
		} else if (originalError instanceof RequestMemoryBudgetExceededError) {
			resultErrors.push({ message: error.message, locations: error.locations, path: error.path, extensions: { code: memoryBudgetErrorCode } })
			hasExhaustedMemoryBudget = true
		} else if (originalError instanceof QueryAbortedError) {
			resultErrors.push({ message: 'Request aborted', locations: error.locations, path: error.path })
			hasAborted = true
		} else if (originalError instanceof UserError) {
			resultErrors.push({ message: error.message, locations: error.locations, path: error.path })
			has400 = true
		} else {
			logger.error(originalError || error)
			resultErrors.push({ message: 'Internal server error', locations: undefined, path: undefined })
			has500 = true
		}
	}
	return [
		has500 ? 500 : hasAborted ? clientClosedRequestStatus : hasExhaustedMemoryBudget ? 422 : has400 ? 400 : has403 ? 403 : null,
		resultErrors,
	]
}

const resolveOperationType = (document: DocumentNode, operationName: string | null): OperationTypeNode => {
	for (const definition of document.definitions) {
		if (definition.kind === Kind.OPERATION_DEFINITION) {
			if (operationName === null || definition.name?.value === operationName) {
				return definition.operation
			}
		}
	}
	throw new GraphQLError('Must provide an operation.')
}
