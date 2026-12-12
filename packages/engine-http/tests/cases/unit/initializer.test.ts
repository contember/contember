import { describe, expect, test } from 'bun:test'
import { Connection } from '@contember/database'
import { DatabaseContextFactory, ProjectInitializer } from '@contember/engine-system-api'
import { DatabaseContext, ProjectWithSecrets } from '@contember/engine-tenant-api'
import { createLogger, LogLevels, TestLoggerHandler } from '@contember/logger'
import { SentryClient } from '@contember/sentry-client'
import { Registry } from '@prometheus-io/client'
import { createMock } from '../../utils.js'
import { Initializer } from '../../../src/bootstrap/Initializer.js'
import { ContentSchemaResolver } from '../../../src/content/ContentSchemaResolver.js'
import { ProjectContainer, ProjectContainerFactory } from '../../../src/project/ProjectContainer.js'
import { ProjectContainerResolver } from '../../../src/project/ProjectContainerResolver.js'
import { ProjectDatabaseMetadataResolver } from '../../../src/project/ProjectDatabaseMetadataResolver.js'
import { ProjectConfig } from '../../../src/project/config.js'
import { tenantConfigSchema } from '../../../src/config/configSchema.js'
import { createProviders } from '../../../src/providers.js'
import { ProjectInitializationMetrics } from '../../../src/prometheus/ProjectInitializationMetrics.js'
import { SentryLoggerHandler } from '../../../src/utils/sentry.js'

const unavailable = (): never => {
	throw new Error('Unused test dependency')
}

const loginFailure = () => new Error('password authentication failed for user "broken"')

const createHarness = (
	{ lazyInitFailedProjects, brokenFailsIn = 'login' }: { lazyInitFailedProjects: boolean; brokenFailsIn?: 'login' | 'config' },
) => {
	const loggerHandler = new TestLoggerHandler()
	const logger = createLogger(loggerHandler)
	const sentryReports: { error: unknown; project: string | undefined }[] = []
	logger.addHandler(
		new SentryLoggerHandler(
			LogLevels.warn,
			createMock<SentryClient>({
				captureException: (error, scope) => {
					sentryReports.push({ error, project: scope?.tags?.project })
					return 'event-id'
				},
				captureMessage: unavailable,
				flush: unavailable,
				close: unavailable,
			}),
		),
	)
	const metrics = new ProjectInitializationMetrics()
	const providers = createProviders()
	const db = { host: 'localhost', port: 5432, user: 'test', password: 'test', database: 'test' }
	const connection = Connection.create(db, () => {})
	const systemDatabaseContextFactory = new DatabaseContextFactory('system', providers)
	const createProject = (slug: string): ProjectWithSecrets => ({
		id: crypto.randomUUID(),
		slug,
		name: slug,
		config: {},
		secrets: {},
		updatedAt: new Date(),
	})
	const projects = [createProject('healthy'), createProject('broken')]

	// The broken project's database rejects its login until the test repairs it.
	let brokenLoginFails = true
	const initializeCalls = new Map<string, number>()

	const factory = createMock<ProjectContainerFactory>({
		createContainer: ({ project }): ProjectContainer => ({
			project,
			logger,
			connection,
			readConnection: connection,
			systemDatabaseContextFactory,
			systemDatabaseContext: systemDatabaseContextFactory.create(connection),
			systemReadDatabaseContext: systemDatabaseContextFactory.create(connection),
			contentSchemaResolver: createMock<ContentSchemaResolver>({ clearCache: unavailable, getSchema: unavailable }),
			projectDatabaseMetadataResolver: createMock<ProjectDatabaseMetadataResolver>({ resolveDatabaseMetadata: unavailable }),
			projectInitializer: createMock<ProjectInitializer>({
				initialize: async () => {
					initializeCalls.set(project.slug, (initializeCalls.get(project.slug) ?? 0) + 1)
					if (project.slug === 'broken' && brokenFailsIn === 'login' && brokenLoginFails) {
						throw loginFailure()
					}
				},
			}),
		}),
	})

	const tenantDatabaseContext = new DatabaseContext(connection.createClient('tenant', {}), {
		...providers,
		encrypt: unavailable,
		decrypt: unavailable,
		encryptionEnabled: false,
	})
	const resolver = new ProjectContainerResolver(
		factory,
		(slug): ProjectConfig => {
			if (slug === 'broken' && brokenFailsIn === 'config') {
				throw new Error('ENV variable "BROKEN_DB_PASSWORD" not found.')
			}
			return { slug, name: slug, stages: [], db }
		},
		{
			getProjectState: async () => 'valid',
			getProjectWithSecretsBySlug: async (_db, slug) => projects.find(it => it.slug === slug) ?? null,
		},
		{ primary: tenantDatabaseContext, read: tenantDatabaseContext },
		tenantConfigSchema({ db, mailer: {}, credentials: {}, secrets: {} }),
		metrics.forProjectGroup(undefined),
	)

	const initializer = new Initializer({
		logger,
		projectContainerResolver: resolver,
		tenantContainer: {
			databaseContext: tenantDatabaseContext,
			migrationsRunner: { run: async () => [] },
			projectManager: { getProjects: async () => projects },
		},
	}, { lazyInitFailedProjects })

	const registry = new Registry()
	registry.registerMetric(metrics.gauge)
	const initializationFailed = async (): Promise<Record<string, number>> => {
		const values: Record<string, number> = {}
		for (const line of (await registry.metrics()).split('\n')) {
			const match = /^contember_project_initialization_failed\{contember_project="([^"]+)",contember_project_group="unknown"\} (\d+)$/.exec(line)
			if (match) {
				values[match[1]] = Number(match[2])
			}
		}
		return values
	}

	return {
		initializer,
		resolver,
		loggerHandler,
		sentryReports,
		initializationFailed,
		initializeCalls,
		repairBrokenLogin: () => {
			brokenLoginFails = false
		},
	}
}

describe('engine boot with a project whose database login fails, by default', () => {
	test('the boot fails, so a broken deploy never becomes ready', async () => {
		const { initializer, initializationFailed } = createHarness({ lazyInitFailedProjects: false })

		await expect(initializer.initialize()).rejects.toThrow('password authentication failed')
		expect(await initializationFailed()).toEqual({ healthy: 0, broken: 1 })
	})
})

describe('engine boot with a project whose database login fails, with lazyInitFailedProjects', () => {
	test('boot completes, reports the failure and initializes the healthy project', async () => {
		const { initializer, resolver, loggerHandler, sentryReports, initializationFailed, initializeCalls } = createHarness({
			lazyInitFailedProjects: true,
		})

		const initialized = await initializer.initialize()

		expect(initialized).toEqual(['healthy'])
		const failures = loggerHandler.messages.filter(it => it.level.name === 'error')
		expect(failures).toHaveLength(1)
		expect(failures[0].ownAttributes).toEqual({ project: 'broken' })
		expect(failures[0].message).toContain('password authentication failed')
		expect(sentryReports).toHaveLength(1)
		expect(sentryReports[0].project).toBe('broken')
		expect(String(sentryReports[0].error)).toContain('password authentication failed')
		expect(await initializationFailed()).toEqual({ healthy: 0, broken: 1 })

		// The healthy project is served from the container initialized at boot.
		const healthy = await resolver.getProjectContainer('healthy')
		expect(healthy?.project.slug).toBe('healthy')
		expect(initializeCalls.get('healthy')).toBe(1)
	})

	test('a project whose config cannot be resolved is reported the same way', async () => {
		const { initializer, sentryReports, initializationFailed } = createHarness({ lazyInitFailedProjects: true, brokenFailsIn: 'config' })

		expect(await initializer.initialize()).toEqual(['healthy'])
		expect(sentryReports.map(it => it.project)).toEqual(['broken'])
		expect(await initializationFailed()).toEqual({ healthy: 0, broken: 1 })
	})

	test('the broken project is initialized again on its next request', async () => {
		const { initializer, resolver, initializeCalls, initializationFailed, repairBrokenLogin } = createHarness({ lazyInitFailedProjects: true })
		await initializer.initialize()
		expect(initializeCalls.get('broken')).toBe(1)

		// While the login still fails, the request fails and nothing is cached.
		await expect(resolver.getProjectContainer('broken')).rejects.toThrow('password authentication failed')
		expect(initializeCalls.get('broken')).toBe(2)
		expect(await initializationFailed()).toEqual({ healthy: 0, broken: 1 })

		repairBrokenLogin()
		const broken = await resolver.getProjectContainer('broken')
		expect(broken?.project.slug).toBe('broken')
		expect(initializeCalls.get('broken')).toBe(3)
		expect(await initializationFailed()).toEqual({ healthy: 0, broken: 0 })

		// Once initialized, it stays cached.
		await resolver.getProjectContainer('broken')
		expect(initializeCalls.get('broken')).toBe(3)
	})
})
