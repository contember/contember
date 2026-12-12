import { DatabaseContext, ProjectMemberManager } from '@contember/engine-tenant-api'
import { Acl } from '@contember/schema'

export class ProjectMembershipFetcher {
	constructor(
		private readonly projectMemberManager: ProjectMemberManager,
		private readonly databaseContext: DatabaseContext,
		private readonly readDatabaseContext: DatabaseContext,
	) {
	}

	/**
	 * Reads from the tenant read replica unless `forcePrimary` is set: a request that forces primary reads has just
	 * written, possibly a membership change the replica does not have yet.
	 */
	public async fetchMemberships(
		projectSlug: string,
		identity: { id: string; roles?: readonly string[] },
		{ forcePrimary = false }: { forcePrimary?: boolean } = {},
	): Promise<readonly Acl.Membership[]> {
		return await this.projectMemberManager.getEffectiveProjectMemberships(
			forcePrimary ? this.databaseContext : this.readDatabaseContext,
			{ slug: projectSlug },
			identity,
		)
	}
}
