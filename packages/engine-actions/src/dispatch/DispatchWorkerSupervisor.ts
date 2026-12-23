import { ProjectContainer, ProjectContainerResolver, ProjectGroupContainer } from '@contember/engine-http'
import { DatabaseContext, ProjectManager } from '@contember/engine-tenant-api'
import { AcquiringListener } from '@contember/database'
import { Runnable, RunnableArgs, Running, Supervisor } from '@contember/engine-common'
import { ProjectDispatcherFactory } from './ProjectDispatcher.js'
import { Logger } from '@contember/logger'
import { ImplementationException } from '../ImplementationException.js'

export interface DispatchWorkerSupervisorOptions {
	/** Skip a project that fails to initialize instead of ending the worker; its worker starts on the next reload. */
	lazyInitFailedProjects: boolean
}

export class DispatchWorkerSupervisorFactory {
	constructor(
		private projectDispatcherFactory: ProjectDispatcherFactory,
		private options: DispatchWorkerSupervisorOptions,
	) {
	}

	public create(projectGroup: ProjectGroupContainer): DispatchWorkerSupervisor {
		return new DispatchWorkerSupervisor(this.projectDispatcherFactory, projectGroup, this.options)
	}
}

export interface DispatchWorkerProjectGroup {
	slug: string | undefined
	projectContainerResolver: Pick<ProjectContainerResolver, 'getProjectContainer' | 'on' | 'retain'>
	tenantContainer: {
		databaseContext: DatabaseContext
		projectManager: Pick<ProjectManager, 'getProjects'>
	}
}

export class DispatchWorkerSupervisor implements Runnable {
	constructor(
		private projectDispatcherFactory: ProjectDispatcherFactory,
		private projectGroup: DispatchWorkerProjectGroup,
		private options: DispatchWorkerSupervisorOptions,
	) {
	}

	public async run({ logger, onError }: RunnableArgs) {
		const projectGroup = this.projectGroup
		const tenantContainer = projectGroup.tenantContainer
		const projectContainerResolver = projectGroup.projectContainerResolver

		// a running worker retains its container, so idle eviction does not destroy it under the worker
		const running = new Map<string, { worker: Promise<Running>; container: ProjectContainer; release: () => void }>()
		// every slug a worker was started for, including ones a container destroy already ended, so a reload can drop their metrics
		const startedSlugs = new Set<string>()

		const cleanupListener = projectContainerResolver.on('destroy', async ({ container }) => {
			const runningForProject = running.get(container.project.slug)
			if (runningForProject?.container !== container) {
				return
			}
			running.delete(container.project.slug)
			runningForProject.release()
			await (await runningForProject.worker).end()
		})

		const refreshProjectWorker = async (container: ProjectContainer, isReloading: boolean) => {
			const db = container.systemDatabaseContext
			const current = running.get(container.project.slug)
			if (current && current.container === container) {
				return
			}
			const supervisedDispatcher = this.projectDispatcherFactory.create({
				db,
				contentSchemaResolver: container.contentSchemaResolver,
				projectGroup: projectGroup.slug,
				projectSlug: container.project.slug,
				supervisorOptions: { startupMax: isReloading ? Number.MAX_VALUE : 10 },
			})
			const worker = supervisedDispatcher.run({
				logger,
				onError: () => {
					throw new ImplementationException('supervised project dispatcher crashed')
				},
			})
			const release = projectContainerResolver.retain(container)
			running.set(container.project.slug, { worker, container, release })
			startedSlugs.add(container.project.slug)
			try {
				if (current) {
					current.release()
					await (await current.worker).end()
				}
				await worker
				logger.debug('Project dispatch worker started', { project: container.project.slug })
			} catch (e) {
				logger.error(e, { message: 'Project dispatch worker start failed', project: container.project.slug })
				if (running.get(container.project.slug)?.worker === worker) {
					running.delete(container.project.slug)
				}
				release()
				throw e
			}
		}
		const projectTracker = new Supervisor(
			new AcquiringListener(
				tenantContainer.databaseContext.client,
				'project_updated',
				async () => {
					logger.debug('Project config change detected, reloading dispatch workers')
					await endProjectWorkers()
					try {
						const existingSlugs = await startWorkers(true)
						for (const slug of startedSlugs) {
							if (!existingSlugs.has(slug)) {
								startedSlugs.delete(slug)
								this.projectDispatcherFactory.removeProjectMetrics(projectGroup.slug, slug)
							}
						}
					} catch (e) {
						logger.error(e, { message: 'Dispatch workers reload failed, terminating' })
						await endAll()
						onError(e)
					}
				},
			),
		)

		const runningProjectTracker = await projectTracker.run({
			logger,
			onError: () => {
				throw new ImplementationException('supervised project tracker crashed')
			},
		})
		const fetchProjects = async () => await tenantContainer.projectManager.getProjects(tenantContainer.databaseContext)

		const startWorkers = async (isReloading: boolean): Promise<Set<string>> => {
			try {
				const projects = await fetchProjects()
				for (const project of projects) {
					let container
					try {
						container = await projectContainerResolver.getProjectContainer(project.slug)
					} catch (e) {
						if (!this.options.lazyInitFailedProjects) {
							throw e
						}
						logger.error(e, {
							message: 'Project failed to initialize, its dispatch worker starts on the next project update or restart',
							project: project.slug,
						})
						continue
					}
					if (container) {
						await refreshProjectWorker(container, isReloading)
					}
				}
				return new Set(projects.map(it => it.slug))
			} catch (e) {
				await endAll()
				throw e
			}
		}
		const endProjectWorkers = async () => {
			const workers = [...running.values()]
			running.clear()
			workers.forEach(({ release }) => release())
			await Promise.allSettled(workers.map(async ({ worker }) => await (await worker).end()))
		}
		const endAll = async () => {
			logger.debug('Terminating project dispatch workers...')
			cleanupListener()
			try {
				await runningProjectTracker.end()
			} catch {
			}
			await endProjectWorkers()
			logger.debug('Project dispatch workers terminated')
		}

		await startWorkers(false)

		return {
			end: endAll,
		}
	}
}
