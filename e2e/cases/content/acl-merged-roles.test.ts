import { beforeAll, expect, test } from 'bun:test'
import { createTester } from '../../src/tester.js'
import { AclDefinition as acl, createSchema, SchemaDefinition as def } from '@contember/schema-definition'

// The generated name of a rule is cut, so the rules of `editor` get a name and the same name with a suffix.
// The latter is what the rule of `reviewer` would be renamed to.

namespace RolesWithSimilarRulesModel {
	export const reviewer = acl.createRole('reviewer')
	export const editor = acl.createRole('editor')

	const when = (state: string) => ({ state: { eq: `a_common_beginning_of_states_${state}` } })

	@acl.allow(reviewer, { read: ['slug'], when: when('reviewed') })
	@acl.allow(editor, { read: ['price'], when: when('priced') })
	@acl.allow(editor, { read: ['title'], when: when('titled') })
	export class Document {
		slug = def.stringColumn().notNull().unique()
		state = def.stringColumn()
		price = def.stringColumn()
		title = def.stringColumn()
	}
}

const states = ['reviewed', 'priced', 'titled']
let tester: Awaited<ReturnType<typeof createTester>>

beforeAll(async () => {
	const schema = createSchema(RolesWithSimilarRulesModel)
	const both = { variables: {}, stages: '*' as const, entities: {} }
	tester = await createTester({
		...schema,
		acl: {
			roles: {
				...schema.acl.roles,
				reviewer_editor: { ...both, inherits: ['reviewer', 'editor'] },
				editor_reviewer: { ...both, inherits: ['editor', 'reviewer'] },
			},
		},
	})
	const documents = states.map(state =>
		`${state}: createDocument(data: {
			slug: "${state}", state: "a_common_beginning_of_states_${state}", price: "price of ${state}", title: "title of ${state}"
		}) { ok }`
	)
	await tester(`mutation { transaction { ${documents.join('\n')} ok errorMessage } }`)
		.expect(200)
		.expect(({ body }) => {
			expect(body.data.transaction).toMatchObject({ ok: true })
		})
})

test.each(['reviewer_editor', 'editor_reviewer'])('%s reads each field under its own rule', async role => {
	const email = `${role}-${Date.now()}@example.com`
	const identityId = await tester.tenant.signUp(email)
	const authorizationToken = await tester.tenant.signIn(email)
	await tester.tenant.addProjectMember(identityId, tester.projectSlug, { role, variables: [] })

	const { body } = await tester('{ rows: listDocument { slug price title } }', { authorizationToken }).expect(200)
	expect(body.data.rows).toHaveLength(3)
	expect(body.data.rows).toEqual(expect.arrayContaining([
		{ slug: 'reviewed', price: null, title: null },
		{ slug: null, price: 'price of priced', title: null },
		{ slug: null, price: null, title: 'title of titled' },
	]))
})
