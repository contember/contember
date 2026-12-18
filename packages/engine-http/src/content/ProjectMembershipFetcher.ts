import { DatabaseContext, ProjectMemberManager, WorkloadAssumeRule, WorkloadIdentityManager } from '@contember/engine-tenant-api'
import { Acl } from '@contember/schema'

export class ProjectMembershipFetcher {
	constructor(
		private readonly projectMemberManager: ProjectMemberManager,
		private readonly workloadIdentityManager: Pick<WorkloadIdentityManager, 'getAssumeRules'>,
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

	public async fetchWorkloadAssumeRules(
		projectSlug: string,
		trustId: string,
		{ forcePrimary = false }: { forcePrimary?: boolean } = {},
	): Promise<readonly WorkloadAssumeRule[]> {
		return await this.workloadIdentityManager.getAssumeRules(forcePrimary ? this.tenantDb.primary : this.tenantDb.read, trustId, projectSlug)
	}
}
