import { Builder } from '@contember/dic'
import { createEgressGuard } from '@contember/engine-common'
import { SystemContainerFactory } from '@contember/engine-system-api'
import { TenantContainerFactory, WorkloadIdentity, WorkloadJwksRegistry } from '@contember/engine-tenant-api'
import { ModificationHandlerFactory } from '@contember/schema-migrations'
import { Initializer } from './bootstrap/index.js'
import { Env, ServerConfig } from './config/config.js'

import { DatabaseMetadataResolver } from '@contember/database'
import { ExecutionContainerFactory, GraphQlSchemaBuilderFactory, PermissionFactory } from '@contember/engine-content-api'
import { Logger } from '@contember/logger'
import { noopTracer, Tracer } from '@contember/telemetry'
import { Schema } from '@contember/schema'
import Koa from 'koa'
import { createSecretKey } from 'node:crypto'
import { Application, DisabledPanelApiMount, PanelApiMount } from './application/index.js'
import { createNotFoundMiddleware, HttpResponse } from './common/index.js'
import { ProjectConfigResolver } from './config/projectConfigResolver.js'
import { TenantConfigResolver } from './config/tenantConfigResolver.js'
import {
	ContentApiControllerFactory,
	ContentGraphQLEngineResolver,
	ContentQueryHandlerFactory,
	GraphQLSchemaContributor,
	GraphQlSchemaFactory,
	GraphQLSchemaFactoryResult,
	NotModifiedChecker,
} from './content/index.js'
import { ContentApiSpecificCache } from './content/ContentApiSpecificCache.js'
import { ContentRequestLog } from './content/ContentRequestLog.js'
import { homepageController } from './misc/index.js'
import { Plugin } from './plugin/Plugin.js'
import { ProjectContainerFactoryFactory } from './project/index.js'
import { ProjectContextResolver } from './project-common/index.js'
import { ProjectGroupContainerFactory } from './projectGroup/ProjectGroupContainer.js'
import { ProjectGroupContainerResolver } from './projectGroup/ProjectGroupContainerResolver.js'
import { ProjectGroupResolver } from './projectGroup/ProjectGroupResolver.js'
import { createColllectHttpMetricsMiddleware, createShowMetricsMiddleware } from './prometheus/index.js'
import { ProjectGroupContainerMetricsHook } from './prometheus/ProjectGroupContainerMetricsHook.js'
import { PrometheusRegistryFactory } from './prometheus/PrometheusRegistryFactory.js'
import { ProjectInitializationMetrics } from './prometheus/ProjectInitializationMetrics.js'
import { createWorkloadIdentityMetrics } from './prometheus/workloadIdentityMetrics.js'
import { ProjectGroupContainerTelemetryHook } from './telemetry/ProjectGroupContainerTelemetryHook.js'
import { createProviders, Providers } from './providers.js'
import { SystemApiMiddlewareFactory, SystemGraphQLContextFactory, SystemGraphQLHandlerFactory } from './system/index.js'
import { createMigrationLockOptions } from './system/migrationLockOptions.js'
import { ContentQueryExecutorImpl } from './system/ContentQueryExecutor.js'
import { OidcBackchannelLogoutMiddlewareFactory, TenantApiMiddlewareFactory, TenantGraphQLHandlerFactory } from './tenant/index.js'
import {
	ContentSchemaTransferMappingFactory,
	ExportApiControllerFactory,
	ExportExecutor,
	ImportApiMiddlewareFactory,
	ImportExecutor,
	SystemSchemaTransferMappingFactory,
} from './transfer/index.js'
import { CryptoWrapper } from './utils/CryptoWrapper.js'
import { ApplicationWorkerManager } from './workers/index.js'
import { TestTransactionService } from './testing/index.js'

export type ProcessType =
	| 'singleNode'
	| 'clusterMaster'
	| 'clusterWorker'

export interface MasterContainer {
	initializer: Initializer
	application: Application
	providers: Providers
	applicationWorkers: ApplicationWorkerManager
	monitoringKoa: Koa
	contentRequestLog: ContentRequestLog | undefined
	/** Process-wide workload identity key cache; dispose it on shutdown. */
	workloadJwksRegistry: WorkloadJwksRegistry
}

export interface MasterContainerArgs {
	debugMode: boolean
	serverConfig: ServerConfig
	projectConfigResolver: ProjectConfigResolver
	tenantConfigResolver: TenantConfigResolver
	/** The environment the config was resolved from, so a plugin can read its own `<PROJECT>_*` values out of it. */
	env: Env
	plugins: Plugin[]
	logger: Logger
	version?: string
	processType: ProcessType
	/** Tracer built from the `telemetry` config; defaults to a no-op one. */
	tracer?: Tracer
}

export type MasterContainerBuilder = ReturnType<MasterContainerFactory['createBuilderInternal']>
export type MasterContainerHook = (builder: MasterContainerBuilder) => MasterContainerBuilder

export class MasterContainerFactory {
	createBuilder(args: MasterContainerArgs): MasterContainerBuilder {
		const builder = this.createBuilderInternal(args)
		const hooks = args.plugins
			.map(it => it.getMasterContainerHook?.())
			.filter((it): it is MasterContainerHook => it !== undefined)
		return hooks.reduce((acc, cb) => cb(acc), builder)
	}

	createBuilderInternal({
		serverConfig,
		debugMode,
		plugins,
		projectConfigResolver,
		tenantConfigResolver,
		env,
		version,
		logger,
		processType,
		tracer,
	}: MasterContainerArgs) {
		return new Builder({})
			.addService('serverConfig', () => serverConfig)
			.addService('env', () => env)
			.addService('debugMode', () => debugMode)
			.addService('version', () => version)
			.addService('processType', () => processType)
			.addService('projectConfigResolver', () => projectConfigResolver)
			.addService('tenantConfigResolver', () => tenantConfigResolver)
			.addService('plugins', () => plugins)
			.addService('providers', () => createProviders())
			.addService('egressGuard', ({ serverConfig }) => createEgressGuard(serverConfig.egress, logger))
			.addService('tenantContainerFactory', ({ providers, egressGuard }) => new TenantContainerFactory(providers, egressGuard))
			.addService('modificationHandlerFactory', () => new ModificationHandlerFactory(ModificationHandlerFactory.defaultFactoryMap))
			.addService(
				'executionContainerFactory',
				({ providers, serverConfig }) => new ExecutionContainerFactory(providers, serverConfig.contentApi?.whereOptimizer),
			)
			.addService('graphQlSchemaBuilderFactory', () => new GraphQlSchemaBuilderFactory())
			.addService(
				'contentGraphQLEngineResolver',
				({ serverConfig }) => new ContentGraphQLEngineResolver(serverConfig.contentApi?.graphqlEngine, serverConfig.contentApi?.graphqlJsonProjects),
			)
			.addService(
				'contentQueryExecutor',
				({ executionContainerFactory, graphQlSchemaBuilderFactory, contentGraphQLEngineResolver }) =>
					new ContentQueryExecutorImpl(executionContainerFactory, graphQlSchemaBuilderFactory, contentGraphQLEngineResolver),
			)
			.addService(
				'systemContainerFactory',
				({ providers, modificationHandlerFactory, contentQueryExecutor, serverConfig }) =>
					new SystemContainerFactory(
						providers,
						modificationHandlerFactory,
						contentQueryExecutor,
						createMigrationLockOptions(serverConfig.systemApi),
						serverConfig.systemApi?.eventsStatementTimeoutMs,
					),
			)
			.addService('contentPermissionFactory', ({}) => new PermissionFactory())
			.addService('databaseMetadataResolver', () => new DatabaseMetadataResolver())
			.addService('graphqlSchemaCache', ({ serverConfig }) =>
				new ContentApiSpecificCache<Schema, GraphQLSchemaFactoryResult>({
					ttlSeconds: serverConfig.contentApi?.schemaCacheTtlSeconds,
					maxEntries: serverConfig.contentApi?.schemaCacheMaxEntries,
					maxSize: serverConfig.contentApi?.schemaCacheMaxSizeMb === undefined
						? undefined
						: { limit: serverConfig.contentApi.schemaCacheMaxSizeMb, sizeOf: estimateGraphQLSchemaSizeMb },
				}))
			.addService(
				'graphQlSchemaFactory',
				({ plugins, providers, graphqlSchemaCache, contentPermissionFactory, graphQlSchemaBuilderFactory, contentGraphQLEngineResolver }) => {
					const contributors = plugins
						.map(it => (it.getSchemaContributor ? it.getSchemaContributor({ providers }) : null))
						.filter((it): it is GraphQLSchemaContributor => !!it)

					return new GraphQlSchemaFactory(
						graphqlSchemaCache,
						graphQlSchemaBuilderFactory,
						contentPermissionFactory,
						contributors,
						contentGraphQLEngineResolver,
					)
				},
			)
			.addService(
				'projectContainerFactoryFactory',
				({ plugins, providers, databaseMetadataResolver }) => new ProjectContainerFactoryFactory(plugins, providers, databaseMetadataResolver),
			)
			.addService('tenantGraphQLHandlerFactory', () => new TenantGraphQLHandlerFactory())
			.addService('systemGraphQLHandlerFactory', ({ debugMode }) => new SystemGraphQLHandlerFactory(debugMode))
			.addService('logger', () => logger)
			.addService('tracer', (): Tracer => tracer ?? noopTracer)
			.addService('projectInitializationMetrics', () => new ProjectInitializationMetrics())
			.addService('promRegistryFactory', ({ processType, version }) => new PrometheusRegistryFactory(processType, { version }))
			.addService('promRegistry', ({ promRegistryFactory, projectInitializationMetrics, processType, serverConfig }) => {
				const registry = promRegistryFactory.create()
				// A cluster master retries a project that failed at boot only when it runs an application worker itself; otherwise its 1 would stay under the `max` aggregation.
				const masterRunsWorker = serverConfig.applicationWorker !== undefined && serverConfig.applicationWorker !== 'all'
				if (processType !== 'clusterMaster' || masterRunsWorker) {
					registry.registerMetric(projectInitializationMetrics.gauge)
				}
				return registry
			})
			.addService('workloadIdentityConfig', ({ serverConfig }): WorkloadIdentity.InstanceConfig => {
				const config = serverConfig.workloadIdentity
				const defaults = WorkloadIdentity.defaultInstanceConfig
				return {
					egressAllowlist: config?.egressAllowlist ?? defaults.egressAllowlist,
					insecureIssuers: config?.insecureIssuers ?? defaults.insecureIssuers,
					caCertificates: config?.caCertificates ?? defaults.caCertificates,
					jwksMaxStalenessSeconds: config?.jwksMaxStaleness ?? defaults.jwksMaxStalenessSeconds,
				}
			})
			.addService('workloadIdentityMetrics', ({ promRegistry }) => createWorkloadIdentityMetrics(promRegistry))
			.addService(
				'workloadJwksRegistry',
				({ workloadIdentityConfig, workloadIdentityMetrics, logger }) =>
					new WorkloadJwksRegistry(workloadIdentityConfig, { metrics: workloadIdentityMetrics, logger }),
			)
			.addService(
				'projectGroupContainerFactory',
				({
					debugMode,
					providers,
					systemContainerFactory,
					tenantContainerFactory,
					projectContainerFactoryFactory,
					projectConfigResolver,
					tenantGraphQLHandlerFactory,
					systemGraphQLHandlerFactory,
					projectInitializationMetrics,
					logger,
					serverConfig,
					workloadJwksRegistry,
					workloadIdentityMetrics,
				}) =>
					new ProjectGroupContainerFactory(
						debugMode,
						providers,
						systemContainerFactory,
						tenantContainerFactory,
						projectContainerFactoryFactory,
						projectConfigResolver,
						tenantGraphQLHandlerFactory,
						systemGraphQLHandlerFactory,
						projectInitializationMetrics,
						logger,
						serverConfig.http?.trustedProxies ?? [],
						{ jwksRegistry: workloadJwksRegistry, metrics: workloadIdentityMetrics },
						serverConfig.http?.geoCountryHeader,
						serverConfig.projectIdleTimeoutSeconds,
					),
			)
			.addService('projectGroupContainerMetricsHook', ({ promRegistry }) => new ProjectGroupContainerMetricsHook(promRegistry))
			.addService(
				'projectGroupContainerResolver',
				({ tenantConfigResolver, projectGroupContainerFactory, projectGroupContainerMetricsHook }) => {
					const resolver = new ProjectGroupContainerResolver(tenantConfigResolver, projectGroupContainerFactory)
					resolver.on('create', ({ container, slug }) => projectGroupContainerMetricsHook.registerContainer(container, slug))
					return resolver
				},
			)
			.addService(
				'projectGroupContainerTelemetryHook',
				({ projectGroupContainerResolver, tracer, serverConfig }) =>
					new ProjectGroupContainerTelemetryHook(projectGroupContainerResolver, tracer, serverConfig.telemetry?.traces?.sql),
			)
			.addService(
				'projectGroupContainer',
				({ tenantConfigResolver, projectGroupContainerFactory, projectGroupContainerTelemetryHook, projectGroupContainerMetricsHook }) => {
					projectGroupContainerTelemetryHook.register()
					const container = projectGroupContainerFactory.create({ slug: undefined, config: tenantConfigResolver(undefined, {}) })
					projectGroupContainerTelemetryHook.registerContainer(container)
					projectGroupContainerMetricsHook.registerContainer(container)
					return container
				},
			)
			.addService('projectGroupResolver', ({ serverConfig, projectGroupContainerResolver }): ProjectGroupResolver => {
				const encryptionKey = serverConfig.projectGroup?.configEncryptionKey
					? createSecretKey(Buffer.from(serverConfig.projectGroup?.configEncryptionKey, 'hex'))
					: undefined
				return new ProjectGroupResolver(
					serverConfig.projectGroup?.domainMapping,
					serverConfig.projectGroup?.configHeader,
					serverConfig.projectGroup?.configEncryptionKey ? new CryptoWrapper(encryptionKey) : undefined,
					projectGroupContainerResolver,
				)
			})
			.addService('testTransactionService', ({ serverConfig }) =>
				new TestTransactionService(
					serverConfig.test?.transactions ?? false,
					(serverConfig.test?.transactionTtlSeconds ?? 60) * 1000,
				))
			.addService('notModifiedChecker', () => new NotModifiedChecker())
			.addService('contentQueryHandlerFactory', ({ debugMode }) => new ContentQueryHandlerFactory(debugMode))
			.addService('projectContextResolver', () => new ProjectContextResolver())
			.addService('contentRequestLog', ({ serverConfig, logger }) => {
				const options = serverConfig.contentApi?.requestLog
				return options ? new ContentRequestLog(options, logger) : undefined
			})
			.addService(
				'contentApiMiddlewareFactory',
				(
					{
						projectContextResolver,
						notModifiedChecker,
						executionContainerFactory,
						contentQueryHandlerFactory,
						graphQlSchemaFactory,
						testTransactionService,
						serverConfig,
						contentRequestLog,
					},
				) =>
					new ContentApiControllerFactory(
						notModifiedChecker,
						executionContainerFactory,
						contentQueryHandlerFactory,
						projectContextResolver,
						graphQlSchemaFactory,
						testTransactionService,
						serverConfig.contentApi?.forcePrimaryHeader ?? false,
						serverConfig.http?.requestMemoryBudget,
						contentRequestLog,
					),
			)
			.addService(
				'tenantApiMiddlewareFactory',
				({ serverConfig }) => new TenantApiMiddlewareFactory(serverConfig.contentApi?.forcePrimaryHeader ?? false),
			)
			.addService('oidcBackchannelLogoutMiddlewareFactory', () => new OidcBackchannelLogoutMiddlewareFactory())
			.addService('systemGraphQLContextFactory', () => new SystemGraphQLContextFactory())
			.addService(
				'systemApiMiddlewareFactory',
				({ debugMode, systemGraphQLContextFactory, projectContextResolver }) =>
					new SystemApiMiddlewareFactory(debugMode, systemGraphQLContextFactory, projectContextResolver),
			)
			.addService('contentSchemaTransferMappingFactory', () => new ContentSchemaTransferMappingFactory())
			.addService('systemSchemaTransferMappingFactory', () => new SystemSchemaTransferMappingFactory())
			.addService(
				'importExecutor',
				({ contentSchemaTransferMappingFactory, systemSchemaTransferMappingFactory, databaseMetadataResolver }) =>
					new ImportExecutor(contentSchemaTransferMappingFactory, systemSchemaTransferMappingFactory, databaseMetadataResolver),
			)
			.addService(
				'exportExecutor',
				({ contentSchemaTransferMappingFactory, systemSchemaTransferMappingFactory }) =>
					new ExportExecutor(contentSchemaTransferMappingFactory, systemSchemaTransferMappingFactory),
			)
			.addService(
				'importApiMiddlewareFactory',
				({ projectGroupResolver, importExecutor }) => new ImportApiMiddlewareFactory(projectGroupResolver, importExecutor),
			)
			.addService(
				'exportApiMiddlewareFactory',
				({ projectGroupResolver, exportExecutor }) => new ExportApiControllerFactory(projectGroupResolver, exportExecutor),
			)
			// Replaced by the panel plugin when it serves the panel; see `PanelApiMount`. Declared here so
			// a plugin can mount its API into the panel without depending on the panel package.
			.addService('panelApiMount', (): PanelApiMount => new DisabledPanelApiMount())
			.addService(
				'application',
				({ projectGroupResolver, serverConfig, logger, debugMode, version, promRegistry, tracer, projectGroupContainerTelemetryHook }) => {
					const app = new Application(
						projectGroupResolver,
						serverConfig,
						debugMode,
						version,
						logger,
						tracer,
					)
					app.addMiddleware(createColllectHttpMetricsMiddleware(promRegistry))
					projectGroupContainerTelemetryHook.register()

					return app
				},
			)
			.setupService(
				'application',
				(
					it,
					{
						contentApiMiddlewareFactory,
						tenantApiMiddlewareFactory,
						oidcBackchannelLogoutMiddlewareFactory,
						systemApiMiddlewareFactory,
						importApiMiddlewareFactory,
						exportApiMiddlewareFactory,
						testTransactionService,
					},
				) => {
					it.addRoute('content', '/content/:projectSlug/:stageSlug', contentApiMiddlewareFactory.create())
					it.addRoute('tenant', '/tenant', tenantApiMiddlewareFactory.create(), { carriesCredentials: true })
					// Register under a dedicated, non-GraphQL module so it is excluded from `forceHttpOk`
					// status coercion (graphqlModules = content/tenant/system): the OIDC Back-Channel Logout
					// response is not a GraphQL `{data,errors}` envelope and its HTTP status is part of the
					// spec contract (the IdP relies on a non-2xx status to detect/retry a failed logout).
					it.addRoute('oidc', '/oidc/backchannel-logout', oidcBackchannelLogoutMiddlewareFactory.create(), { carriesCredentials: true })
					it.addRoute('system', '/system/:projectSlug', systemApiMiddlewareFactory.create())
					it.addRoute('transfer', '/import', importApiMiddlewareFactory.create())
					it.addRoute('transfer', '/export', exportApiMiddlewareFactory.create())
					it.addRoute('misc', '/', homepageController)

					it.addInternalRoute('internal', '/health', () => {
						return new HttpResponse(200, 'OK')
					})

					if (testTransactionService.isEnabled()) {
						it.addInternalRoute('test', '/test/transaction', async ({ koa }) => {
							const method = koa.request.method
							if (method === 'POST') {
								return new HttpResponse(200, JSON.stringify({ token: testTransactionService.begin() }), 'application/json')
							}
							if (method === 'DELETE') {
								const token = koa.get('x-contember-test-session')
								const ok = token ? await testTransactionService.rollback(token) : false
								return new HttpResponse(ok ? 200 : 404, JSON.stringify({ ok }), 'application/json')
							}
							return new HttpResponse(405, JSON.stringify({ error: 'Method not allowed' }), 'application/json')
						})
					}
				},
			)
			.addService(
				'initializer',
				({ projectGroupContainer, serverConfig }) =>
					new Initializer(projectGroupContainer, { lazyInitFailedProjects: serverConfig.lazyInitFailedProjects ?? false }),
			)
			.addService('applicationWorkers', ({ projectGroupContainerTelemetryHook }) => {
				projectGroupContainerTelemetryHook.register()
				return new ApplicationWorkerManager()
			})
			.setupService('executionContainerFactory', (it, { plugins }) => {
				for (const plugin of plugins) {
					if (plugin.getExecutionContainerHook) {
						it.hooks.push(plugin.getExecutionContainerHook())
					}
				}
			})
			.addService('monitoringKoa', ({ promRegistry }) => {
				const app = new Koa()
				app.use(createShowMetricsMiddleware(promRegistry))
				app.use(createNotFoundMiddleware())

				return app
			})
	}

	create(args: MasterContainerArgs): MasterContainer {
		const container = this.createBuilder(args).build()
		return container.pick('initializer', 'application', 'providers', 'applicationWorkers', 'monitoringKoa', 'contentRequestLog', 'workloadJwksRegistry')
	}
}

// Retained heap per GraphQL type of a graphql-js content schema, from heap snapshots of large real schemas (3.4-4.1 KB).
// graphql-json schemas take several times less (not measured per type), so for them this likely overestimates.
const graphQLSchemaMbPerType = 0.004
const estimateGraphQLSchemaSizeMb = ({ schema }: GraphQLSchemaFactoryResult): number => {
	const typeCount = schema.engine === 'graphql-js' ? Object.keys(schema.schema.getTypeMap()).length : Object.keys(schema.schema.schema.t).length
	return typeCount * graphQLSchemaMbPerType
}
