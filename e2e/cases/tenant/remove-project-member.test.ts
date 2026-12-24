import { expect, test } from 'bun:test'
import { AclDefinition as acl, createSchema, SchemaDefinition as def } from '@contember/schema-definition'
import { createTester, executeGraphql, rand } from '../../src/tester.js'

namespace MemberModel {
	export const manager = acl.createRole('manager', { tenant: { manage: { editor: true } } })
	export const editor = acl.createRole('editor')
	export const viewer = acl.createRole('viewer')

	@acl.allow([manager, editor, viewer], { read: true })
	export class Tag {
		label = def.stringColumn()
	}
}

const setUp = async () => {
	const tester = await createTester(createSchema(MemberModel))
	const signUpWithRoles = async (...roles: string[]) => {
		const email = `${roles.join('-')}-${rand()}@doe.com`
		const identityId = await tester.tenant.signUp(email)
		const response = await executeGraphql(
			'/tenant',
			`mutation($slug: String!, $identityId: String!, $memberships: [MembershipInput!]!) {
				addProjectMember(projectSlug: $slug, identityId: $identityId, memberships: $memberships) { ok }
			}`,
			{ variables: { slug: tester.projectSlug, identityId, memberships: roles.map(role => ({ role, variables: [] })) } },
		)
		expect(response.body.data.addProjectMember).toEqual({ ok: true })
		return { email, identityId }
	}
	const manager = await signUpWithRoles('manager')
	const authorizationToken = await tester.tenant.signIn(manager.email)

	return {
		signUpWithRoles,
		remove: async (identityId: string) => {
			const response = await executeGraphql(
				'/tenant',
				`mutation($slug: String!, $identityId: String!) { removeProjectMember(projectSlug: $slug, identityId: $identityId) { ok error { code } } }`,
				{ authorizationToken, variables: { slug: tester.projectSlug, identityId } },
			)
			return response.body
		},
		rolesOf: async (identityId: string) => {
			const response = await executeGraphql(
				'/tenant',
				`query($slug: String!, $identityId: String!) { projectBySlug(slug: $slug) { members(input: { filter: { identityId: [$identityId] } }) { memberships { role } } } }`,
				{ variables: { slug: tester.projectSlug, identityId } },
			)
			const members: { memberships: { role: string }[] }[] = response.body.data.projectBySlug.members
			return members.flatMap(it => it.memberships.map(it => it.role)).sort()
		},
	}
}

test('a manager limited to one role removes only the memberships with that role', async () => {
	const { signUpWithRoles, remove, rolesOf } = await setUp()
	const { identityId } = await signUpWithRoles('editor', 'viewer')

	expect((await remove(identityId)).data).toEqual({ removeProjectMember: { ok: true, error: null } })
	expect(await rolesOf(identityId)).toEqual(['viewer'])
})

test('a manager limited to one role cannot remove a member with other roles only', async () => {
	const { signUpWithRoles, remove, rolesOf } = await setUp()
	const { identityId } = await signUpWithRoles('viewer')

	const response = await remove(identityId)
	expect(response.errors?.[0]?.message).toContain('You are not allowed to remove a project member')
	expect(await rolesOf(identityId)).toEqual(['viewer'])
})

test('a member with a manageable role only is removed, and an unknown identity is not a member', async () => {
	const { signUpWithRoles, remove, rolesOf } = await setUp()
	const { identityId } = await signUpWithRoles('editor')

	expect((await remove(identityId)).data).toEqual({ removeProjectMember: { ok: true, error: null } })
	expect(await rolesOf(identityId)).toEqual([])
	expect((await remove(identityId)).data).toEqual({ removeProjectMember: { ok: false, error: { code: 'NOT_MEMBER' } } })
})
