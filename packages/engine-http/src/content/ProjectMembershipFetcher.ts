import { DatabaseContext, ProjectMemberManager } from '@contember/engine-tenant-api'
import { Acl } from '@contember/schema'

export class ProjectMembershipFetcher {
	constructor(
		private readonly projectMemberManager: ProjectMemberManager,
		// Named, not positional: both are DatabaseContext, so a swap would type-check
		private readonly tenantDb: { readonly primary: DatabaseContext; readonly read: DatabaseContext },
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
			forcePrimary ? this.tenantDb.primary : this.tenantDb.read,
			{ slug: projectSlug },
			identity,
		)
	}
}
