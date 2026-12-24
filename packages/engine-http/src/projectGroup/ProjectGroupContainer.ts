import { Builder } from '@contember/dic'
import { Connection } from '@contember/database'
import {
	ProjectInitializer as ProjectInitializerInterface,
	ProjectSchemaResolver as ProjectSchemaResolverInterface,
	TenantContainer,
	TenantContainerFactory,
	WorkloadIdentityMetrics,
	WorkloadJwksRegistry,
} from '@contember/engine-tenant-api'
import { TenantConfig } from '../config/config.js'
import {
	ProjectContainerFactoryFactory,
	ProjectContainerResolver,
	ProjectInitializer,
	ProjectInitializerProxy,
	ProjectSchemaResolver,
	ProjectSchemaResolverProxy,
} from '../project/index.js'
import { SystemContainer, SystemContainerFactory } from '@contember/engine-system-api'
import { ProjectConfigResolver } from '../config/projectConfigResolver.js'
import { createSecretKey } from 'node:crypto'
import { Logger } from '@contember/logger'
import { TenantGraphQLHandler, TenantGraphQLHandlerFactory } from '../tenant/index.js'
import { SystemGraphQLHandler, SystemGraphQLHandlerFactory } from '../system/index.js'
import { Authenticator } from '../common/index.js'
import { ProjectMembershipFetcher, ProjectMembershipResolver } from '../content/index.js'
import { Providers } from '../providers.js'
import { CryptoWrapper } from '../utils/CryptoWrapper.js'
import { ProjectInitializationMetrics } from '../prometheus/ProjectInitializationMetrics.js'

/**
 * Normalizes a token list that may be provided either as an array (JSON config)
 * or as a comma/whitespace-separated string (env-based config) into an array of
 * non-empty tokens.
 */
const normalizeTokenList = (value: string | readonly string[] | undefined): readonly string[] | undefined => {
	if (value === undefined) {
		return undefined
	}
	const items = (Array.isArray(value) ? value : (value as string).split(/[\s,]+/))
		.map(it => it.trim())
		.filter(it => it.length > 0)
	return items.length > 0 ? items : undefined
}

export interface ProjectGroupContainer {
	slug: string | undefined

	logger: Logger
	authenticator: Authenticator
	projectMembershipResolver: ProjectMembershipResolver

	projectContainerResolver: ProjectContainerResolver
	projectSchemaResolver: ProjectSchemaResolverInterface
	projectInitializer: ProjectInitializerInterface

	tenantContainer: TenantContainer
	tenantGraphQLHandler: TenantGraphQLHandler

	systemContainer: SystemContainer
	systemGraphQLHandler: SystemGraphQLHandler
}

interface ProjectGroupContainerFactoryArgs {
	config: TenantConfig
	slug: string | undefined
}

export class ProjectGroupContainerFactory {
	constructor(
		private readonly debug: boolean,
		private readonly providers: Providers,
		private readonly systemContainerFactory: SystemContainerFactory,
		private readonly tenantContainerFactory: TenantContainerFactory,
		private readonly projectContainerFactoryFactory: ProjectContainerFactoryFactory,
		private readonly projectConfigResolver: ProjectConfigResolver,
		private readonly tenantGraphQLHandlerFactory: TenantGraphQLHandlerFactory,
		private readonly systemGraphQLHandlerFactory: SystemGraphQLHandlerFactory,
		private readonly projectInitializationMetrics: ProjectInitializationMetrics,
		private readonly logger: Logger,
		private readonly trustedProxies: readonly string[],
		/** Process-wide: one key cache and one metrics sink for every project group. */
		private readonly workloadIdentity: { readonly jwksRegistry: WorkloadJwksRegistry; readonly metrics: WorkloadIdentityMetrics },
		/** A03: configured trusted geo-country header name, or undefined when off. */
		private readonly geoCountryHeader?: string,
		private readonly projectIdleTimeoutSeconds?: number,
	) {}

	public create({ config, slug }: ProjectGroupContainerFactoryArgs): ProjectGroupContainer {
		return new Builder({})
			.addService('slug', () => slug)
			.addService('logger', ({ slug }) => this.logger.child({ projectGroup: slug }))
			.addService('providers', () => this.providers)
			.addService('tenantDbCredentials', () => config.db)
			.addService(
				'tenantConnection',
				({ tenantDbCredentials, logger }): Connection.ConnectionType => Connection.create(tenantDbCredentials, err => logger.error(err)),
			)
			.addService('tenantReadConnection', ({ tenantDbCredentials, logger, tenantConnection }) => {
				if (!tenantDbCredentials.read) {
					return tenantConnection
				}
				return Connection.create(
					{
						...tenantDbCredentials,
						...tenantDbCredentials.read,
						pool: {
							...tenantDbCredentials.pool,
							...tenantDbCredentials.read.pool,
						},
					},
					err => logger.error(err),
					{ retryStaleConnection: true },
				)
			})
			.addService('projectSchemaResolver', () => new ProjectSchemaResolverProxy())
			.addService('projectInitializer', () => new ProjectInitializerProxy())
			.addService(
				'tenantContainer',
				({ tenantConnection, tenantReadConnection, tenantDbCredentials, projectSchemaResolver, projectInitializer, logger }) => {
					const encryptionKey = config.secrets.encryptionKey
						? createSecretKey(Buffer.from(config.secrets.encryptionKey, 'hex'))
						: undefined

					const cryptoWrapper = new CryptoWrapper(encryptionKey)
					return this.tenantContainerFactory.create({
						connection: tenantConnection,
						readConnection: tenantReadConnection,
						dbCredentials: tenantDbCredentials,
						mailOptions: config.mailer,
						tenantCredentials: {
							...config.credentials,
							rootTokens: normalizeTokenList(config.credentials.rootTokens),
							rootTokenHashes: normalizeTokenList(config.credentials.rootTokenHashes),
						},
						projectInitializer,
						projectSchemaResolver,
						logger,
						cryptoProviders: {
							decrypt: cryptoWrapper.decrypt.bind(cryptoWrapper),
							encrypt: cryptoWrapper.encrypt.bind(cryptoWrapper),
							encryptionEnabled: cryptoWrapper.enabled,
						},
						dataSigner: cryptoWrapper.enabled ? (purpose, value) => cryptoWrapper.sign(purpose, value) : null,
						workloadIdentity: this.workloadIdentity,
					})
				},
			)
			.addService('tenantDatabase', ({ tenantContainer }) => tenantContainer.databaseContext)
			.addService('tenantReadDatabase', ({ tenantContainer }) => tenantContainer.readDatabaseContext)
			.addService('identityFetcher', ({ tenantContainer: { identityFetcher } }) => identityFetcher)
			.addService('systemContainer', ({ identityFetcher, slug }) => this.systemContainerFactory.create({ identityFetcher, projectGroup: slug }))
			.addService('schemaProvider', ({ systemContainer }) => systemContainer.schemaProvider)
			.addService('projectContainerFactory', ({ schemaProvider, logger }) => this.projectContainerFactoryFactory.create(schemaProvider, logger))
			.addService('tenantProjectManager', ({ tenantContainer }) => tenantContainer.projectManager)
			.addService('tenantProjectMemberManager', ({ tenantContainer }) => tenantContainer.projectMemberManager)
			.addService(
				'projectContainerResolver',
				({ projectContainerFactory, tenantProjectManager, tenantDatabase, tenantReadDatabase, logger }) =>
					new ProjectContainerResolver(
						projectContainerFactory,
						this.projectConfigResolver,
						tenantProjectManager,
						{ primary: tenantDatabase, read: tenantReadDatabase },
						config,
						this.projectInitializationMetrics.forProjectGroup(slug),
						this.projectIdleTimeoutSeconds !== undefined ? { idleTimeoutSeconds: this.projectIdleTimeoutSeconds, logger } : undefined,
					),
			)
			.setupService('projectSchemaResolver', (it, { projectContainerResolver }) => {
				it.setResolver(new ProjectSchemaResolver(projectContainerResolver))
			})
			.setupService('projectInitializer', (it, { projectContainerResolver }) => {
				it.setInitializer(new ProjectInitializer(projectContainerResolver))
			})
			.addService('tenantGraphQLHandler', ({ tenantContainer }) => this.tenantGraphQLHandlerFactory.create(tenantContainer.resolvers))
			.addService('systemGraphQLHandler', ({ systemContainer }) => this.systemGraphQLHandlerFactory.create(systemContainer.systemResolversFactory))
			.addService(
				'authenticator',
				({ tenantDatabase, tenantReadDatabase, tenantContainer }) =>
					new Authenticator(
						tenantDatabase,
						tenantReadDatabase,
						tenantContainer.apiKeyManager,
						tenantContainer.workloadTokenVerifier,
						this.trustedProxies,
						this.geoCountryHeader,
					),
			)
			.addService(
				'projectMembershipResolver',
				({ tenantProjectMemberManager, tenantDatabase, tenantReadDatabase, tenantContainer }) =>
					new ProjectMembershipResolver(
						this.debug,
						new ProjectMembershipFetcher(tenantProjectMemberManager, tenantContainer.workloadIdentityManager, {
							primary: tenantDatabase,
							read: tenantReadDatabase,
						}),
					),
			)
			.build()
			.pick(
				'projectContainerResolver',
				'projectSchemaResolver',
				'projectInitializer',
				'systemContainer',
				'systemGraphQLHandler',
				'tenantContainer',
				'authenticator',
				'projectMembershipResolver',
				'tenantGraphQLHandler',
				'slug',
				'logger',
			)
	}
}
