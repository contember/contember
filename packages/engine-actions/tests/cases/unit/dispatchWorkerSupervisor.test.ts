import { describe, expect, test } from 'bun:test'
import { Client, Connection, EventManager } from '@contember/database'
import { EventManager as ResolverEventManager, Running } from '@contember/engine-common'
import { ProjectContainer, ProjectContainerResolverEvents } from '@contember/engine-http'
import { DatabaseContextFactory } from '@contember/engine-system-api'
import { DatabaseContext, Project } from '@contember/engine-tenant-api'
import { createLogger, TestLoggerHandler } from '@contember/logger'
import { Registry } from '@prometheus-io/client'
import { ActionsMetrics } from '../../../src/ActionsMetrics.js'
import { DispatchWorkerSupervisor } from '../../../src/dispatch/DispatchWorkerSupervisor.js'
import { EventDispatcher } from '../../../src/dispatch/EventDispatcher.js'
import { ProjectDispatcherFactory } from '../../../src/dispatch/ProjectDispatcher.js'
import { createMock } from '../../src/utils.js'

const unavailable = (): never => {
	throw new Error('Unused test dependency')
}

type NotificationMessage = { processId: number; channel: string; payload?: string }

/** A tenant connection that answers every query with no rows and can deliver a NOTIFY to its listeners. */
class NotifyingConnection implements Connection.ConnectionType, Connection.AcquiredConnectionLike {
	public readonly eventManager = new EventManager()
	public readonly queries: string[] = []
	private readonly notificationListeners = new Set<(message: NotificationMessage) => void>()

	async query<Row extends Record<string, any>>(sql: string): Promise<Connection.Result<Row>> {
		this.queries.push(sql)
		return { rowCount: 0, rows: [] }
	}

	async scope<Result>(callback: (connection: Connection.AcquiredConnectionLike) => Promise<Result> | Result): Promise<Result> {
		return await callback(this)
	}

	async transaction(): Promise<never> {
		return unavailable()
	}

	on(event: 'notification', listener: (message: NotificationMessage) => void): () => void
	on(event: 'end', listener: () => void): () => void
	on(event: 'error', listener: (error: unknown) => void): () => void
	on(event: 'notification' | 'end' | 'error', listener: (message: NotificationMessage) => void): () => void {
		if (event !== 'notification') {
			return () => {}
		}
		this.notificationListeners.add(listener)
		return () => this.notificationListeners.delete(listener)
	}

	notify(channel: string, payload: string): void {
		this.notificationListeners.forEach(it => it({ processId: 0, channel, payload }))
	}

	createClient(schema: string, queryMeta: Record<string, any>): Client {
		return new Client(this, schema, queryMeta, new EventManager(this.eventManager))
	}

	getPoolStatus(): undefined {
		return undefined
	}
}

const waitUntil = async (condition: () => boolean) => {
	for (let i = 0; i < 100 && !condition(); i++) {
		await Bun.sleep(1)
	}
}

const createHarness = (
	{ lazyInitFailedProjects, brokenFromStart = true, failingDispatcher, projectGroup, projectDispatcherFactory }: {
		lazyInitFailedProjects: boolean
		brokenFromStart?: boolean
		failingDispatcher?: string
		projectGroup?: string
		/** Runs real dispatch workers instead of the recorded stub. */
		projectDispatcherFactory?: ProjectDispatcherFactory
	},
) => {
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
		systemDatabaseContext: systemDatabaseContextFactory.create(new NotifyingConnection()),
		systemReadDatabaseContext: systemDatabaseContextFactory.create(connection),
		contentSchemaResolver: createMock<ProjectContainer['contentSchemaResolver']>({ clearCache: unavailable, getSchema: unavailable }),
		projectDatabaseMetadataResolver: createMock<ProjectContainer['projectDatabaseMetadataResolver']>({ resolveDatabaseMetadata: unavailable }),
		projectInitializer: createMock<ProjectContainer['projectInitializer']>({ initialize: unavailable }),
	})

	// A failed initialization is not cached by ProjectContainerResolver, so every call retries it.
	let brokenLoginFails = brokenFromStart
	const getProjectContainer = async (slug: string): Promise<ProjectContainer | undefined> => {
		if (slug === 'broken' && brokenLoginFails) {
			throw new Error('password authentication failed for user "broken"')
		}
		return createContainer(slug)
	}

	const startedDispatchers: string[] = []
	const endedDispatchers: string[] = []
	const dispatcherFactory = projectDispatcherFactory ?? createMock<ProjectDispatcherFactory>({
		create: ({ projectSlug }) => ({
			run: async (): Promise<Running> => {
				if (projectSlug === failingDispatcher) {
					throw new Error(`dispatcher of ${projectSlug} failed to start`)
				}
				startedDispatchers.push(projectSlug)
				return { end: async () => void endedDispatchers.push(projectSlug) }
			},
		}),
		removeProjectMetrics: () => {},
	})

	// The project_updated listener runs on the tenant connection.
	const tenantConnection = new NotifyingConnection()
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

	// Retains per container, as ProjectContainerResolver counts them for idle eviction.
	const retained = new Map<ProjectContainer, number>()
	const resolverEvents = new ResolverEventManager<ProjectContainerResolverEvents>()

	const supervisor = new DispatchWorkerSupervisor(dispatcherFactory, {
		slug: projectGroup,
		projectContainerResolver: {
			getProjectContainer,
			on: resolverEvents.on.bind(resolverEvents),
			retain: container => {
				retained.set(container, (retained.get(container) ?? 0) + 1)
				let released = false
				return () => {
					if (!released) {
						released = true
						retained.set(container, (retained.get(container) ?? 0) - 1)
					}
				}
			},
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
		endedDispatchers,
		tenantConnection,
		retained,
		resolverEvents,
		createContainer,
		removeProject: (slug: string) => {
			projects.splice(projects.findIndex(it => it.slug === slug), 1)
		},
		breakLogin: () => {
			brokenLoginFails = true
		},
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

	test('by default a reload that fails ends the worker through onError', async () => {
		const { supervisor, logger, tenantConnection, breakLogin } = createHarness({ lazyInitFailedProjects: false, brokenFromStart: false })
		const errors: unknown[] = []
		await supervisor.run({ logger, onError: e => errors.push(e) })

		breakLogin()
		tenantConnection.notify('project_updated', 'some-project-id')
		await waitUntil(() => errors.length > 0)

		expect(errors).toHaveLength(1)
		expect(String(errors[0])).toContain('password authentication failed')
		expect(tenantConnection.queries).toContain('UNLISTEN "project_updated"')
	})

	test('with lazyInitFailedProjects a reload skips the failing project and restarts the others', async () => {
		const { supervisor, logger, loggerHandler, startedDispatchers, tenantConnection, breakLogin } = createHarness({
			lazyInitFailedProjects: true,
			brokenFromStart: false,
		})
		const errors: unknown[] = []
		const running = await supervisor.run({ logger, onError: e => errors.push(e) })
		expect(startedDispatchers).toEqual(['healthy', 'broken'])

		breakLogin()
		tenantConnection.notify('project_updated', 'some-project-id')
		const brokenSkipped = () => loggerHandler.messages.some(it => it.level.name === 'error' && it.ownAttributes.project === 'broken')
		await waitUntil(brokenSkipped)

		expect(brokenSkipped()).toBe(true)
		expect(startedDispatchers).toEqual(['healthy', 'broken', 'healthy'])
		expect(errors).toEqual([])
		await running.end()
	})
})

describe('dispatch worker supervisor and idle eviction', () => {
	const retainedSlugs = (retained: Map<ProjectContainer, number>) =>
		[...retained].filter(([, count]) => count > 0).map(([container, count]) => `${container.project.slug}:${count}`).sort()

	test('a running worker retains its container until it ends, and a reload moves the retain to the new container', async () => {
		const { supervisor, logger, tenantConnection, retained, startedDispatchers } = createHarness({
			lazyInitFailedProjects: false,
			brokenFromStart: false,
		})
		const running = await supervisor.run({ logger, onError: () => {} })
		expect(retainedSlugs(retained)).toEqual(['broken:1', 'healthy:1'])
		const firstContainers = [...retained.keys()]

		tenantConnection.notify('project_updated', 'some-project-id')
		await waitUntil(() => startedDispatchers.length === 4)

		expect(retainedSlugs(retained)).toEqual(['broken:1', 'healthy:1'])
		expect(firstContainers.map(it => retained.get(it))).toEqual([0, 0])

		await running.end()
		expect(retainedSlugs(retained)).toEqual([])
	})

	test('a worker that fails to start releases its container', async () => {
		const { supervisor, logger, retained } = createHarness({
			lazyInitFailedProjects: false,
			brokenFromStart: false,
			failingDispatcher: 'broken',
		})

		await expect(supervisor.run({ logger, onError: () => {} })).rejects.toThrow('dispatcher of broken failed to start')
		expect([...retained.keys()].map(it => it.project.slug).sort()).toEqual(['broken', 'healthy'])
		expect(retainedSlugs(retained)).toEqual([])
	})

	test('a destroy ends the worker only when it destroys the container that worker runs on', async () => {
		const { supervisor, logger, retained, resolverEvents, createContainer, endedDispatchers } = createHarness({
			lazyInitFailedProjects: false,
			brokenFromStart: false,
		})
		const running = await supervisor.run({ logger, onError: () => {} })
		const healthy = [...retained.keys()].find(it => it.project.slug === 'healthy')
		if (!healthy) {
			throw new Error('the healthy project has no retained container')
		}

		resolverEvents.fire('destroy', { container: createContainer('healthy') })
		await Bun.sleep(5)
		expect(endedDispatchers).toEqual([])
		expect(retained.get(healthy)).toBe(1)

		resolverEvents.fire('destroy', { container: healthy })
		await waitUntil(() => endedDispatchers.length > 0)
		expect(endedDispatchers).toEqual(['healthy'])
		expect(retained.get(healthy)).toBe(0)

		await running.end()
	})
})

describe('dispatch worker supervisors of two project groups', () => {
	test('projects with the same slug have separate series, and removing one drops only its own', async () => {
		const registry = new Registry()
		const projectDispatcherFactory = new ProjectDispatcherFactory(
			createMock<EventDispatcher>({
				processBatch: async () => ({
					succeeded: 1,
					retried: 0,
					failedAfterAttempt: 0,
					failedUnknownTarget: 0,
					failedAttempts: 0,
					backoffMs: undefined,
				}),
			}),
			new ActionsMetrics(registry),
		)
		const createGroup = (projectGroup: string) =>
			createHarness({ lazyInitFailedProjects: false, brokenFromStart: false, projectGroup, projectDispatcherFactory })
		const seriesOfHealthy = async () =>
			(await registry.metrics()).split('\n')
				.filter(it => it.includes('contember_project="healthy"'))
				.map(it => it.slice(0, it.lastIndexOf(' ')))
				.sort()
		const expectedSeries = (projectGroup: string) => [
			`contember_actions_events_succeeded_total{contember_project_group="${projectGroup}",contember_project="healthy"}`,
			`contember_actions_worker_heartbeat_timestamp_seconds{contember_project_group="${projectGroup}",contember_project="healthy"}`,
		]
		const waitForSeries = async (expected: string[]) => {
			for (let i = 0; i < 100 && !Bun.deepEquals(await seriesOfHealthy(), expected); i++) {
				await Bun.sleep(1)
			}
			expect(await seriesOfHealthy()).toEqual(expected)
		}
		const acme = createGroup('acme')
		const globex = createGroup('globex')
		const running = await Promise.all([acme, globex].map(it => it.supervisor.run({ logger: it.logger, onError: () => {} })))
		await waitForSeries([...expectedSeries('acme'), ...expectedSeries('globex')].sort())

		acme.removeProject('healthy')
		acme.tenantConnection.notify('project_updated', 'some-project-id')
		await waitForSeries(expectedSeries('globex'))

		await Promise.all(running.map(it => it.end()))
	})
})
