import { Registry } from '@prometheus-io/client'
import { ProjectGroupContainer } from '../projectGroup/ProjectGroupContainer.js'
import { createDbMetricsRegistrar } from './dbMetrics.js'

export class ProjectGroupContainerMetricsHook {
	private readonly registrar: ReturnType<typeof createDbMetricsRegistrar>

	constructor(promRegistry: Registry) {
		this.registrar = createDbMetricsRegistrar(promRegistry)
	}

	public registerContainer(groupContainer: ProjectGroupContainer, slug: string | undefined = groupContainer.slug): () => void {
		const projectGroup = slug ?? 'unknown'
		const unlisten = groupContainer.projectContainerResolver.on('create', ({ container: projectContainer }) => {
			const primaryConnection = projectContainer.connection
			const readConnection = projectContainer.readConnection
			const hasDifferentReadConnection = primaryConnection !== readConnection
			const unregister: (() => void)[] = []
			unregister.push(this.registrar({
				connection: primaryConnection,
				labels: {
					contember_module: 'content',
					contember_project: projectContainer.project.slug,
					contember_project_group: projectGroup,
					database_instance: hasDifferentReadConnection ? 'primary' : 'single',
				},
			}))
			if (hasDifferentReadConnection) {
				unregister.push(this.registrar({
					connection: readConnection,
					labels: {
						contember_module: 'content',
						contember_project: projectContainer.project.slug,
						contember_project_group: projectGroup,
						database_instance: 'replica',
					},
				}))
			}
			return () => unregister.forEach(it => it())
		})

		const primaryConnection = groupContainer.tenantContainer.connection
		const readConnection = groupContainer.tenantContainer.readConnection
		const hasDifferentReadConnection = primaryConnection !== readConnection
		const unregister: (() => void)[] = [unlisten]
		unregister.push(this.registrar({
			connection: primaryConnection,
			labels: {
				contember_module: 'tenant',
				contember_project_group: projectGroup,
				contember_project: 'unknown',
				database_instance: hasDifferentReadConnection ? 'primary' : 'single',
			},
		}))
		if (hasDifferentReadConnection) {
			unregister.push(this.registrar({
				connection: readConnection,
				labels: {
					contember_module: 'tenant',
					contember_project_group: projectGroup,
					contember_project: 'unknown',
					database_instance: 'replica',
				},
			}))
		}

		return () => unregister.forEach(it => it())
	}
}
