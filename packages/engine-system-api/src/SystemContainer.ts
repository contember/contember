import { AccessEvaluator, Authorizator } from '@contember/authorization'
import { Builder, Container } from '@contember/dic'
import { MigrationDescriber, ModificationHandlerFactory, SchemaDiffer, SchemaMigrator } from '@contember/schema-migrations'
import {
	ContentQueryExecutor,
	EventResponseBuilder,
	EventsStatementTimeout,
	ExecutedMigrationsResolver,
	IdentityFetcher,
	MigrationAlterer,
	MigrationLockOptions,
	MigrationLockRetry,
	MigrationsDatabaseMetadataResolverStoreFactory,
	PermissionsFactory,
	ProjectMigrator,
	ProjectTruncateExecutor,
} from './model/index.js'
import { UuidProvider } from './utils/index.js'
import {
	EventsQueryResolver,
	ExecutedMigrationsQueryResolver,
	MigrateMutationResolver,
	MigrationAlterMutationResolver,
	ResolverFactory,
	StagesQueryResolver,
	SystemResolverContextFactory,
	TruncateMutationResolver,
} from './resolvers/index.js'
import { EventOldValuesResolver } from './resolvers/types/index.js'
import { DatabaseMetadataResolver } from '@contember/database'
import { SchemaProvider } from './model/index.js'
import { SchemaQueryResolver } from './resolvers/query/SchemaQueryResolver.js'

export interface SystemContainer {
	systemResolversFactory: ResolverFactory
	authorizator: Authorizator
	resolverContextFactory: SystemResolverContextFactory
	schemaProvider: SchemaProvider
}

type Args = {
	identityFetcher: IdentityFetcher
	projectGroup: string | undefined
}

export class SystemContainerFactory {
	constructor(
		private readonly providers: UuidProvider,
		private readonly modificationHandlerFactory: ModificationHandlerFactory,
		private readonly contentQueryExecutor: ContentQueryExecutor,
		private readonly migrationLockOptions?: MigrationLockOptions,
		private readonly eventsStatementTimeoutMs?: number,
	) {
	}

	public create(container: Args): Container<SystemContainer> {
		return this.createBuilder(container)
			.build()
			.pick(
				'systemResolversFactory',
				'authorizator',
				'resolverContextFactory',
				'schemaProvider',
			)
	}
	public createBuilder({ identityFetcher, projectGroup }: Args) {
		return new Builder({})
			.addService('providers', () => this.providers)
			.addService('modificationHandlerFactory', () => this.modificationHandlerFactory)
			.addService('identityFetcher', () => identityFetcher)
			.addService('schemaMigrator', ({ modificationHandlerFactory }) => new SchemaMigrator(modificationHandlerFactory))
			.addService('executedMigrationsResolver', ({}) => new ExecutedMigrationsResolver())
			.addService('schemaProvider', ({ executedMigrationsResolver, schemaMigrator }) => new SchemaProvider(executedMigrationsResolver, schemaMigrator))
			.addService('accessEvaluator', ({}) => new AccessEvaluator.PermissionEvaluator(new PermissionsFactory().create()))
			.addService('authorizator', ({ accessEvaluator }): Authorizator => new Authorizator.Default(accessEvaluator))
			.addService('migrationDescriber', ({ modificationHandlerFactory }) => new MigrationDescriber(modificationHandlerFactory))
			.addService('databaseMetadataResolver', () => new DatabaseMetadataResolver())
			.addService(
				'migrationsDatabaseMetadataResolverStoreFactory',
				({ databaseMetadataResolver }) => new MigrationsDatabaseMetadataResolverStoreFactory(databaseMetadataResolver),
			)
			.addService(
				'projectMigrator',
				({ migrationDescriber, schemaProvider, executedMigrationsResolver, migrationsDatabaseMetadataResolverStoreFactory }) =>
					new ProjectMigrator(
						migrationDescriber,
						schemaProvider,
						executedMigrationsResolver,
						migrationsDatabaseMetadataResolverStoreFactory,
						this.contentQueryExecutor,
						projectGroup,
					),
			)
			.addService('projectTruncateExecutor', () => new ProjectTruncateExecutor())
			.addService('migrationAlterer', ({ schemaProvider }) => new MigrationAlterer(schemaProvider))
			.addService('eventResponseBuilder', ({ identityFetcher }) => new EventResponseBuilder(identityFetcher))
			.addService('stagesQueryResolver', () => new StagesQueryResolver())
			.addService('executedMigrationsQueryResolver', () => new ExecutedMigrationsQueryResolver())
			.addService('migrationLockRetry', () => new MigrationLockRetry(this.migrationLockOptions))
			.addService(
				'migrateMutationResolver',
				({ projectMigrator, migrationLockRetry }) => new MigrateMutationResolver(projectMigrator, migrationLockRetry),
			)
			.addService('truncateMutationResolver', ({ projectTruncateExecutor }) => new TruncateMutationResolver(projectTruncateExecutor))
			.addService('migrationAlterMutationResolver', ({ migrationAlterer }) => new MigrationAlterMutationResolver(migrationAlterer))
			.addService('eventsStatementTimeout', () => new EventsStatementTimeout(this.eventsStatementTimeoutMs))
			.addService(
				'eventsQueryResolver',
				({ eventResponseBuilder, eventsStatementTimeout }) => new EventsQueryResolver(eventResponseBuilder, eventsStatementTimeout),
			)
			.addService('eventOldValuesResolver', ({ eventsStatementTimeout }) => new EventOldValuesResolver(eventsStatementTimeout))
			.addService('schemaQueryResolver', () => new SchemaQueryResolver())
			.addService(
				'systemResolversFactory',
				({
					stagesQueryResolver,
					executedMigrationsQueryResolver,
					migrateMutationResolver,
					truncateMutationResolver,
					migrationAlterMutationResolver,
					eventsQueryResolver,
					eventOldValuesResolver,
					schemaQueryResolver,
				}) =>
					new ResolverFactory(
						stagesQueryResolver,
						executedMigrationsQueryResolver,
						migrateMutationResolver,
						truncateMutationResolver,
						migrationAlterMutationResolver,
						eventsQueryResolver,
						eventOldValuesResolver,
						schemaQueryResolver,
					),
			)
			.addService('resolverContextFactory', ({ authorizator }) => new SystemResolverContextFactory(authorizator))
	}
}
