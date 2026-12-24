import { beforeAll, describe, expect, test } from 'bun:test'
import { createTester } from '../../src/tester.js'
import { AclDefinition as acl, createSchema, SchemaDefinition as def } from '@contember/schema-definition'

// The rule of `author` asks for the same value as the filter. An unreadable author is the same to the role whether the
// name is another one ("aa") or missing, also where a `not` inside a to-many relation stands under another `not`.

namespace NestedNegationModel {
	export const reader = acl.createRole('reader')

	@acl.allow(reader, { read: ['slug', 'marks'] })
	@acl.allow(reader, { when: { author: { name: { eq: 'bb' } } }, read: ['author'] })
	export class Note {
		slug = def.stringColumn().notNull().unique()
		author = def.manyHasOne(Author)
		marks = def.oneHasMany(Mark, 'note')
	}

	@acl.allow(reader, { read: true })
	export class Author {
		name = def.stringColumn()
	}

	@acl.allow(reader, { read: true })
	export class Mark {
		note = def.manyHasOne(Note, 'marks')
	}
}

describe.each([{ useExistsInHasManyFilter: true }, { useExistsInHasManyFilter: false }])(
	'a negation inside a to-many relation, useExistsInHasManyFilter: $useExistsInHasManyFilter',
	({ useExistsInHasManyFilter }) => {
		let tester: Awaited<ReturnType<typeof createTester>>
		let authorizationToken: string

		beforeAll(async () => {
			tester = await createTester({ ...createSchema(NestedNegationModel), settings: { content: { useExistsInHasManyFilter } } })
			const email = `nested-negation-${useExistsInHasManyFilter}-${Date.now()}@example.com`
			const identityId = await tester.tenant.signUp(email)
			authorizationToken = await tester.tenant.signIn(email)
			await tester.tenant.addProjectMember(identityId, tester.projectSlug, { role: 'reader', variables: [] })
			const note = (slug: string, author: string) =>
				`${slug}: createNote(data: { slug: "${slug}" ${author} marks: [{ create: {} }] }) { ok errorMessage }`
			const response = await tester(`mutation {
				${note('readable', 'author: { create: { name: "bb" } }')}
				${note('other', 'author: { create: { name: "aa" } }')}
				${note('nameless', 'author: { create: {} }')}
				${note('without', '')}
			}`).expect(200)
			expect(Object.values(response.body.data)).toEqual(Array(4).fill({ ok: true, errorMessage: null }))
		})

		const HIDDEN = ['nameless', 'other', 'without']
		test.each([
			['the condition', '{ author: { name: { eq: "bb" } } }', ['readable']],
			['its negation', '{ not: { author: { name: { eq: "bb" } } } }', HIDDEN],
			['the condition behind the relation', '{ marks: { note: { author: { name: { eq: "bb" } } } } }', ['readable']],
			['its negation behind the relation', '{ marks: { note: { not: { author: { name: { eq: "bb" } } } } } }', HIDDEN],
			['a negation of the relation', '{ not: { marks: { note: { author: { name: { eq: "bb" } } } } } }', HIDDEN],
			['a negation on both sides of the relation', '{ not: { marks: { note: { not: { author: { name: { eq: "bb" } } } } } } }', ['readable']],
		])('%s', async (_, filter, slugs) => {
			const response = await tester(`{ listNote(filter: ${filter}, orderBy: [{ slug: asc }]) { slug } }`, { authorizationToken }).expect(200)
			expect(response.body.data).toEqual({ listNote: slugs.map(slug => ({ slug })) })
		})
	},
)
