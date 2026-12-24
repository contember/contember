import { expect, test } from 'bun:test'
import { Acl } from '@contember/schema'
import { c, createSchema } from '@contember/schema-definition'
import { consumeMails, createTester, executeGraphql, rand } from '../../src/tester.js'

namespace Model {
	export class Company {
		name = c.stringColumn()
	}
}

const company: Acl.Variable = { type: Acl.VariableType.entity, entityName: 'Company' }
const region: Acl.Variable = { type: Acl.VariableType.entity, entityName: 'Company' }

const schema = createSchema(Model, schema => ({
	...schema,
	acl: {
		roles: {
			companyAdmin: {
				stages: '*',
				entities: {},
				tenant: {
					manage: {
						editor: { variables: { company: 'company' } },
						regionalEditor: { variables: { company: 'company', region: true } },
						levelEditor: { variables: { company: 'company', level: 'company', region: true } },
					},
				},
				variables: { company },
			},
			// Manages the same role as companyAdmin, so one caller can hold two scopes.
			otherCompanyAdmin: {
				stages: '*',
				entities: {},
				tenant: { manage: { regionalEditor: { variables: { company: 'company', region: true } } } },
				variables: { company },
			},
			companyAdminSeeingAll: {
				stages: '*',
				entities: {},
				tenant: {
					view: { editor: true, regionalEditor: true },
					manage: {
						editor: { variables: { company: 'company' } },
						regionalEditor: { variables: { company: 'company', region: true } },
					},
				},
				variables: { company },
			},
			editor: { stages: '*', entities: {}, variables: { company } },
			regionalEditor: { stages: '*', entities: {}, variables: { company, region } },
			levelEditor: { stages: '*', entities: {}, variables: { company, level: company, region } },
		},
	},
}))

const companyA = '0c4c9a5e-6f0f-4f0b-8a51-6d1b5a3f0a01'
const companyB = '0c4c9a5e-6f0f-4f0b-8a51-6d1b5a3f0a02'
const companyC = '0c4c9a5e-6f0f-4f0b-8a51-6d1b5a3f0a03'
const north = '0c4c9a5e-6f0f-4f0b-8a51-6d1b5a3f0b01'
const south = '0c4c9a5e-6f0f-4f0b-8a51-6d1b5a3f0b02'

type Membership = { role: string; variables: { name: string; values: string[] }[] }

const createMembership = (role: string) => (values: Record<string, string[]>): Membership => ({
	role,
	variables: Object.entries(values).map(([name, values]) => ({ name, values })),
})
const editor = createMembership('editor')
const regionalEditor = createMembership('regionalEditor')
const levelEditor = createMembership('levelEditor')

const addMember = `mutation($slug: String!, $identityId: String!, $memberships: [MembershipInput!]!) {
	addProjectMember(projectSlug: $slug, identityId: $identityId, memberships: $memberships) { ok }
}`

const updateMember = `mutation($slug: String!, $identityId: String!, $memberships: [MembershipInput!]!) {
	updateProjectMember(projectSlug: $slug, identityId: $identityId, memberships: $memberships) { ok errors { code } }
}`

const listMembers = `query($slug: String!) {
	projectBySlug(slug: $slug) {
		members { identity { id } memberships { role variables { name values } } }
	}
}`

/** An admin limited to the given companies and a person with the given memberships, in one project. */
const setup = async ({ adminRole = 'companyAdmin', adminCompanies, otherAdminCompanies, memberships }: {
	otherAdminCompanies?: string[]
	adminRole?: 'companyAdmin' | 'companyAdminSeeingAll'
	adminCompanies: string[]
	memberships: Membership[]
}) => {
	const tester = await createTester(schema)
	const slug = tester.projectSlug

	const createMember = async (memberships: Membership[]) => {
		const email = `john-${rand()}@doe.com`
		const identityId = await tester.tenant.signUp(email)
		const response = await executeGraphql('/tenant', addMember, { variables: { slug, identityId, memberships } })
		expect(response.body.data).toEqual({ addProjectMember: { ok: true } })
		return { email, identityId }
	}
	const admin = await createMember([
		createMembership(adminRole)({ company: adminCompanies }),
		...(otherAdminCompanies ? [createMembership('otherCompanyAdmin')({ company: otherAdminCompanies })] : []),
	])
	const adminToken = await tester.tenant.signIn(admin.email)
	const { email, identityId } = await createMember(memberships)

	const update = async (memberships: Membership[], authorizationToken?: string) =>
		(await executeGraphql('/tenant', updateMember, { variables: { slug, identityId, memberships }, authorizationToken })).body

	const fetchMemberships = async (authorizationToken?: string): Promise<Membership[]> => {
		const response = await executeGraphql('/tenant', listMembers, { variables: { slug }, authorizationToken })
		const members: { identity: { id: string }; memberships: Membership[] }[] = response.body.data.projectBySlug.members
		return (members.find(it => it.identity.id === identityId)?.memberships ?? [])
			.map(({ role, variables }) => ({
				role,
				variables: variables
					.map(({ name, values }) => ({ name, values: [...values].sort() }))
					.sort((a, b) => a.name.localeCompare(b.name)),
			}))
			.sort((a, b) => a.role.localeCompare(b.role))
	}

	return {
		updateAsAdmin: (memberships: Membership[]) => update(memberships, adminToken),
		updateAsRoot: (memberships: Membership[]) => update(memberships),
		inviteAsRoot: async (memberships: Membership[]) => {
			await tester.tenant.invite({ email, projectSlug: slug, memberships })
			await consumeMails()
		},
		fetchStored: () => fetchMemberships(),
		fetchVisibleToAdmin: () => fetchMemberships(adminToken),
	}
}

const updated = { data: { updateProjectMember: { ok: true, errors: [] } } }

test('adding a role the person already holds in a scope hidden from the caller keeps that scope', async () => {
	const { updateAsAdmin, fetchStored, fetchVisibleToAdmin } = await setup({
		adminCompanies: [companyA],
		memberships: [editor({ company: [companyB] })],
	})
	expect(await fetchVisibleToAdmin()).toEqual([])

	expect(await updateAsAdmin([editor({ company: [companyA] })])).toEqual(updated)

	expect(await fetchStored()).toEqual([editor({ company: [companyA, companyB] })])
	expect(await fetchVisibleToAdmin()).toEqual([editor({ company: [companyA] })])
})

test('adding a hidden role without any value leaves it as it is', async () => {
	const { updateAsAdmin, fetchStored } = await setup({ adminCompanies: [companyA], memberships: [editor({ company: [companyB] })] })

	expect(await updateAsAdmin([editor({ company: [] })])).toEqual(updated)

	expect(await fetchStored()).toEqual([editor({ company: [companyB] })])
})

test('a value outside the scope of the caller is refused, whether the person has it or not', async () => {
	const { updateAsAdmin, fetchStored } = await setup({ adminCompanies: [companyA], memberships: [editor({ company: [companyB] })] })

	const alreadyStored = await updateAsAdmin([editor({ company: [companyA, companyB] })])
	const notStored = await updateAsAdmin([editor({ company: [companyA, companyC] })])

	expect(alreadyStored.errors).toHaveLength(1)
	expect(alreadyStored).toEqual(notStored)
	expect(await fetchStored()).toEqual([editor({ company: [companyB] })])
})

test('changing a visible role replaces the visible values and keeps the hidden ones', async () => {
	const { updateAsAdmin, fetchStored } = await setup({
		adminCompanies: [companyA, companyC],
		memberships: [editor({ company: [companyA, companyB] })],
	})

	expect(await updateAsAdmin([editor({ company: [companyC] })])).toEqual(updated)

	expect(await fetchStored()).toEqual([editor({ company: [companyB, companyC] })])
})

const seen = { company: [companyA], region: [north] }
for (
	const { name, input } of [
		{ name: 'leaving out the variable with a hidden value', input: { region: [north] } },
		{ name: 'leaving out a variable without a hidden value', input: { company: [companyA] } },
		{ name: 'emptying a variable without a hidden value', input: { company: [companyA], region: [] } },
	]
) {
	test(`${name} keeps the values hidden from the caller`, async () => {
		const { updateAsAdmin, fetchStored, fetchVisibleToAdmin } = await setup({
			adminCompanies: [companyA],
			memberships: [regionalEditor({ company: [companyA, companyB], region: [north] })],
		})
		expect(await fetchVisibleToAdmin()).toEqual([regionalEditor(seen)])

		expect(await updateAsAdmin([regionalEditor(input)])).toEqual(updated)

		expect(await fetchStored()).toEqual([regionalEditor({ company: [companyB], region: [north] })])
	})

	test(`${name} deletes a role the caller sees whole`, async () => {
		const { updateAsAdmin, fetchStored } = await setup({ adminCompanies: [companyA], memberships: [regionalEditor(seen)] })

		expect(await updateAsAdmin([regionalEditor(input)])).toEqual(updated)

		expect(await fetchStored()).toEqual([])
	})
}

test('emptying a variable a hidden role does not have leaves the role as it is', async () => {
	const { updateAsAdmin, updateAsRoot, fetchStored } = await setup({
		adminCompanies: [companyA],
		memberships: [editor({ company: [companyB] })],
	})
	const hidden = [editor({ company: [companyB] }), regionalEditor({ company: [companyB] })]
	expect(await updateAsRoot(hidden)).toEqual(updated)

	expect(await updateAsAdmin([regionalEditor({ company: [companyA], region: [] })])).toEqual(updated)

	expect(await fetchStored()).toEqual(hidden)
})

// A membership with an empty variable is listed to nobody, so the tests fill the region to see what else was stored.
const setupUnlisted = async (options: {
	adminRole?: 'companyAdmin' | 'companyAdminSeeingAll'
	adminCompanies: string[]
	otherAdminCompanies?: string[]
	company: string[]
}) => {
	const otherRole = editor({ company: [companyB] })
	const context = await setup({ ...options, memberships: [otherRole] })
	await context.inviteAsRoot([regionalEditor({ company: options.company, region: [] })])
	expect(await context.fetchStored()).toEqual([otherRole])
	return { ...context, otherRole }
}

test('a full caller replaces the values of a membership stored with an empty variable', async () => {
	const { updateAsRoot, fetchStored, otherRole } = await setupUnlisted({ adminCompanies: [companyA], company: [companyB] })
	const sent = [otherRole, regionalEditor({ company: [companyA], region: [north] })]

	expect(await updateAsRoot(sent)).toEqual(updated)

	expect(await fetchStored()).toEqual(sent)
})

test('a full caller replaces the values of a membership stored with an empty variable without sending that variable', async () => {
	const { updateAsRoot, updateAsAdmin, fetchStored, otherRole } = await setupUnlisted({ adminCompanies: [companyC], company: [companyB] })

	expect(await updateAsRoot([otherRole, regionalEditor({ company: [companyA] })])).toEqual(updated)
	expect(await fetchStored()).toEqual([otherRole])

	expect(await updateAsAdmin([regionalEditor({ company: [companyC], region: [north] })])).toEqual(updated)
	expect(await fetchStored()).toEqual([otherRole, regionalEditor({ company: [companyA, companyC], region: [north] })])
})

test('a full caller removes a membership stored with an empty variable by sending an empty variable', async () => {
	const { updateAsRoot, updateAsAdmin, fetchStored, otherRole } = await setupUnlisted({ adminCompanies: [companyA], company: [companyB] })

	expect(await updateAsRoot([otherRole, regionalEditor({ company: [companyA], region: [] })])).toEqual(updated)

	expect(await updateAsAdmin([regionalEditor({ company: [companyA], region: [north] })])).toEqual(updated)
	expect(await fetchStored()).toEqual([otherRole, regionalEditor({ company: [companyA], region: [north] })])
})

test('leaving out a membership stored with an empty variable does not touch it', async () => {
	const { updateAsRoot, updateAsAdmin, fetchStored, otherRole } = await setupUnlisted({ adminCompanies: [companyA], company: [companyB] })

	expect(await updateAsRoot([otherRole])).toEqual(updated)

	expect(await updateAsAdmin([regionalEditor({ company: [companyA], region: [north] })])).toEqual(updated)
	expect(await fetchStored()).toEqual([otherRole, regionalEditor({ company: [companyA, companyB], region: [north] })])
})

for (const adminRole of ['companyAdmin', 'companyAdminSeeingAll'] as const) {
	test(`${adminRole} replaces only the values it may manage in a membership stored with an empty variable`, async () => {
		const { updateAsAdmin, fetchStored, otherRole } = await setupUnlisted({
			adminRole,
			adminCompanies: [companyA, companyC],
			company: [companyA, companyB],
		})

		expect(await updateAsAdmin([otherRole, regionalEditor({ company: [companyC], region: [north] })].slice(adminRole === 'companyAdmin' ? 1 : 0)))
			.toEqual(updated)

		expect(await fetchStored()).toEqual([otherRole, regionalEditor({ company: [companyB, companyC], region: [north] })])
	})
}

test('a limited caller removes only the values it may manage by sending an empty variable', async () => {
	const { updateAsAdmin, fetchStored, otherRole } = await setupUnlisted({ adminCompanies: [companyA, companyC], company: [companyA, companyB] })

	expect(await updateAsAdmin([regionalEditor({ company: [companyA], region: [] })])).toEqual(updated)

	expect(await updateAsAdmin([regionalEditor({ company: [companyC], region: [north] })])).toEqual(updated)
	expect(await fetchStored()).toEqual([otherRole, regionalEditor({ company: [companyB, companyC], region: [north] })])
})

test('a hidden variable of a membership stored with an empty one does not keep the values of the others', async () => {
	const otherRole = editor({ company: [companyB] })
	const { updateAsAdmin, inviteAsRoot, fetchStored } = await setup({ adminCompanies: [companyA, companyC], memberships: [otherRole] })
	await inviteAsRoot([levelEditor({ company: [companyB], level: [companyA], region: [] })])

	expect(await updateAsAdmin([levelEditor({ company: [companyA], level: [companyC], region: [north] })])).toEqual(updated)

	expect(await fetchStored()).toEqual([otherRole, levelEditor({ company: [companyA, companyB], level: [companyC], region: [north] })])
})

test('a caller managing the stored and the sent values through different roles is not refused', async () => {
	const { updateAsAdmin, fetchStored, otherRole } = await setupUnlisted({
		adminCompanies: [companyA],
		otherAdminCompanies: [companyC],
		company: [companyC],
	})

	expect(await updateAsAdmin([regionalEditor({ company: [companyA], region: [north] })])).toEqual(updated)

	expect(await fetchStored()).toEqual([otherRole, regionalEditor({ company: [companyA], region: [north] })])
})

test('a value outside the scope is refused whatever a membership stored with an empty variable holds', async () => {
	const input = [regionalEditor({ company: [companyC], region: [] })]
	const managed = await setupUnlisted({ adminCompanies: [companyA], company: [companyA] })
	const hidden = await setupUnlisted({ adminCompanies: [companyA], company: [companyB] })

	const response = await managed.updateAsAdmin(input)

	expect(response.errors).toHaveLength(1)
	expect(await hidden.updateAsAdmin(input)).toEqual(response)
})

test('a limited caller keeps the hidden values of a membership stored with an empty variable', async () => {
	const { updateAsAdmin, fetchStored, otherRole } = await setupUnlisted({ adminCompanies: [companyA], company: [companyB] })

	expect(await updateAsAdmin([regionalEditor({ company: [companyA], region: [north] })])).toEqual(updated)

	expect(await fetchStored()).toEqual([otherRole, regionalEditor({ company: [companyA, companyB], region: [north] })])
})

test('removing a role keeps the values hidden from the caller', async () => {
	const { updateAsAdmin, fetchStored } = await setup({
		adminCompanies: [companyA],
		memberships: [regionalEditor({ company: [companyA, companyB], region: [north, south] })],
	})

	expect(await updateAsAdmin([])).toEqual(updated)

	expect(await fetchStored()).toEqual([regionalEditor({ company: [companyB], region: [north, south] })])
})

test('removing a role the caller sees whole deletes it', async () => {
	const { updateAsAdmin, fetchStored } = await setup({
		adminCompanies: [companyA],
		memberships: [regionalEditor({ company: [companyA], region: [north] })],
	})

	expect(await updateAsAdmin([])).toEqual(updated)

	expect(await fetchStored()).toEqual([])
})

test('a visible role whose last value is removed is deleted', async () => {
	const { updateAsAdmin, fetchStored } = await setup({ adminCompanies: [companyA], memberships: [editor({ company: [companyA] })] })

	expect(await updateAsAdmin([editor({ company: [] })])).toEqual(updated)
	expect(await fetchStored()).toEqual([])

	// NOT_MEMBER proves the row is gone: a membership left with an empty variable is not listed either.
	expect(await updateAsAdmin([editor({ company: [companyA] })])).toEqual({
		data: { updateProjectMember: { ok: false, errors: [{ code: 'NOT_MEMBER' }] } },
	})
})

test('removing a role is refused when the caller sees a value it may not manage', async () => {
	const { updateAsAdmin, fetchStored } = await setup({
		adminRole: 'companyAdminSeeingAll',
		adminCompanies: [companyA],
		memberships: [editor({ company: [companyA, companyB] })],
	})

	expect((await updateAsAdmin([])).errors).toHaveLength(1)
	expect(await fetchStored()).toEqual([editor({ company: [companyA, companyB] })])

	expect(await updateAsAdmin([editor({ company: [companyB] })])).toEqual(updated)
	expect(await fetchStored()).toEqual([editor({ company: [companyB] })])
})
