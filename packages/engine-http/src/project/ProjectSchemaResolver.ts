import { ProjectSchemaResolver as ProjectSchemaResolverInterface } from '@contember/engine-tenant-api'
import { Schema } from '@contember/schema'
import { ProjectContainerResolver } from './ProjectContainerResolver.js'

export class ProjectSchemaResolver implements ProjectSchemaResolverInterface {
	constructor(
		private readonly projectContainerResolver: ProjectContainerResolver,
	) {}

	async getSchema(slug: string): Promise<Schema | undefined> {
		const container = await this.projectContainerResolver.getProjectContainer(slug)
		if (container) {
			return (await container.contentSchemaResolver.getSchema({ db: container.systemReadDatabaseContext, normalize: true }))?.schema
		}
		// The tenant API writes and reads the primary, so a project it created a moment ago may not be on the replicas yet.
		const created = await this.projectContainerResolver.getProjectContainer(slug, { forcePrimary: true })
		if (!created) {
			return undefined
		}
		return (await created.contentSchemaResolver.getSchema({ db: created.systemDatabaseContext, normalize: true }))?.schema
	}
}

export class ProjectSchemaResolverProxy implements ProjectSchemaResolverInterface {
	private resolver: ProjectSchemaResolver | undefined

	setResolver(resolver: ProjectSchemaResolver): void {
		this.resolver = resolver
	}

	async getSchema(projectSlug: string): Promise<Schema | undefined> {
		if (!this.resolver) {
			throw new Error('Resolved is not set')
		}
		return this.resolver.getSchema(projectSlug)
	}
}
