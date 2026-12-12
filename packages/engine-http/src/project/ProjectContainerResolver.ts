import { ProjectContainer, ProjectContainerFactory } from './ProjectContainer.js'
import { DatabaseContext, ProjectManager, ProjectWithSecrets } from '@contember/engine-tenant-api'
import { ContainerWithMeta, ProjectContainerStore } from './ProjectContainerStore.js'
import { ProjectConfigResolver } from '../config/projectConfigResolver.js'
import { TenantConfig } from '../config/config.js'
import { Logger } from '@contember/logger'
import { EventEmitter, EventManager } from '@contember/engine-common'
import { ProjectInitializationRecorder } from '../prometheus/ProjectInitializationMetrics.js'

export type ProjectContainerResolverEvents = {
	create: (args: { container: ProjectContainer }) => (() => void) | void
	destroy: (args: { container: ProjectContainer }) => void
}

export type ProjectContainerIdleEviction = {
	idleTimeoutSeconds: number
	logger: Logger
}

const maxIdleSweepIntervalMs = 5 * 60 * 1000

type ContainerUsage = {
	container: ProjectContainer
	lastUsedAt: number
	retainCount: number
}

export class ProjectContainerResolver implements EventEmitter<ProjectContainerResolverEvents> {
	private projectContainers = new ProjectContainerStore()
	private eventManager = new EventManager<ProjectContainerResolverEvents>()
	private disposed = false
	private usage = new Map<string, ContainerUsage>()
	private idleSweep: ReturnType<typeof setInterval> | undefined

	public readonly on = this.eventManager.on.bind(this.eventManager)

	constructor(
		private readonly projectContainerFactory: ProjectContainerFactory,
		private readonly projectConfigResolver: ProjectConfigResolver,
		private readonly projectManager: Pick<ProjectManager, 'getProjectState' | 'getProjectWithSecretsBySlug'>,
		private readonly tenantDatabase: { primary: DatabaseContext; read: DatabaseContext },
		private readonly tenantConfig: TenantConfig,
		private readonly initializationRecorder: ProjectInitializationRecorder,
		private readonly idleEviction?: ProjectContainerIdleEviction,
	) {
		if (idleEviction) {
			this.idleSweep = setInterval(() => {
				this.evictIdle().catch(e => idleEviction.logger.error(e, { message: 'Evicting idle project containers failed' }))
			}, Math.min(idleEviction.idleTimeoutSeconds * 1000 / 2, maxIdleSweepIntervalMs))
			this.idleSweep.unref()
		}
	}

	/**
	 * Reads the project from the tenant read replica unless `forcePrimary` is set: a request that forces primary reads may
	 * follow the creation or update of the project, which the replica has not received yet.
	 */
	public async getProjectContainer(
		slug: string,
		{ alias = false, forcePrimary = false }: { alias?: boolean; forcePrimary?: boolean } = {},
	): Promise<ProjectContainer | undefined> {
		const tenantDatabase = forcePrimary ? this.tenantDatabase.primary : this.tenantDatabase.read
		const realSlug = this.projectContainers.resolveAlias(slug)
		if (realSlug) {
			slug = realSlug
		}
		const existing = this.disposed ? undefined : this.projectContainers.getContainer(slug)
		if (existing) {
			const existingAwaited = await existing
			let state = await this.projectManager.getProjectState(tenantDatabase, slug, existingAwaited.timestamp)
			// A forced-primary request may have built the container from a project the replica has not received yet.
			if (state === 'not_found' && tenantDatabase.client.connection !== this.tenantDatabase.primary.client.connection) {
				state = await this.projectManager.getProjectState(this.tenantDatabase.primary, slug, existingAwaited.timestamp)
			}
			// the container may have been evicted or replaced while the state was fetched; then resolve the current one below
			const stillCurrent = this.projectContainers.getContainer(slug) === existing
			if (state === 'valid' && stillCurrent) {
				this.markUsed(existingAwaited.container)
				return existingAwaited.container
			}
			// a replaced container was already removed, and its successor was checked against newer data
			if (state !== 'valid' && stillCurrent) {
				await this.destroyContainer(slug)
			}
			if (state === 'not_found') {
				return undefined
			}
		}
		const project = await this.projectManager.getProjectWithSecretsBySlug(tenantDatabase, slug, alias)
		if (!project) {
			return undefined
		}
		const container = await this.createProjectContainer(project)
		if (slug !== project.slug && !this.disposed) {
			this.projectContainers.setAlias(project.slug, slug)
		}
		return container
	}

	public async createProjectContainer(project: ProjectWithSecrets, logger?: Logger): Promise<ProjectContainer> {
		if (this.disposed) {
			// A request that still holds the disposed group gets a container nobody tracks; its pool closes on idle timeout.
			return await this.initializeContainer(project, logger)
		}
		const container = (await this.projectContainers.fetchContainer(project.slug, async () => {
			const projectContainer = await this.initializeContainer(project, logger)

			const cleanups = this.eventManager.fire('create', { container: projectContainer }).map(it => it ?? (() => null))
			this.usage.set(project.slug, { container: projectContainer, lastUsedAt: Date.now(), retainCount: 0 })
			return {
				container: projectContainer,
				cleanups,
				timestamp: project.updatedAt,
			}
		})).container
		this.markUsed(container)
		return container
	}

	/**
	 * Keeps the container from idle eviction until the returned release is called, for holders that use it without
	 * resolving it again (e.g. a long-running worker).
	 */
	public retain(container: ProjectContainer): () => void {
		const usage = this.usage.get(container.project.slug)
		if (usage?.container !== container) {
			return () => {}
		}
		usage.retainCount++
		let released = false
		return () => {
			if (released) {
				return
			}
			released = true
			usage.retainCount--
			usage.lastUsedAt = Date.now()
		}
	}

	/**
	 * Destroys containers that were neither resolved nor retained for the idle timeout. A request that already holds
	 * a destroyed container finishes with it; the next one gets a new container.
	 */
	public async evictIdle(): Promise<void> {
		if (!this.idleEviction) {
			return
		}
		const idleSince = Date.now() - this.idleEviction.idleTimeoutSeconds * 1000
		const isIdle = (usage: ContainerUsage) => usage.retainCount === 0 && usage.lastUsedAt < idleSince
		let evicted = 0
		for (const [slug, usage] of [...this.usage]) {
			const existing = this.projectContainers.getContainer(slug)
			if (!existing || !isIdle(usage)) {
				continue
			}
			const existingAwaited = await existing
			// checked again after the await: the container may have been picked up, replaced or destroyed meanwhile
			if (existingAwaited.container !== usage.container || !isIdle(usage) || this.projectContainers.getContainer(slug) !== existing) {
				continue
			}
			this.removeContainer(slug, existingAwaited)
			evicted++
		}
		if (evicted > 0) {
			this.idleEviction.logger.debug('Idle project containers evicted', { count: evicted })
		}
	}

	/**
	 * Destroys all cached containers. Containers requested afterwards are neither cached nor announced to 'create' listeners.
	 */
	public async dispose(): Promise<void> {
		this.disposed = true
		clearInterval(this.idleSweep)
		await Promise.allSettled(this.projectContainers.getSlugs().map(slug => this.destroyContainer(slug)))
	}

	private async initializeContainer(project: ProjectWithSecrets, logger?: Logger): Promise<ProjectContainer> {
		try {
			const projectConfig = this.projectConfigResolver(project.slug, project.config, project.secrets, this.tenantConfig)
			const projectContainer = this.projectContainerFactory.createContainer({
				project: projectConfig,
			})
			await projectContainer.projectInitializer.initialize(logger ?? projectContainer.logger)
			this.initializationRecorder.succeeded(project.slug)
			return projectContainer
		} catch (e) {
			this.initializationRecorder.failed(project.slug)
			throw e
		}
	}

	public async destroyContainer(slug: string): Promise<void> {
		const existing = this.projectContainers.getContainer(slug)
		if (existing) {
			const existingAwaited = await existing
			if (this.projectContainers.getContainer(slug) === existing) {
				this.removeContainer(slug, existingAwaited)
			}
		}
		process.nextTick(() => {
			if (global.gc) {
				global.gc()
			}
		})
	}

	private removeContainer(slug: string, existing: ContainerWithMeta): void {
		existing.cleanups.forEach(it => it())
		this.eventManager.fire('destroy', { container: existing.container })
		existing.container.project.alias?.forEach(it => this.projectContainers.removeAlias(it))
		this.projectContainers.removeContainer(slug)
		if (this.usage.get(slug)?.container === existing.container) {
			this.usage.delete(slug)
		}
	}

	private markUsed(container: ProjectContainer): void {
		const usage = this.usage.get(container.project.slug)
		if (usage?.container === container) {
			usage.lastUsedAt = Date.now()
		}
	}
}
