import { PredicateFactory, PredicatesInjector, VariableInjector } from './acl/index.js'
import {
	ConditionBuilder,
	FieldsVisitorFactory,
	JoinBuilder,
	MetaHandler,
	OrderByBuilder,
	RelationFetcher,
	WhereBuilder,
} from './mapper/select/index.js'
import { UniqueWhereExpander } from './inputProcessing/index.js'
import { HasManyToHasOneReducer, HasManyToHasOneReducerExecutionHandler } from './extensions/index.js'
import {
	DeleteExecutor,
	InsertBuilderFactory,
	Inserter,
	JunctionConnectHandler,
	JunctionDisconnectHandler,
	JunctionTableManager,
	MapperFactory,
	PathFactory,
	RelatedRowPredicateFactory,
	SelectBuilder,
	SelectBuilderFactory,
	SelectHydrator,
	UpdateBuilderFactory,
	Updater,
} from './mapper/index.js'
import { Builder } from '@contember/dic'
import { Acl, Model, Schema } from '@contember/schema'
import { Client, DatabaseMetadata, RequestMemoryBudget, SelectBuilder as DbSelectBuilder } from '@contember/database'
import { ParsedMembership, Providers } from '@contember/schema-utils'
import { PaginatedHasManyExecutionHandler } from './extensions/paginatedHasMany/PaginatedHasManyExecutionHandler.js'
import { PaginatedHasManyFieldProvider } from './extensions/paginatedHasMany/PaginatedHasManyFieldProvider.js'
import { WhereOptimizer, WhereOptimizerOptions } from './mapper/select/optimizer/WhereOptimizer.js'
import { ConditionOptimizer } from './mapper/select/optimizer/ConditionOptimizer.js'
import { GraphQlQueryAstFactory, MutationResolver, ReadResolver, ValidationResolver } from './resolvers/index.js'
import {
	ColumnValueResolver,
	DependencyCollector,
	EntityRulesResolver,
	InputPreValidator,
	QueryAstFactory,
	ValidationDataSelector,
} from './input-validation/index.js'
import { RefreshViewResolver } from './resolvers/RefreshViewResolver.js'

const usesExistsInHasManyFilter = (schema: Schema): boolean =>
	(schema.settings.content?.useExistsInHasManyFilter ?? schema.settings.useExistsInHasManyFilter) === true

export interface TriggeredActionEvent {
	id: string
	trigger: string
	target: string
	transactionId: string
}

export interface TriggeredActionsCollector {
	add(events: readonly TriggeredActionEvent[]): void
	getEvents(): readonly TriggeredActionEvent[]
}

export class InMemoryTriggeredActionsCollector implements TriggeredActionsCollector {
	private events: TriggeredActionEvent[] = []

	add(events: readonly TriggeredActionEvent[]): void {
		for (const event of events) {
			this.events.push(event)
		}
	}

	getEvents(): readonly TriggeredActionEvent[] {
		return this.events
	}
}

export type ExecutionContainerArgs = {
	schema: Schema
	schemaMeta: { id?: number }
	schemaDatabaseMetadata: DatabaseMetadata
	db: Client
	memoryBudget?: RequestMemoryBudget
	identityId: string
	identityVariables: Acl.VariablesMap
	permissions: Acl.Permissions
	allPermissions?: Acl.Permissions
	systemSchema: string
	/** Undefined on an engine without project groups. */
	projectGroup: string | undefined
	project: { slug: string }
	stage: { id: string; slug: string }
	userInfo: { ipAddress: string | null; userAgent: string | null }
}

export interface ExecutionContainer {
	queryAstFactory: GraphQlQueryAstFactory
	readResolver: ReadResolver
	mutationResolver: MutationResolver
	validationResolver: ValidationResolver
	refreshViewResolver: RefreshViewResolver
	triggeredActionsCollector: TriggeredActionsCollector | undefined
}

export type ExecutionContainerBuilder = ReturnType<ExecutionContainerFactory['createBuilderInternal']>
export type ExecutionContainerHook = (builder: ExecutionContainerBuilder) => ExecutionContainerBuilder

export class ExecutionContainerFactory {
	public readonly hooks: ExecutionContainerHook[] = []

	constructor(
		private readonly providers: Providers,
		private readonly whereOptimizerOptions?: WhereOptimizerOptions,
	) {
	}

	createBuilder(args: ExecutionContainerArgs): ExecutionContainerBuilder {
		const builder = this.createBuilderInternal(args)
		return this.hooks.reduce((acc, cb) => cb(acc), builder)
	}

	createBuilderInternal(
		{
			permissions,
			allPermissions,
			identityVariables,
			identityId,
			db,
			memoryBudget,
			schema,
			schemaMeta,
			systemSchema,
			stage,
			projectGroup,
			project,
			schemaDatabaseMetadata,
			userInfo,
		}: ExecutionContainerArgs,
	) {
		return new Builder({})
			.addService('systemSchema', () => systemSchema)
			// Every query of the request is refused once the budget is exhausted; only selections charge it (Mapper.selectionDb).
			.addService('db', () => memoryBudget ? db.withMemoryBudget(memoryBudget, { chargeRows: false }) : db)
			.addService('projectGroup', () => projectGroup)
			.addService('project', () => project)
			.addService('stage', () => stage)
			.addService('triggeredActionsCollector', (): TriggeredActionsCollector | undefined =>
				schema.settings.actions?.returnTriggeredActions === true
					? new InMemoryTriggeredActionsCollector()
					: undefined)
			.addService('schema', () => schema)
			.addService('schemaMeta', () => schemaMeta)
			.addService('schemaDatabaseMetadata', () => schemaDatabaseMetadata)
			.addService('userInfo', () => userInfo)
			.addService('providers', () => this.providers)
			.addService('variableInjector', ({ schema }) => new VariableInjector(schema.model, identityVariables))
			.addService(
				'predicateFactory',
				({ variableInjector, schema }) =>
					new PredicateFactory(permissions, schema.model, variableInjector, allPermissions, usesExistsInHasManyFilter(schema)),
			)
			.addService('predicatesInjector', ({ predicateFactory, schema }) => new PredicatesInjector(schema.model, predicateFactory))
			.addService('joinBuilder', ({ schema }) => new JoinBuilder(schema.model))
			.addService('conditionBuilder', () => new ConditionBuilder())
			.addService('pathFactory', () => new PathFactory())
			.addService('whereOptimized', ({ schema }) => new WhereOptimizer(schema.model, new ConditionOptimizer(), this.whereOptimizerOptions))
			.addService('whereBuilder', ({ joinBuilder, conditionBuilder, whereOptimized, schema }) =>
				new WhereBuilder(
					schema.model,
					joinBuilder,
					conditionBuilder,
					whereOptimized,
					usesExistsInHasManyFilter(schema),
				))
			.addService(
				'orderByBuilder',
				({ joinBuilder, predicateFactory, predicatesInjector, whereBuilder, whereOptimized, schema }) =>
					new OrderByBuilder(schema.model, joinBuilder, predicateFactory, predicatesInjector, whereBuilder, whereOptimized),
			)
			.addService(
				'relationFetcher',
				({ whereBuilder, orderByBuilder, predicatesInjector, pathFactory }) =>
					new RelationFetcher(whereBuilder, orderByBuilder, predicatesInjector, pathFactory),
			)
			.addService(
				'fieldsVisitorFactory',
				({ relationFetcher, predicateFactory, schema, providers }) =>
					new FieldsVisitorFactory(schema.model, relationFetcher, predicateFactory, schema.settings.content ?? {}, providers),
			)
			.addService('metaHandler', ({ whereBuilder, predicateFactory }) => new MetaHandler(whereBuilder, predicateFactory))
			.addService('uniqueWhereExpander', ({ schema }) => new UniqueWhereExpander(schema.model))
			.addService(
				'hasManyToHasOneReducer',
				({ uniqueWhereExpander, schema, predicateFactory }) =>
					new HasManyToHasOneReducerExecutionHandler(schema.model, uniqueWhereExpander, predicateFactory),
			)
			.addService(
				'paginatedHasManyExecutionHandler',
				({ relationFetcher, schema, predicateFactory }) => new PaginatedHasManyExecutionHandler(schema.model, relationFetcher, predicateFactory),
			)
			.addService('selectHandlers', ({ hasManyToHasOneReducer, paginatedHasManyExecutionHandler }) => ({
				[HasManyToHasOneReducer.extensionName]: hasManyToHasOneReducer,
				[PaginatedHasManyFieldProvider.extensionName]: paginatedHasManyExecutionHandler,
			}))
			.addService(
				'selectBuilderFactory',
				({ whereBuilder, orderByBuilder, fieldsVisitorFactory, metaHandler, selectHandlers, pathFactory, predicateFactory, schema }) =>
					new (class implements SelectBuilderFactory {
						create(qb: DbSelectBuilder, hydrator: SelectHydrator, relationPath: Model.AnyRelationContext[]): SelectBuilder {
							return new SelectBuilder(
								schema.model,
								whereBuilder,
								orderByBuilder,
								metaHandler,
								qb,
								hydrator,
								fieldsVisitorFactory,
								selectHandlers,
								pathFactory,
								relationPath,
								predicateFactory,
							)
						}
					})(),
			)
			.addService(
				'insertBuilderFactory',
				({ whereBuilder, pathFactory, schema, predicateFactory }) => new InsertBuilderFactory(schema.model, whereBuilder, pathFactory, predicateFactory),
			)
			.addService(
				'updateBuilderFactory',
				({ whereBuilder, pathFactory, schema, predicateFactory }) => new UpdateBuilderFactory(schema.model, whereBuilder, pathFactory, predicateFactory),
			)
			.addService('connectJunctionHandler', () => new JunctionConnectHandler())
			.addService('disconnectJunctionHandler', ({}) => new JunctionDisconnectHandler())
			.addService(
				'junctionTableManager',
				({ predicateFactory, whereBuilder, connectJunctionHandler, disconnectJunctionHandler, pathFactory, schema }) =>
					new JunctionTableManager(schema.model, predicateFactory, whereBuilder, connectJunctionHandler, disconnectJunctionHandler, pathFactory),
			)
			.addService(
				'deleteExecutor',
				({ predicateFactory, predicatesInjector, updateBuilderFactory, whereBuilder, pathFactory, schema }) =>
					new DeleteExecutor(schema.model, predicateFactory, whereBuilder, updateBuilderFactory, pathFactory, predicatesInjector),
			)
			.addService(
				'updater',
				({ predicatesInjector, predicateFactory, updateBuilderFactory, schema }) =>
					new Updater(
						schema.model,
						updateBuilderFactory,
						predicatesInjector,
						new RelatedRowPredicateFactory(schema.model, predicateFactory),
						predicateFactory,
					),
			)
			.addService(
				'inserter',
				({ insertBuilderFactory, providers, schema, schemaDatabaseMetadata }) =>
					new Inserter(schema.model, schemaDatabaseMetadata, insertBuilderFactory, providers, { uuidVersion: schema.settings.content?.uuidVersion }),
			)
			.addService(
				'mapperFactory',
				({
					predicateFactory,
					predicatesInjector,
					selectBuilderFactory,
					uniqueWhereExpander,
					whereBuilder,
					junctionTableManager,
					deleteExecutor,
					updater,
					inserter,
					pathFactory,
					providers,
					schema,
					schemaDatabaseMetadata,
					db,
				}) => {
					return new MapperFactory(
						db,
						identityId,
						schema.model,
						schemaDatabaseMetadata,
						predicateFactory,
						predicatesInjector,
						selectBuilderFactory,
						uniqueWhereExpander,
						whereBuilder,
						junctionTableManager,
						deleteExecutor,
						updater,
						inserter,
						pathFactory,
						providers,
						memoryBudget,
					)
				},
			)
			.addService('queryAstFactory', () => new GraphQlQueryAstFactory())
			.addService('readResolver', ({ mapperFactory }) => new ReadResolver(mapperFactory))
			.addService('validationDependencyCollector', () => new DependencyCollector())
			.addService('validationQueryAstFactory', ({ schema }) => new QueryAstFactory(schema.model))
			.addService('dataSelector', ({ validationQueryAstFactory, schema }) => new ValidationDataSelector(schema.model, validationQueryAstFactory))
			.addService('columnValueResolver', ({ providers }) => new ColumnValueResolver(providers))
			.addService('entityRulesResolver', ({ schema }) => new EntityRulesResolver(schema.validation, schema.model))
			.addService(
				'inputPreValidator',
				({ entityRulesResolver, columnValueResolver, dataSelector, schema }) =>
					new InputPreValidator(schema.model, entityRulesResolver, columnValueResolver, dataSelector),
			)
			.addService(
				'mutationResolver',
				({ mapperFactory, inputPreValidator, schema, schemaDatabaseMetadata, predicateFactory }) =>
					new MutationResolver(schema.model, mapperFactory, inputPreValidator, schemaDatabaseMetadata, predicateFactory),
			)
			.addService('validationResolver', ({ inputPreValidator, mapperFactory }) => new ValidationResolver(mapperFactory, inputPreValidator))
			.addService('refreshViewResolver', ({ schema, mapperFactory }) => new RefreshViewResolver(schema, mapperFactory))
	}

	public create(args: ExecutionContainerArgs): ExecutionContainer {
		return this.createBuilder(args).build().pick(
			'queryAstFactory',
			'validationResolver',
			'readResolver',
			'mutationResolver',
			'refreshViewResolver',
			'triggeredActionsCollector',
		)
	}
}
