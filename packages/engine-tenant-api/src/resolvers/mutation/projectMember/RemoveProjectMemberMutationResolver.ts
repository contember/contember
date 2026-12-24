import { MutationRemoveProjectMemberArgs, MutationResolvers, RemoveProjectMemberErrorCode, RemoveProjectMemberResponse } from '../../../schema'
import { TenantResolverContext } from '../../TenantResolverContext'
import { PermissionActions, ProjectManager, ProjectMemberManager } from '../../../model'
import { createErrorResponse, createProjectNotFoundResponse } from '../../errorUtils'

export class RemoveProjectMemberMutationResolver implements MutationResolvers {
	constructor(
		private readonly projectMemberManager: ProjectMemberManager,
		private readonly projectManager: ProjectManager,
	) {}

	async removeProjectMember(
		parent: any,
		{ projectSlug, identityId }: MutationRemoveProjectMemberArgs,
		context: TenantResolverContext,
	): Promise<RemoveProjectMemberResponse> {
		const project = await this.projectManager.getProjectBySlug(context.db, projectSlug)
		const projectScope = await context.permissionContext.createProjectScope(project)
		await context.requireAccess({
			scope: projectScope,
			action: PermissionActions.PROJECT_REMOVE_MEMBER([]),
			message: 'You are not allowed to remove a project member',
		})
		if (!project) {
			return createProjectNotFoundResponse('PROJECT_NOT_FOUND', projectSlug)
		}
		// Authorized per stored membership: a manager limited to some roles removes only those and leaves the rest.
		const memberships = await this.projectMemberManager.getStoredProjectsMemberships(context.db, { id: project.id }, { id: identityId }, undefined)
		const removableRoles: string[] = []
		for (const membership of memberships) {
			if (await context.isAllowed({ scope: projectScope, action: PermissionActions.PROJECT_REMOVE_MEMBER([membership]) })) {
				removableRoles.push(membership.role)
			}
		}
		if (memberships.length > 0 && removableRoles.length === 0) {
			await context.requireAccess({
				scope: projectScope,
				action: PermissionActions.PROJECT_REMOVE_MEMBER(memberships),
				message: 'You are not allowed to remove a project member',
			})
		}
		// Always scoped to the checked roles, so a membership added concurrently is not removed unchecked.
		const result = await this.projectMemberManager.removeProjectMember(context.db, project.id, identityId, removableRoles)

		if (!result.ok) {
			return createErrorResponse(result.error, result.errorMessage)
		}

		return {
			ok: true,
			errors: [],
		}
	}
}
