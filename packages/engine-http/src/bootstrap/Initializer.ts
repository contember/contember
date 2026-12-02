import { Logger } from '@contember/logger'
import { ProjectContainerResolver } from '../project/ProjectContainerResolver.js'
import { TenantContainer } from '@contember/engine-tenant-api'

export interface InitializerProjectGroup {
	logger: Logger
	projectContainerResolver: Pick<ProjectContainerResolver, 'getProjectContainer'>
	tenantContainer: {
		databaseContext: TenantContainer['databaseContext']
		migrationsRunner: Pick<TenantContainer['migrationsRunner'], 'run'>
		projectManager: Pick<TenantContainer['projectManager'], 'getProjects'>
	}
}

export class Initializer {
	constructor(
		private readonly projectGroupContainer: InitializerProjectGroup,
		private readonly options: { lazyInitFailedProjects: boolean },
	) {}

	/**
	 * Runs tenant migrations and initializes every project. A project that fails to initialize stops the boot, unless
	 * `lazyInitFailedProjects` is on: then it is logged and skipped, and the project container resolver retries it on the
	 * project's next request.
	 */
	public async initialize(): Promise<string[]> {
		const tenantMigrationsLogger = this.projectGroupContainer.logger.child()
		const tenantContainer = this.projectGroupContainer.tenantContainer
		await tenantContainer.migrationsRunner.run(tenantMigrationsLogger)

		const projects: string[] = []

		const tenantProjects = await tenantContainer.projectManager.getProjects(tenantContainer.databaseContext)
		for (const { slug: projectSlug } of tenantProjects) {
			let projectContainer
			try {
				projectContainer = await this.projectGroupContainer.projectContainerResolver.getProjectContainer(projectSlug, { alias: false })
			} catch (e) {
				if (!this.options.lazyInitFailedProjects) {
					throw e
				}
				this.projectGroupContainer.logger.error(e, {
					message: `Project ${projectSlug} failed to initialize, retrying on its next request`,
					project: projectSlug,
				})
				continue
			}
			if (!projectContainer) {
				throw new Error()
			}
			const project = projectContainer.project
			projects.push(project.slug)
		}
		return projects
	}
}
