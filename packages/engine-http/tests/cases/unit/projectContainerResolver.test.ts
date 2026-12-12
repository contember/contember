import { afterEach, describe, expect, setSystemTime, test } from 'bun:test'
import { Connection } from '@contember/database'
import { DatabaseContextFactory, ProjectInitializer } from '@contember/engine-system-api'
import { DatabaseContext, ProjectWithSecrets } from '@contember/engine-tenant-api'
import { createLogger, TestLoggerHandler } from '@contember/logger'
import { createMock } from '../../utils.js'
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

const createHarness = ({ idleTimeoutSeconds }: { idleTimeoutSeconds?: number } = {}) => {
	const logger = createLogger(new TestLoggerHandler())
	const providers = createProviders()
	const db = { host: 'localhost', port: 5432, user: 'test', password: 'test', database: 'test' }
	const connection = Connection.create(db, () => {})
	const systemDatabaseContextFactory = new DatabaseContextFactory('system', providers)
	const project: ProjectWithSecrets = {
		id: 'b1f4c3e2-7d6a-4b5c-9e8f-0a1b2c3d4e5f',
		slug: 'blog',
		name: 'Blog',
		config: {},
		secrets: {},
		updatedAt: new Date(),
	}
	const projectConfig: ProjectConfig = {
		slug: project.slug,
		name: project.name,
		stages: [],
		db,
	}

	const tenantDatabase = new DatabaseContext(connection.createClient('tenant', {}), {
		...providers,
		encrypt: unavailable,
		decrypt: unavailable,
		encryptionEnabled: false,
	})

	let initialize = async () => {}
	let getProjectState = async (): Promise<'valid' | 'not_found' | 'updated'> => 'valid'
	const factory = createMock<ProjectContainerFactory>({
		createContainer: (): ProjectContainer => ({
			project: projectConfig,
			logger,
			connection,
			readConnection: connection,
			systemDatabaseContextFactory,
			systemDatabaseContext: systemDatabaseContextFactory.create(connection),
			systemReadDatabaseContext: systemDatabaseContextFactory.create(connection),
			contentSchemaResolver: createMock<ContentSchemaResolver>({ clearCache: unavailable, getSchema: unavailable }),
			projectDatabaseMetadataResolver: createMock<ProjectDatabaseMetadataResolver>({ resolveDatabaseMetadata: unavailable }),
			projectInitializer: createMock<ProjectInitializer>({ initialize: () => initialize() }),
		}),
	})

	const resolver = new ProjectContainerResolver(
		factory,
		() => projectConfig,
		{
			getProjectState: () => getProjectState(),
			getProjectWithSecretsBySlug: async () => project,
		},
		{ primary: tenantDatabase, read: tenantDatabase },
		tenantConfigSchema({ db, mailer: {}, credentials: {}, secrets: {} }),
		{ succeeded: () => {}, failed: () => {} },
		idleTimeoutSeconds !== undefined ? { idleTimeoutSeconds, logger } : undefined,
	)

	// Mimics a per-container registration such as the pool metrics: registered on 'create', released by its cleanup.
	const registered = new Set<ProjectContainer>()
	resolver.on('create', ({ container }) => {
		registered.add(container)
		return () => registered.delete(container)
	})
	const destroyed: ProjectContainer[] = []
	resolver.on('destroy', ({ container }) => {
		destroyed.push(container)
	})

	return {
		project,
		resolver,
		registered,
		destroyed,
		setInitialize: (fn: () => Promise<void>) => {
			initialize = fn
		},
		setProjectState: (fn: () => Promise<'valid' | 'not_found' | 'updated'>) => {
			getProjectState = fn
		},
	}
}

describe('project container resolver disposal', () => {
	test('dispose destroys cached containers', async () => {
		const { resolver, registered, destroyed } = createHarness()
		const container = await resolver.getProjectContainer('blog')
		expect(registered.size).toBe(1)

		await resolver.dispose()

		expect(registered.size).toBe(0)
		expect(destroyed).toHaveLength(1)
		expect(container).toBe(destroyed[0])
	})

	test('a request still holding a disposed resolver gets an untracked container', async () => {
		const { resolver, registered } = createHarness()
		const before = await resolver.getProjectContainer('blog')
		await resolver.dispose()

		const late = await resolver.getProjectContainer('blog')
		const lateAgain = await resolver.getProjectContainer('blog')

		expect(late).toBeDefined()
		expect(late).not.toBe(before)
		expect(lateAgain).not.toBe(late)
		expect(registered.size).toBe(0)
	})

	test('a container still initializing when the resolver is disposed is released once it is ready', async () => {
		const { resolver, registered, destroyed, setInitialize } = createHarness()
		let finishInitialization = () => {}
		const initializationStarted = new Promise<void>(started => {
			setInitialize(() =>
				new Promise<void>(resolve => {
					finishInitialization = resolve
					started()
				})
			)
		})

		const pending = resolver.getProjectContainer('blog')
		await initializationStarted
		const disposed = resolver.dispose()
		finishInitialization()

		const container = await pending
		await disposed

		expect(container).toBeDefined()
		expect(registered.size).toBe(0)
		expect(destroyed).toHaveLength(1)
		expect(container).toBe(destroyed[0])
	})

	test('createProjectContainer after dispose does not register the container', async () => {
		const { project, resolver, registered } = createHarness()
		await resolver.dispose()

		await resolver.createProjectContainer(project)

		expect(registered.size).toBe(0)
	})
})

const resolveBlog = async (resolver: ProjectContainerResolver): Promise<ProjectContainer> => {
	const container = await resolver.getProjectContainer('blog')
	if (!container) {
		throw new Error('Project blog not resolved')
	}
	return container
}

describe('project container resolver idle eviction', () => {
	const start = new Date('2026-01-01T00:00:00Z')
	const at = (seconds: number) => setSystemTime(new Date(start.getTime() + seconds * 1000))

	afterEach(() => {
		setSystemTime()
	})

	test('destroys a container unused for the idle timeout; the next request gets a new one', async () => {
		const { resolver, registered, destroyed } = createHarness({ idleTimeoutSeconds: 3600 })
		at(0)
		const container = await resolveBlog(resolver)

		at(3599)
		await resolver.evictIdle()
		expect(destroyed).toHaveLength(0)

		at(3601)
		await resolver.evictIdle()
		expect(destroyed).toEqual([container])
		expect(registered.size).toBe(0)

		const next = await resolveBlog(resolver)
		expect(next).not.toBe(container)
		expect(registered.size).toBe(1)
		await resolver.dispose()
	})

	test('each resolution restarts the idle timeout', async () => {
		const { resolver, destroyed } = createHarness({ idleTimeoutSeconds: 3600 })
		at(0)
		await resolver.getProjectContainer('blog')
		at(3000)
		await resolver.getProjectContainer('blog')

		at(4000)
		await resolver.evictIdle()
		expect(destroyed).toHaveLength(0)

		at(6601)
		await resolver.evictIdle()
		expect(destroyed).toHaveLength(1)
		await resolver.dispose()
	})

	test('a retained container is not evicted until released and idle again', async () => {
		const { resolver, destroyed } = createHarness({ idleTimeoutSeconds: 3600 })
		at(0)
		const container = await resolveBlog(resolver)
		const release = resolver.retain(container)

		at(10_000)
		await resolver.evictIdle()
		expect(destroyed).toHaveLength(0)

		release()
		release()
		at(13_000)
		await resolver.evictIdle()
		expect(destroyed).toHaveLength(0)

		at(13_601)
		await resolver.evictIdle()
		expect(destroyed).toEqual([container])
		await resolver.dispose()
	})

	test('retaining a container that was already replaced does not protect its successor', async () => {
		const { resolver, destroyed } = createHarness({ idleTimeoutSeconds: 3600 })
		at(0)
		const first = await resolveBlog(resolver)
		await resolver.destroyContainer('blog')
		const second = await resolveBlog(resolver)
		resolver.retain(first)

		at(3601)
		await resolver.evictIdle()
		expect(destroyed).toEqual([first, second])
		await resolver.dispose()
	})

	test('without an idle timeout nothing is evicted', async () => {
		const { resolver, destroyed } = createHarness()
		at(0)
		await resolver.getProjectContainer('blog')

		at(1_000_000)
		await resolver.evictIdle()
		expect(destroyed).toHaveLength(0)
		await resolver.dispose()
	})

	test('a container evicted while its state is being checked is not handed out; the new one can be retained', async () => {
		const { resolver, destroyed, setProjectState } = createHarness({ idleTimeoutSeconds: 3600 })
		at(0)
		const evicted = await resolveBlog(resolver)

		at(3601)
		let finishStateCheck = (_: 'valid') => {}
		const stateCheckStarted = new Promise<void>(started => {
			setProjectState(() =>
				new Promise(resolve => {
					finishStateCheck = resolve
					started()
				})
			)
		})
		const pending = resolveBlog(resolver)
		await stateCheckStarted
		await resolver.evictIdle()
		expect(destroyed).toEqual([evicted])
		setProjectState(async () => 'valid')
		finishStateCheck('valid')

		const resolved = await pending
		expect(resolved).not.toBe(evicted)
		resolver.retain(resolved)
		at(100_000)
		await resolver.evictIdle()
		expect(destroyed).toEqual([evicted])
		await resolver.dispose()
	})

	test('a stale outdated state check does not destroy the container that replaced the checked one', async () => {
		const { resolver, destroyed, setProjectState } = createHarness()
		const outdated = await resolveBlog(resolver)

		let finishStateCheck = (_: 'updated') => {}
		const stateCheckStarted = new Promise<void>(started => {
			setProjectState(() =>
				new Promise(resolve => {
					finishStateCheck = resolve
					started()
				})
			)
		})
		const pending = resolveBlog(resolver)
		await stateCheckStarted
		// another request found the container outdated first and replaced it
		await resolver.destroyContainer('blog')
		const successor = await resolveBlog(resolver)
		finishStateCheck('updated')

		expect(await pending).toBe(successor)
		expect(destroyed).toEqual([outdated])
		await resolver.dispose()
	})

	test('concurrent destroys of one container fire destroy once', async () => {
		const { resolver, destroyed, registered } = createHarness()
		const container = await resolveBlog(resolver)

		await Promise.all([resolver.destroyContainer('blog'), resolver.destroyContainer('blog')])

		expect(destroyed).toEqual([container])
		expect(registered.size).toBe(0)
		await resolver.dispose()
	})
})
