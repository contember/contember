import { describe, expect, test } from 'bun:test'
import { Connection } from '@contember/database'
import { DatabaseContextFactory, ProjectInitializer } from '@contember/engine-system-api'
import { DatabaseContext, ProjectWithSecrets } from '@contember/engine-tenant-api'
import { createLogger, TestLoggerHandler } from '@contember/logger'
import { createMock } from '../../utils.js'
import { Initializer } from '../../../src/bootstrap/Initializer.js'
import { ContentSchemaResolver } from '../../../src/content/ContentSchemaResolver.js'
import { ProjectContainer, ProjectContainerFactory } from '../../../src/project/ProjectContainer.js'
import { ProjectContainerResolver } from '../../../src/project/ProjectContainerResolver.js'
import { ProjectDatabaseMetadataResolver } from '../../../src/project/ProjectDatabaseMetadataResolver.js'
import { ProjectConfig } from '../../../src/project/config.js'
import { tenantConfigSchema } from '../../../src/config/configSchema.js'
import { createProviders } from '../../../src/providers.js'

const unavailable = (): never => {
	throw new Error('Unused test dependency')
}

const loginFailure = () => new Error('password authentication failed for user "broken"')

const createHarness = () => {
	const loggerHandler = new TestLoggerHandler()
	const logger = createLogger(loggerHandler)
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
					if (project.slug === 'broken' && brokenLoginFails) {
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
		(slug): ProjectConfig => ({ slug, name: slug, stages: [], db }),
		{
			getProjectState: async () => 'valid',
			getProjectWithSecretsBySlug: async (_db, slug) => projects.find(it => it.slug === slug) ?? null,
		},
		tenantDatabaseContext,
		tenantConfigSchema({ db, mailer: {}, credentials: {}, secrets: {} }),
	)

	const initializer = new Initializer({
		logger,
		projectContainerResolver: resolver,
		tenantContainer: {
			databaseContext: tenantDatabaseContext,
			migrationsRunner: { run: async () => [] },
			projectManager: { getProjects: async () => projects },
		},
	})

	return {
		initializer,
		resolver,
		loggerHandler,
		initializeCalls,
		repairBrokenLogin: () => {
			brokenLoginFails = false
		},
	}
}

describe('engine boot with a project whose database login fails', () => {
	test('boot completes, logs the failure and initializes the healthy project', async () => {
		const { initializer, resolver, loggerHandler, initializeCalls } = createHarness()

		const initialized = await initializer.initialize()

		expect(initialized).toEqual(['healthy'])
		const failures = loggerHandler.messages.filter(it => it.level.name === 'error')
		expect(failures).toHaveLength(1)
		expect(failures[0].ownAttributes).toEqual({ project: 'broken' })
		expect(failures[0].message).toContain('password authentication failed')

		// The healthy project is served from the container initialized at boot.
		const healthy = await resolver.getProjectContainer('healthy')
		expect(healthy?.project.slug).toBe('healthy')
		expect(initializeCalls.get('healthy')).toBe(1)
	})

	test('the broken project is initialized again on its next request', async () => {
		const { initializer, resolver, initializeCalls, repairBrokenLogin } = createHarness()
		await initializer.initialize()
		expect(initializeCalls.get('broken')).toBe(1)

		// While the login still fails, the request fails and nothing is cached.
		await expect(resolver.getProjectContainer('broken')).rejects.toThrow('password authentication failed')
		expect(initializeCalls.get('broken')).toBe(2)

		repairBrokenLogin()
		const broken = await resolver.getProjectContainer('broken')
		expect(broken?.project.slug).toBe('broken')
		expect(initializeCalls.get('broken')).toBe(3)

		// Once initialized, it stays cached.
		await resolver.getProjectContainer('broken')
		expect(initializeCalls.get('broken')).toBe(3)
	})
})
