import { describe, expect, test } from 'bun:test'
import { Connection } from '@contember/database'
import { createConnectionMock } from '@contember/database-tester'
import { Running } from '@contember/engine-common'
import { ProjectContainer } from '@contember/engine-http'
import { DatabaseContextFactory } from '@contember/engine-system-api'
import { DatabaseContext, Project } from '@contember/engine-tenant-api'
import { createLogger, TestLoggerHandler } from '@contember/logger'
import { DispatchWorkerSupervisor } from '../../../src/dispatch/DispatchWorkerSupervisor.js'
import { ProjectDispatcherFactory } from '../../../src/dispatch/ProjectDispatcher.js'
import { createMock } from '../../src/utils.js'

const unavailable = (): never => {
	throw new Error('Unused test dependency')
}

const createHarness = ({ lazyInitFailedProjects }: { lazyInitFailedProjects: boolean }) => {
	const loggerHandler = new TestLoggerHandler()
	const logger = createLogger(loggerHandler)
	const db = { host: 'localhost', port: 5432, user: 'test', password: 'test', database: 'test' }
	const connection = Connection.create(db, () => {})
	const systemDatabaseContextFactory = new DatabaseContextFactory('system', { uuid: () => crypto.randomUUID() })
	const projects: Project[] = ['healthy', 'broken'].map(slug => ({ id: crypto.randomUUID(), slug, name: slug, config: {} }))

	const createContainer = (slug: string): ProjectContainer => ({
		project: { slug, name: slug, stages: [], db },
		logger,
		connection,
		readConnection: connection,
		systemDatabaseContextFactory,
		systemDatabaseContext: systemDatabaseContextFactory.create(connection),
		systemReadDatabaseContext: systemDatabaseContextFactory.create(connection),
		contentSchemaResolver: createMock<ProjectContainer['contentSchemaResolver']>({ clearCache: unavailable, getSchema: unavailable }),
		projectDatabaseMetadataResolver: createMock<ProjectContainer['projectDatabaseMetadataResolver']>({ resolveDatabaseMetadata: unavailable }),
		projectInitializer: createMock<ProjectContainer['projectInitializer']>({ initialize: unavailable }),
	})

	// A failed initialization is not cached by ProjectContainerResolver, so every call retries it.
	const getProjectContainer = async (slug: string): Promise<ProjectContainer | undefined> => {
		if (slug === 'broken') {
			throw new Error('password authentication failed for user "broken"')
		}
		return createContainer(slug)
	}

	const startedDispatchers: string[] = []
	const dispatcherFactory = createMock<ProjectDispatcherFactory>({
		create: ({ projectSlug }) => ({
			run: async (): Promise<Running> => {
				startedDispatchers.push(projectSlug)
				return { end: async () => {} }
			},
		}),
		removeProjectMetrics: () => {},
	})

	// The project_updated listener runs on the tenant connection: LISTEN on start, UNLISTEN on end.
	const tenantConnection = createConnectionMock([
		{ sql: 'LISTEN "project_updated"', response: {} },
		{ sql: 'UNLISTEN "project_updated"', response: {} },
	])
	const tenantDatabaseContext = new DatabaseContext(tenantConnection.createClient('tenant', {}), {
		uuid: () => crypto.randomUUID(),
		now: () => new Date(),
		randomBytes: unavailable,
		bcrypt: unavailable,
		bcryptCompare: unavailable,
		hash: unavailable,
		encrypt: unavailable,
		decrypt: unavailable,
		encryptionEnabled: false,
	})

	const supervisor = new DispatchWorkerSupervisor(dispatcherFactory, {
		projectContainerResolver: {
			getProjectContainer,
			on: () => () => {},
		},
		tenantContainer: {
			databaseContext: tenantDatabaseContext,
			projectManager: { getProjects: async () => projects },
		},
	}, { lazyInitFailedProjects })

	return {
		supervisor,
		logger,
		loggerHandler,
		startedDispatchers,
	}
}

describe('dispatch worker supervisor with a project whose database login fails', () => {
	test('by default the worker fails to start', async () => {
		const { supervisor, logger } = createHarness({ lazyInitFailedProjects: false })

		await expect(supervisor.run({ logger, onError: () => {} })).rejects.toThrow('password authentication failed')
	})

	test('with lazyInitFailedProjects it starts the workers of the other projects and logs the failure', async () => {
		const { supervisor, logger, loggerHandler, startedDispatchers } = createHarness({ lazyInitFailedProjects: true })
		const errors: unknown[] = []

		const running = await supervisor.run({ logger, onError: e => errors.push(e) })

		expect(startedDispatchers).toEqual(['healthy'])
		const failures = loggerHandler.messages.filter(it => it.level.name === 'error')
		expect(failures).toHaveLength(1)
		expect(failures[0].ownAttributes).toEqual({ project: 'broken' })
		expect(failures[0].message).toContain('password authentication failed')

		await running.end()
		expect(errors).toEqual([])
	})
})
