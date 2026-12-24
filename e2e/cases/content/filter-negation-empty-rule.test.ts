import { expect, test } from 'bun:test'
import { AclDefinition as acl, createSchema, SchemaDefinition as def } from '@contember/schema-definition'
import { createTester } from '../../src/tester.js'

// A read rule that also holds on an empty record must not make a hidden record look like a readable one without values.

namespace RuleOnEmptyRecordModel {
	export const reader = acl.createRole('reader')

	@acl.allow(reader, { read: true })
	export class Article {
		slug = def.stringColumn().notNull().unique()
		draft = def.manyHasOne(Draft)
	}

	@acl.allow(reader, { when: { visible: { eq: 'yes' } }, read: ['name'] })
	@acl.allow(reader, { when: { lock: { isNull: true } }, read: ['text'] })
	export class Draft {
		name = def.stringColumn()
		text = def.stringColumn()
		visible = def.stringColumn()
		lock = def.stringColumn()
	}
}

test.each([{ useExistsInHasManyFilter: true }, { useExistsInHasManyFilter: false }])(
	'a negation holds over a hidden record also when a field rule holds on an empty one, useExistsInHasManyFilter: $useExistsInHasManyFilter',
	async ({ useExistsInHasManyFilter }) => {
		const tester = await createTester({ ...createSchema(RuleOnEmptyRecordModel), settings: { content: { useExistsInHasManyFilter } } })
		const key = await tester(
			`mutation($project: String!) {
				createApiKey(projectSlug: $project, memberships: [{ role: "reader", variables: [] }], description: "test") { result { apiKey { token } } }
			}`,
			{ path: '/tenant', variables: { project: tester.projectSlug } },
		)
		const authorizationToken = key.body.data.createApiKey.result.apiKey.token
		const article = (slug: string, draft: string) => `${slug}: createArticle(data: { slug: "${slug}", draft: { create: { ${draft} } } }) { ok }`
		const created = await tester(`mutation {
			${article('hidden_m', 'text: "m", lock: "x"')}
			${article('hidden_x', 'text: "x", lock: "x"')}
			${article('masked_m', 'text: "m", lock: "x", visible: "yes"')}
			${article('open_m', 'text: "m"')}
			${article('open_x', 'text: "x"')}
		}`)
		expect(Object.values(created.body.data)).toEqual(Array(5).fill({ ok: true }))

		for (const filter of ['{ not: { draft: { text: { eq: "m" } } } }', '{ draft: { not: { text: { eq: "m" } } } }']) {
			const response = await tester(`{ listArticle(filter: ${filter}, orderBy: [{ slug: asc }]) { slug } }`, { authorizationToken })
			expect(response.body.data.listArticle.map((it: { slug: string }) => it.slug)).toEqual(['hidden_m', 'hidden_x', 'masked_m', 'open_x'])
		}
	},
)
