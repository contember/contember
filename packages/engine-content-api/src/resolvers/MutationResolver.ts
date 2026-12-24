import { Input, Model, Result, Value } from '@contember/schema'
import {
	AfterCommitEvent,
	BeforeCommitEvent,
	ConstraintType,
	convertError,
	getInsertPrimary,
	InputErrorKind,
	InvalidConditionValueError,
	Mapper,
	MapperFactory,
	MutationResultHint,
	MutationResultList,
	MutationResultType,
	tryMutation,
} from '../mapper/index.js'
import { ValidationResolver } from './ValidationResolver.js'
import { FieldNode as GraphQlFieldNode } from 'graphql'
import { ImplementationException } from '../exception.js'
import { DatabaseMetadata, RequestMemoryBudgetExceededError, retryTransaction } from '@contember/database'
import { Operation, readOperationMeta } from '../schema/index.js'
import { assertNever } from '../utils/index.js'
import { InputPreValidator } from '../input-validation/index.js'
import { ObjectNode } from '../inputProcessing/index.js'
import { executeReadOperations } from './ReadHelpers.js'
import { logger } from '@contember/logger'
import { PredicateFactory } from '../acl/index.js'

type WithoutNode<T extends { node: any }> = Pick<T, Exclude<keyof T, 'node'>>

type TransactionFailure = {
	ok: false
	validation: Result.ValidationResult
	errors: Result.ExecutionError[]
	errorMessage: string
}

const resultFields = ['__typename', 'ok', 'validation', 'errorMessage', 'errors']

/**
 * Selects the fields of `mutation { transaction { … } }` that are resolved from the database.
 * `path` holds aliases, so it does not tell a `query` from a mutation; only the names of the result fields do.
 */
export const transactionQueryAstFilter = (node: GraphQlFieldNode, path: string[]): boolean =>
	path.length === 0 || path.length > 2 || !resultFields.includes(node.name.value)

/** Selects the fields of a single mutation result that are resolved from the database. */
export const mutationResultQueryAstFilter = (node: GraphQlFieldNode, path: string[]): boolean => path.length !== 1 || node.name.value === 'node'

/** The results of the mutations and queries of a transaction by alias, apart from its own fields: an alias may be `ok`. */
export type TransactionResult = Result.TransactionResult & { fields: Record<string, unknown> }

export type TransactionOptions = {
	deferForeignKeyConstraints?: boolean
	deferUniqueConstraints?: boolean
}

export class MutationResolver {
	constructor(
		private readonly schema: Model.Schema,
		private readonly mapperFactory: MapperFactory,
		private readonly inputValidator: InputPreValidator,
		private readonly schemaDatabaseMetadata: DatabaseMetadata,
		private readonly predicateFactory: PredicateFactory,
	) {}

	/** `queryAst` must be created with `transactionQueryAstFilter`. */
	public async resolveTransaction(queryAst: ObjectNode, options: TransactionOptions): Promise<TransactionResult> {
		const mutationFields = queryAst.fields.filter(field => field.name !== 'query')
		const queryFields = queryAst.fields.filter(field => field.name === 'query')

		const prefixErrors = <T extends { path: Result.PathFragment[]; paths?: Result.PathFragment[][] }>(
			errors: T[],
			field: string,
		): T[] =>
			errors.map(it => ({
				...it,
				path: [{ __typename: '_FieldPathFragment', field }, ...it.path],
				paths: it.paths
					? (it.paths.length === 0 ? [[]] : it.paths)?.map(it => [{ __typename: '_FieldPathFragment', field }, ...it])
					: undefined,
			}))

		// The mutation field whose validation or execution runs; a failure thrown out of the transaction names it.
		let currentField: string | undefined
		let fields: Record<string, unknown> = {}
		const result = await this.transaction<Result.TransactionResult>(async mapper => {
			currentField = undefined
			fields = {}
			if (options?.deferForeignKeyConstraints) {
				logger.debug('MutationResolver: deferring foreign constraints')
				await mapper.constraintHelper.setConstraintsDeferred('foreignKey')
			}
			if (options?.deferUniqueConstraints) {
				logger.debug('MutationResolver: deferring unique constraints')
				await mapper.constraintHelper.setConstraintsDeferred('unique')
			}
			const validationResult: Record<string, Result.MutationFieldResult> = {}
			const validationErrors: Result.ValidationError[] = []
			for (const field of queryAst.fields) {
				if (field.name === 'query') {
					continue
				}
				if (!(field instanceof ObjectNode)) {
					throw new ImplementationException()
				}
				const meta = readOperationMeta(field.extensions)
				currentField = field.alias

				const result: Result.ValidationResult | null = await (() => {
					switch (meta.operation) {
						case Operation.create:
							return this.validateCreate(mapper, meta.entity, field)
						case Operation.update:
							return this.validateUpdate(mapper, meta.entity, field)
						case Operation.upsert:
							return this.validateUpsert(mapper, meta.entity, field)
						case Operation.delete:
							return null
						case Operation.get:
						case Operation.paginate:
						case Operation.list:
							throw new ImplementationException(`Invalid OperationMeta: ${String(meta)}`)
					}
					return assertNever(meta.operation)
				})()
				if (result !== null) {
					validationResult[field.alias] = {
						ok: false,
						validation: result,
						errors: [],
						errorMessage: this.stringifyValidationErrors(result.errors),
						node: null,
					}
					validationErrors.push(...prefixErrors(result.errors, field.alias))
				} else {
					validationResult[field.alias] = { ok: false, errors: [], validation: { valid: true, errors: [] }, node: null }
				}
			}
			currentField = undefined
			if (validationErrors.length) {
				fields = validationResult
				return {
					ok: false,
					errorMessage: this.stringifyValidationErrors(validationErrors),
					errors: [],
					validation: {
						valid: false,
						errors: validationErrors,
					},
				}
			}

			for (const field of queryAst.fields) {
				if (!(field instanceof ObjectNode)) {
					throw new ImplementationException()
				}
				if (field.name === 'query') {
					fields[field.alias] = await executeReadOperations(field, mapper)
					continue
				}

				const meta = readOperationMeta(field.extensions)
				currentField = field.alias
				logger.debug('MutationResolver: Resolving a field', { field: field.alias })
				const result: {
					ok: boolean
					validation?: Result.ValidationResult
					errors: Result.ExecutionError[]
				} = await (() => {
					switch (meta.operation) {
						case Operation.create:
							return this.resolveCreateInternal(mapper, meta.entity, field)
						case Operation.update:
							return this.resolveUpdateInternal(mapper, meta.entity, field)
						case Operation.delete:
							return this.resolveDeleteInternal(mapper, meta.entity, field)
						case Operation.upsert:
							return this.resolveUpsertInternal(mapper, meta.entity, field)
						case Operation.get:
						case Operation.paginate:
						case Operation.list:
							throw new ImplementationException()
					}
					return assertNever(meta.operation)
				})()

				if (!result.ok) {
					logger.debug('MutationResolver: Field evaluation failed', { result, field: field.alias })
					const validationErrors = result.validation ? prefixErrors(result.validation.errors, field.alias) : []
					const executionErrors = prefixErrors(result.errors, field.alias)
					fields = { ...validationResult, [field.alias]: result }
					return {
						ok: false,
						errors: executionErrors,
						validation: result.validation
							? {
								valid: result.validation.valid,
								errors: validationErrors,
							}
							: { valid: true, errors: [] },
						errorMessage: [
							this.stringifyValidationErrors(validationErrors),
							this.stringifyExecutionErrors(executionErrors),
						]
							.filter(it => it !== undefined)
							.join('\n'),
					}
				}
				fields[field.alias] = result
				currentField = undefined
			}

			return { ok: true, errors: [], validation: { valid: true, errors: [] } }
		}, failure => {
			const errors = currentField === undefined ? failure.errors : prefixErrors(failure.errors, currentField)
			// Every mutation field of the transaction is non-null; each one reports the failure of the whole.
			fields = Object.fromEntries(mutationFields.map(field => [field.alias, { ...failure, node: null }]))
			return {
				...failure,
				errors,
				errorMessage: currentField === undefined ? failure.errorMessage : this.stringifyExecutionErrors(errors) ?? failure.errorMessage,
			}
		})
		// A failed transaction has no query data; after a failed COMMIT the queries have already run.
		// Set to null, not left out: on a missing alias such as `toString` a resolver would find a member of Object.prototype.
		return { ...result, fields: result.ok ? fields : { ...fields, ...Object.fromEntries(queryFields.map(field => [field.alias, null])) } }
	}

	public async resolveUpdate(
		entity: Model.Entity,
		queryAst: ObjectNode,
	): Promise<WithoutNode<Result.UpdateResult>> {
		return this.transaction(async mapper => {
			const validation = await this.validateUpdate(mapper, entity, queryAst)
			if (validation !== null) {
				return { ok: false, validation, errors: [], errorMessage: this.stringifyValidationErrors(validation.errors) }
			}
			return await this.resolveUpdateInternal(mapper, entity, queryAst)
		})
	}

	private async validateUpdate(
		mapper: Mapper,
		entity: Model.Entity,
		queryAst: ObjectNode<Input.UpdateInput>,
	): Promise<Result.ValidationResult | null> {
		const input = queryAst.args
		const validationResult = await this.inputValidator.validateUpdate({
			mapper,
			entity,
			where: input.by,
			data: input.data,
			path: [],
		})
		if (validationResult.length > 0) {
			return ValidationResolver.createValidationResponse(validationResult)
		}
		return null
	}

	private async resolveUpdateInternal(
		mapper: Mapper,
		entity: Model.Entity,
		queryAst: ObjectNode<Input.UpdateInput>,
	): Promise<WithoutNode<Result.UpdateResult>> {
		const input = queryAst.args
		const result = await mapper.update(entity, input.by, input.data, 'root', input.filter)
		const errorResponse = this.createErrorResponse(result)
		if (errorResponse) {
			return errorResponse
		}

		const nodes = await this.resolveResultNodes(mapper, entity, input.by, queryAst)
		return {
			ok: true,
			validation: {
				valid: true,
				errors: [],
			},
			errors: [],
			...nodes,
		}
	}

	public async resolveCreate(
		entity: Model.Entity,
		queryAst: ObjectNode,
	): Promise<WithoutNode<Result.CreateResult>> {
		return this.transaction(async mapper => {
			const validation = await this.validateCreate(mapper, entity, queryAst)
			if (validation !== null) {
				return { ok: false, validation, errors: [], errorMessage: this.stringifyValidationErrors(validation.errors) }
			}
			return await this.resolveCreateInternal(mapper, entity, queryAst)
		})
	}

	private async validateCreate(
		mapper: Mapper,
		entity: Model.Entity,
		queryAst: ObjectNode<Input.CreateInput>,
	): Promise<Result.ValidationResult | null> {
		const input = queryAst.args
		const validationResult = await this.inputValidator.validateCreate({
			mapper,
			entity,
			data: input.data,
			path: [],
			overRelation: null,
		})
		if (validationResult.length > 0) {
			return ValidationResolver.createValidationResponse(validationResult)
		}
		return null
	}

	private async resolveCreateInternal(
		mapper: Mapper,
		entity: Model.Entity,
		queryAst: ObjectNode<Input.CreateInput>,
	): Promise<WithoutNode<Result.CreateResult>> {
		const input = queryAst.args
		const result = await mapper.insert(entity, input.data, 'root')
		const errorResponse = this.createErrorResponse(result)
		if (errorResponse) {
			return errorResponse
		}
		const primary = getInsertPrimary(result)
		if (!primary) {
			throw new ImplementationException('MutationResolver::resolveCreateInternal does not handle result properly')
		}

		const nodes = await this.resolveResultNodes(mapper, entity, { [entity.primary]: primary }, queryAst)
		return {
			ok: true,
			validation: {
				valid: true,
				errors: [],
			},
			errors: [],
			...nodes,
		}
	}

	public async resolveUpsert(
		entity: Model.Entity,
		queryAst: ObjectNode,
	): Promise<WithoutNode<Result.UpsertResult>> {
		return this.transaction(async mapper => {
			const validation = await this.validateUpsert(mapper, entity, queryAst)
			if (validation !== null) {
				return {
					ok: false,
					validation,
					errors: [],
					errorMessage: this.stringifyValidationErrors(validation.errors),
				}
			}
			return await this.resolveUpsertInternal(mapper, entity, queryAst)
		})
	}

	private async validateUpsert(
		mapper: Mapper,
		entity: Model.Entity,
		queryAst: ObjectNode<Input.UpsertInput>,
	): Promise<Result.ValidationResult | null> {
		const input = queryAst.args
		const validationResult = [
			...(await this.inputValidator.validateCreate({
				mapper,
				entity,
				data: input.create,
				path: [],
				overRelation: null,
			})),
			...(await this.inputValidator.validateUpdate({
				mapper,
				entity,
				data: input.update,
				where: input.by,
				path: [],
			})),
		]
		if (validationResult.length > 0) {
			return ValidationResolver.createValidationResponse(validationResult)
		}
		return null
	}

	private async resolveUpsertInternal(
		mapper: Mapper,
		entity: Model.Entity,
		queryAst: ObjectNode<Input.UpsertInput>,
	): Promise<WithoutNode<Result.UpsertResult>> {
		const input = queryAst.args
		const result = await mapper.upsert(entity, input.by, input.update, input.create, 'root', input.filter)
		const errorResponse = this.createErrorResponse(result)
		if (errorResponse) {
			return errorResponse
		}
		const primary = getInsertPrimary(result)
		const byResolved = primary ? { [entity.primary]: primary } : input.by
		if (!byResolved) {
			throw new ImplementationException('MutationResolver::resolveUpsertInternal does not handle result properly')
		}

		const nodes = await this.resolveResultNodes(mapper, entity, byResolved, queryAst)
		return {
			ok: true,
			validation: {
				valid: true,
				errors: [],
			},
			errors: [],
			...nodes,
		}
	}

	public async resolveDelete(
		entity: Model.Entity,
		queryAst: ObjectNode,
	): Promise<WithoutNode<Result.DeleteResult>> {
		return this.transaction(async mapper => {
			return await this.resolveDeleteInternal(mapper, entity, queryAst)
		})
	}

	private async resolveDeleteInternal(
		mapper: Mapper,
		entity: Model.Entity,
		queryAst: ObjectNode<Input.DeleteInput>,
	): Promise<WithoutNode<Result.DeleteResult>> {
		const input = queryAst.args

		const nodes = await this.resolveResultNodes(mapper, entity, input.by, queryAst)

		const result = await mapper.delete(entity, queryAst.args.by, 'root', queryAst.args.filter)
		if (
			result.length >= 1
			&& (result[0].result === MutationResultType.ok || result[0].result === MutationResultType.nothingToDo)
		) {
			return { ok: true, errors: [], ...nodes }
		} else {
			const errors = this.convertResultToErrors(result)
			return { ok: false, errors, errorMessage: this.stringifyExecutionErrors(errors) }
		}
	}

	private async resolveResultNodes(
		mapper: Mapper,
		entity: Model.Entity,
		where: Input.UniqueWhere,
		queryAst: ObjectNode,
	): Promise<Record<string, Value.Object>> {
		const nodeQuery = queryAst.findFieldByName('node')
		let nodes: Record<string, any> = {}
		for (const singleNodeQuery of nodeQuery) {
			if (!(singleNodeQuery instanceof ObjectNode)) {
				throw new Error('MutationResolver: expected ObjectNode')
			}
			const objectWithArgs = singleNodeQuery.withArgs({ by: where })
			nodes[singleNodeQuery.alias] = await mapper.selectUnique(entity, objectWithArgs, [])
		}
		return nodes
	}

	private async transaction<R extends { ok: boolean }>(
		cb: (mapper: Mapper) => Promise<R>,
		onFailure: (failure: TransactionFailure) => R | TransactionFailure = failure => failure,
	): Promise<R | TransactionFailure> {
		try {
			return await retryTransaction(
				async () => {
					return await this.mapperFactory.transaction(async mapper => {
						logger.debug('MutationResolver: Starting mutation transaction')
						const result = await cb(mapper)
						if (!result.ok) {
							logger.debug('MutationResolver: Transaction failed, rolling back', { result })
							await mapper.db.connection.rollback()
						} else {
							try {
								await mapper.eventManager.fire(new BeforeCommitEvent())
								logger.debug('MutationResolver: Transaction ok, committing')
								await mapper.db.connection.commit()
								await mapper.eventManager.fire(new AfterCommitEvent())
							} catch (e) {
								try {
									await mapper.db.connection.rollback()
								} catch {}
								const err = convertError(this.schema, this.schemaDatabaseMetadata, this.predicateFactory, e)
								const errorResponse = this.createErrorResponse([err])
								if (!errorResponse) {
									throw new ImplementationException()
								}
								return { ...result, ...errorResponse }
							}
						}
						return result
					})
				},
				message => logger.warn(message),
				{
					maxAttempts: 15,
					minTimeout: 10,
					maxTimeout: 1000,
				},
			)
		} catch (e) {
			// Already rolled back. Reported in data like any failed mutation, so results of sibling mutations survive.
			if (e instanceof RequestMemoryBudgetExceededError) {
				const errors = [{ path: [], paths: [], type: Result.ExecutionErrorType.ResourceExhausted, message: e.message }]
				return onFailure({ ok: false, validation: { valid: true, errors: [] }, errors, errorMessage: e.message })
			}
			// Thrown outside tryMutation: by a read inside the transaction (a result node, a transaction query, a validation read).
			if (e instanceof InvalidConditionValueError) {
				const errors = [{ path: [], paths: [], type: Result.ExecutionErrorType.InvalidDataInput, message: e.message }]
				return onFailure({ ok: false, validation: { valid: true, errors: [] }, errors, errorMessage: this.stringifyExecutionErrors(errors) ?? e.message })
			}
			throw e
		}
	}

	private createErrorResponse(result: MutationResultList) {
		const errors = this.convertResultToErrors(result)
		if (errors.length > 0) {
			return {
				ok: false,
				validation: { valid: true, errors: [] },
				errors,
				errorMessage: this.stringifyExecutionErrors(errors),
			}
		}
		return null
	}

	private convertResultToErrors(result: MutationResultList): Result.ExecutionError[] {
		const errors = result.filter(
			it =>
				![MutationResultType.ok, MutationResultType.nothingToDo, MutationResultType.validationError].includes(
					it.result,
				),
		)

		let hasSqlError = false
		const filteredErrors: MutationResultList = []
		for (const error of errors) {
			if (error.hints.includes(MutationResultHint.subSequentSqlError) && hasSqlError) {
				continue
			}
			if (error.hints.includes(MutationResultHint.sqlError)) {
				hasSqlError = true
			}
			filteredErrors.push(error)
		}

		return filteredErrors.map(it => {
			const paths = it.paths.map(path =>
				path.map(it => ({
					...it,
					__typename: 'field' in it ? '_FieldPathFragment' : '_IndexPathFragment',
				}))
			)
			const path = paths[0] || []
			switch (it.result) {
				case MutationResultType.constraintViolationError:
					switch (it.constraint) {
						case ConstraintType.notNull:
							return { path, paths, type: Result.ExecutionErrorType.NotNullConstraintViolation, message: it.message }
						case ConstraintType.foreignKey:
							return {
								path,
								paths,
								type: Result.ExecutionErrorType.ForeignKeyConstraintViolation,
								message: it.message,
							}
						case ConstraintType.uniqueKey:
							return { path, paths, type: Result.ExecutionErrorType.UniqueConstraintViolation, message: it.message }
						case ConstraintType.check:
							return { path, paths, type: Result.ExecutionErrorType.CheckConstraintViolation, message: it.message }
						default:
							return assertNever(it.constraint)
					}
				case MutationResultType.noResultError:
				case MutationResultType.notFoundError:
					return { path, paths, type: Result.ExecutionErrorType.NotFoundOrDenied, message: it.message }
				case MutationResultType.inputError:
					switch (it.kind) {
						case InputErrorKind.nonUniqueWhere:
							return { path, paths, type: Result.ExecutionErrorType.NonUniqueWhereInput, message: it.message }
						case InputErrorKind.invalidData:
							return { path, paths, type: Result.ExecutionErrorType.InvalidDataInput, message: it.message }
						default:
							return assertNever(it.kind)
					}

				case MutationResultType.sqlError:
					return { path, paths, type: Result.ExecutionErrorType.SqlError, message: it.message }
				case MutationResultType.ok:
				case MutationResultType.nothingToDo:
					throw new ImplementationException('MutationResolver: unexpected MutationResultType')
				default:
					return assertNever(it)
			}
		})
	}

	private stringifyValidationErrors(validationErrors: Result.ValidationError[]): string | undefined {
		if (validationErrors.length === 0) {
			return undefined
		}
		return (
			'Validation has failed:\n'
			+ validationErrors.map(it => `${this.stringifyPath(it.path)}: ${it.message.text}`).join('\n')
		)
	}

	private stringifyExecutionErrors(executionErrors: Result.ExecutionError[]): string | undefined {
		if (executionErrors.length === 0) {
			return undefined
		}
		return (
			'Execution has failed:\n'
			+ executionErrors.map(it => `${this.stringifyPath(it.paths[0] || [])}: ${it.type} (${it.message || ''})`)
		)
	}

	private stringifyPath(path: Result.PathFragment[]): string {
		if (path.length === 0) {
			return 'unknown field'
		}
		return path
			.map(it => {
				if ('field' in it) {
					return it.field
				}
				if ('alias' in it && it.alias) {
					return `${it.index}(${it.alias})`
				}
				return it.index
			})
			.join('.')
	}
}
