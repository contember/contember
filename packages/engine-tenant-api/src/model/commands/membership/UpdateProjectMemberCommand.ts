import { Command } from '../Command.js'
import { UpdateProjectMemberErrorCode } from '../../../schema/index.js'
import { CreateOrUpdateProjectMembershipCommand } from './CreateOrUpdateProjectMembershipCommand.js'
import { SelectBuilder } from '@contember/database'
import { MembershipUpdateInput } from './types.js'
import { RemoveProjectMembershipCommand } from './RemoveProjectMembershipCommand.js'
import { ProjectMembershipByIdentityQuery } from '../../queries/membership/ProjectMembershipByIdentityQuery.js'
import { Response, ResponseError, ResponseOk } from '../../utils/Response.js'

export class UpdateProjectMemberCommand implements Command<UpdateProjectMemberResponse> {
	constructor(
		private readonly projectId: string,
		private readonly identityId: string,
		private readonly memberships: readonly MembershipUpdateInput[],
	) {}

	async execute({ db, bus, providers }: Command.Args): Promise<UpdateProjectMemberResponse> {
		const result = await SelectBuilder.create()
			.select('id')
			.from('project_membership')
			.where({
				project_id: this.projectId,
				identity_id: this.identityId,
			})
			.getResult(db)
		if (result.length === 0) {
			return new ResponseError('NOT_MEMBER', 'Not a project member')
		}

		try {
			for (const membershipUpdate of this.memberships) {
				if (membershipUpdate.operation === 'remove') {
					await this.removeMembership({ db, bus, providers }, membershipUpdate)
				} else {
					await bus.execute(
						new CreateOrUpdateProjectMembershipCommand(this.projectId, this.identityId, membershipUpdate),
					)
				}
			}

			return new ResponseOk(null)
		} catch (e) {
			if (!(e instanceof Error)) {
				throw e
			}
			switch ((e as any).constraint) {
				case 'project_membership_project':
					return new ResponseError('PROJECT_NOT_FOUND', 'Project not found')
				default:
					throw e
			}
		}
	}

	/** Deletes the membership, unless it holds values the caller did not see: then only the seen values of those variables go. */
	private async removeMembership({ db, bus }: Command.Args, { role, variables }: MembershipUpdateInput): Promise<void> {
		const memberships = await db.createQueryHandler().fetch(
			new ProjectMembershipByIdentityQuery({ id: this.projectId }, [this.identityId]),
		)
		const storedVariables = memberships.find(it => it.role === role)?.variables ?? []
		const partlyHidden = storedVariables.filter(({ name, values }) => {
			const seen = variables.find(it => it.name === name)?.remove ?? []
			return values.some(it => !seen.includes(it))
		})
		if (partlyHidden.length === 0) {
			await bus.execute(new RemoveProjectMembershipCommand(this.projectId, this.identityId, role))
			return
		}
		await bus.execute(
			new CreateOrUpdateProjectMembershipCommand(this.projectId, this.identityId, {
				role,
				variables: variables.filter(({ name }) => partlyHidden.some(it => it.name === name)),
			}),
		)
	}
}
export type UpdateProjectMemberResponse = Response<null, UpdateProjectMemberErrorCode>
