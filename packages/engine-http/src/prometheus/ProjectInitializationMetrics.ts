import prom from '@prometheus-io/client'

export interface ProjectInitializationRecorder {
	succeeded(project: string): void
	failed(project: string): void
}

/**
 * `contember_project_initialization_failed` is 1 while the last initialization attempt of a project failed and 0 once one
 * succeeded, so a monitor can alert on a project that is down while the rest of the engine serves.
 */
export class ProjectInitializationMetrics {
	public readonly gauge = new prom.Gauge({
		name: 'contember_project_initialization_failed',
		help: '1 when the last initialization attempt of the project failed, 0 when it succeeded',
		labelNames: ['contember_project', 'contember_project_group'],
		registers: [],
		// cluster workers each initialize on their own; a project failing in any of them counts
		aggregator: 'max',
	})

	public forProjectGroup(projectGroup: string | undefined): ProjectInitializationRecorder {
		const labels = (project: string) => ({ contember_project: project, contember_project_group: projectGroup ?? 'unknown' })
		return {
			succeeded: project => this.gauge.set(labels(project), 0),
			failed: project => this.gauge.set(labels(project), 1),
		}
	}
}
