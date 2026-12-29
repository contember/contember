import {
	GraphQLBoolean,
	GraphQLFieldConfig,
	GraphQLFieldResolver,
	GraphQLInputObjectType,
	GraphQLNamedType,
	GraphQLNonNull,
	GraphQLObjectType,
	GraphQLSchema,
	GraphQLSchemaConfig,
	GraphQLString,
} from 'graphql'
import { Model } from '@contember/schema'
import { MutationProvider } from './MutationProvider.js'
import { QueryProvider } from './QueryProvider.js'
import { ValidationQueriesProvider } from './ValidationQueriesProvider.js'
import { Context } from '../types.js'
import { ResultSchemaTypeProvider } from './ResultSchemaTypeProvider.js'
import { RefreshViewMutationProvider } from './RefreshViewMutationProvider.js'
import { transactionQueryAstFilter, TransactionResult } from '../resolvers/MutationResolver.js'
import { aliasAwareResolver } from './utils.js'

type BuildArgs = {
	queries?: Map<string, GraphQLFieldConfig<any, Context, any>>
	mutations?: Map<string, GraphQLFieldConfig<any, Context, any>>
	types?: GraphQLNamedType[]
}

/** Hands the resolver of a mutation or a query the results by alias, as if they were its parent. */
const createTransactionFieldResolver =
	(resolve: GraphQLFieldResolver<any, Context>): GraphQLFieldResolver<TransactionResult, Context> => (parent, args, context, info) =>
		resolve(parent.fields, args, context, info)

export class GraphQlSchemaBuilder {
	constructor(
		private readonly schema: Model.Schema,
		private readonly queryProvider: QueryProvider,
		private readonly validationQueriesProvider: ValidationQueriesProvider,
		private readonly mutationProvider: MutationProvider,
		private readonly resultSchemaTypeProvider: ResultSchemaTypeProvider,
		private readonly refreshViewMutationProvider: RefreshViewMutationProvider,
	) {}

	public build(args: BuildArgs = {}): GraphQLSchema {
		return new GraphQLSchema(this.buildConfig(args))
	}

	private buildConfig(args: BuildArgs): GraphQLSchemaConfig {
		const queries = new Map<string, GraphQLFieldConfig<any, Context, any>>(args.queries)
		const mutations = new Map<string, GraphQLFieldConfig<any, Context, any>>(args.mutations)
		for (const entity of Object.values(this.schema.entities)) {
			const queryFields = this.queryProvider.getQueries(entity)
			for (const name in queryFields) {
				queries.set(name, queryFields[name])
			}
			const validationFields = this.validationQueriesProvider.getQueries(entity)
			for (const name in validationFields) {
				queries.set(name, validationFields[name])
			}
			const mutationFields = this.mutationProvider.getMutations(entity)
			for (const name in mutationFields) {
				mutations.set(name, mutationFields[name])
			}
		}

		if (queries.size > 0) {
			const queryTransactionType = new GraphQLObjectType({
				name: 'QueryTransaction',
				fields: Object.fromEntries(queries),
			})
			queries.set('transaction', {
				type: queryTransactionType,
				resolve: async (parent, args, context: Context, info) => {
					return context.timer(
						`GraphQL.query.${info.fieldName}`,
						async () => context.executionContainer.readResolver.resolveTransaction(context.executionContainer.queryAstFactory.create(info)),
					)
				},
			})
		}
		const queryObjectType = new GraphQLObjectType({
			name: 'Query',
			fields: () => Object.fromEntries(queries),
		})
		if (mutations.size > 0) {
			const mutationTransactionOptions = new GraphQLInputObjectType({
				name: 'MutationTransactionOptions',
				fields: {
					deferForeignKeyConstraints: { type: GraphQLBoolean },
					deferUniqueConstraints: { type: GraphQLBoolean },
				},
			})
			const mutationTransactionType = new GraphQLObjectType({
				name: 'MutationTransaction',
				fields: {
					ok: { type: new GraphQLNonNull(GraphQLBoolean) },
					errorMessage: { type: GraphQLString },
					errors: { type: this.resultSchemaTypeProvider.errorListResultType },
					validation: {
						type: new GraphQLNonNull(this.resultSchemaTypeProvider.validationResultType),
					},
					...Object.fromEntries(
						Array.from(mutations, ([name, field]) => [name, { ...field, resolve: createTransactionFieldResolver(field.resolve ?? aliasAwareResolver) }]),
					),
					query: {
						type: queryObjectType,
						resolve: createTransactionFieldResolver(aliasAwareResolver),
					},
				},
			})
			mutations.set('transaction', {
				args: {
					options: {
						type: mutationTransactionOptions,
					},
				},
				type: new GraphQLNonNull(
					mutationTransactionType,
				),
				resolve: async (
					parent,
					args: { options?: { deferForeignKeyConstraints?: boolean; deferUniqueConstraints?: boolean } },
					context: Context,
					info,
				) => {
					return context.timer(
						`GraphQL.mutation.${info.fieldName}`,
						async () =>
							context.executionContainer.mutationResolver.resolveTransaction(
								context.executionContainer.queryAstFactory.create(info, transactionQueryAstFilter),
								{
									deferForeignKeyConstraints: args.options?.deferForeignKeyConstraints ?? false,
									deferUniqueConstraints: args.options?.deferUniqueConstraints ?? false,
								},
							),
					)
				},
			})
			mutations.set('query', {
				type: new GraphQLNonNull(queryObjectType),
				resolve: (parent, args, context: Context, info) =>
					context.executionContainer.readResolver.resolveQuery(context.executionContainer.queryAstFactory.create(info)),
			})
		}

		const refreshViewMutation = this.refreshViewMutationProvider.getMutation()
		if (refreshViewMutation) {
			mutations.set('refreshMaterializedView', refreshViewMutation)
		}

		const infoType = new GraphQLObjectType({
			name: 'Info',
			fields: () => ({
				description: { type: GraphQLString },
			}),
		})
		queries.set('_info', {
			type: infoType,
			resolve: () => ({
				description: 'TODO',
			}),
		})

		return {
			query: queryObjectType,
			types: args.types,
			...(mutations.size > 0
				? {
					mutation: new GraphQLObjectType({
						name: 'Mutation',
						fields: () => Object.fromEntries(mutations),
					}),
				}
				: {}),
		}
	}
}
