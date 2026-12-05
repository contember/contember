import { describe, expect, test } from 'bun:test'
import { fetch } from 'bun'
import { once } from 'node:events'
import Koa from 'koa'
import { GraphQLObjectType, GraphQLSchema, GraphQLString } from 'graphql'
import { createLogger, TestLoggerHandler, withLogger } from '@contember/logger'
import { buildSchema, builtInScalars } from '@contember/graphql-json'
import { createGraphQLJsExecutor, createGraphQLJsonExecutor, createGraphQLQueryHandler, GraphQLExecutor } from '../../../src/graphql/execution.js'
import { createRequestBodyMiddleware, defaultJsonBodyLimit } from '../../../src/application/requestBody.js'

type Engine = 'graphql-js' | 'graphql-json'

interface Calls {
	resolved: string[]
	contexts: number
	executed: number
}

const createExecutor = (engine: Engine, calls: Calls): GraphQLExecutor<{}> => {
	const resolve = (field: string) => () => {
		calls.resolved.push(field)
		return field
	}
	if (engine === 'graphql-json') {
		return createGraphQLJsonExecutor<{}>({
			schema: buildSchema('type Query { read: String } type Mutation { write: String } type Subscription { watch: String }'),
			resolvers: [{
				Query: { read: resolve('read') },
				Mutation: { write: resolve('write') },
				Subscription: { watch: resolve('watch') },
			}],
			scalars: builtInScalars,
		})
	}
	return createGraphQLJsExecutor(
		new GraphQLSchema({
			query: new GraphQLObjectType({ name: 'Query', fields: { read: { type: GraphQLString, resolve: resolve('read') } } }),
			mutation: new GraphQLObjectType({ name: 'Mutation', fields: { write: { type: GraphQLString, resolve: resolve('write') } } }),
			subscription: new GraphQLObjectType({ name: 'Subscription', fields: { watch: { type: GraphQLString, resolve: resolve('watch') } } }),
		}),
	)
}

const send = async (engine: Engine, method: 'GET' | 'POST', params: { query: string; operationName?: string }) => {
	const calls: Calls = { resolved: [], contexts: 0, executed: 0 }
	const handler = createGraphQLQueryHandler<{}>({
		executor: createExecutor(engine, calls),
		listeners: [{ onExecute: () => void calls.executed++ }],
	})
	const app = new Koa()
	app.use(createRequestBodyMiddleware(defaultJsonBodyLimit))
	app.use(async context => {
		await withLogger(
			createLogger(new TestLoggerHandler()),
			() =>
				handler({
					request: context.request,
					response: context.response,
					createContext: () => {
						calls.contexts++
						return {}
					},
				}),
		)
	})
	const server = app.listen(0, '127.0.0.1')
	try {
		await once(server, 'listening')
		const address = server.address()
		if (!address || typeof address === 'string') {
			throw new Error('Expected a TCP listener')
		}
		const url = `http://127.0.0.1:${address.port}/`
		const response = method === 'GET'
			? await fetch(`${url}?${new URLSearchParams(params)}`)
			: await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(params) })
		return { status: response.status, allow: response.headers.get('Allow'), body: await response.json(), calls }
	} finally {
		await new Promise<void>((resolve, reject) => {
			server.close(error => error ? reject(error) : resolve())
			server.closeAllConnections()
		})
	}
}

describe.each<Engine>(['graphql-js', 'graphql-json'])('on %s', engine => {
	test('a GET query is executed', async () => {
		const { status, body, calls } = await send(engine, 'GET', { query: '{ read }' })
		expect({ status, body, resolved: calls.resolved }).toEqual({ status: 200, body: { data: { read: 'read' } }, resolved: ['read'] })
	})

	test('a GET mutation answers 405 with Allow: POST and is not executed', async () => {
		const { status, allow, body, calls } = await send(engine, 'GET', { query: 'mutation { write }' })
		expect({ status, allow, body }).toEqual({
			status: 405,
			allow: 'POST',
			body: { errors: [{ message: 'Can only perform a mutation operation from a POST request.' }] },
		})
		expect(calls).toEqual({ resolved: [], contexts: 0, executed: 0 })
	})

	test('a GET subscription answers 405 and is not executed', async () => {
		const { status, allow, body, calls } = await send(engine, 'GET', { query: 'subscription { watch }' })
		expect({ status, allow, body }).toEqual({
			status: 405,
			allow: 'POST',
			body: { errors: [{ message: 'Can only perform a subscription operation from a POST request.' }] },
		})
		expect(calls).toEqual({ resolved: [], contexts: 0, executed: 0 })
	})

	test('a GET that selects the mutation of a multi-operation document by operationName is rejected', async () => {
		const query = 'query Read { read } mutation Write { write }'
		const rejected = await send(engine, 'GET', { query, operationName: 'Write' })
		expect({ status: rejected.status, resolved: rejected.calls.resolved }).toEqual({ status: 405, resolved: [] })
		const allowed = await send(engine, 'GET', { query, operationName: 'Read' })
		expect({ status: allowed.status, body: allowed.body }).toEqual({ status: 200, body: { data: { read: 'read' } } })
	})

	test('a POST mutation is executed', async () => {
		const { status, body, calls } = await send(engine, 'POST', { query: 'mutation { write }' })
		expect({ status, body, resolved: calls.resolved }).toEqual({ status: 200, body: { data: { write: 'write' } }, resolved: ['write'] })
	})
})
