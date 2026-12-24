import { describe, expect, test } from 'bun:test'
import { AclDefinition as acl, createSchema, SchemaDefinition as def } from '@contember/schema-definition'
import { createTester } from '../../src/tester.js'

// A read permission that goes through a to-many relation is about the whole relation. A relation filter must not
// evaluate it for each related row, also when it joins to-many relations (useExistsInHasManyFilter off).
namespace NotesModel {
	export const withoutVisibleNote = acl.createRole('withoutVisibleNote')
	export const visibleNotes = acl.createRole('visibleNotes')

	@acl.allow(withoutVisibleNote, { read: true })
	@acl.allow(visibleNotes, { read: true })
	export class Section {
		slug = def.stringColumn().notNull().unique()
		articles = def.oneHasMany(Article, 'section')
		related = def.manyHasMany(Article, 'relatedSections')
	}

	@acl.allow(withoutVisibleNote, { when: { not: { notes: { visible: { eq: 'yes' } } } }, read: true })
	@acl.allow(visibleNotes, { read: ['section', 'relatedSections', 'notes'] })
	@acl.allow(visibleNotes, { when: { notes: { visible: { eq: 'yes' } } }, read: ['secret'] })
	export class Article {
		secret = def.stringColumn()
		section = def.manyHasOne(Section, 'articles')
		relatedSections = def.manyHasManyInverse(Section, 'related')
		notes = def.oneHasMany(Note, 'article')
	}

	@acl.allow(withoutVisibleNote, { read: true })
	@acl.allow(visibleNotes, { when: { visible: { eq: 'yes' } }, read: true })
	export class Note {
		article = def.manyHasOne(Article, 'notes')
		visible = def.stringColumn()
	}
}

describe.each([{ useExistsInHasManyFilter: true }, { useExistsInHasManyFilter: false }])(
	'useExistsInHasManyFilter: $useExistsInHasManyFilter',
	({ useExistsInHasManyFilter }) => {
		test('a permission through a to-many relation is evaluated for the row, not for each related row', async () => {
			const tester = await createTester({ ...createSchema(NotesModel), settings: { content: { useExistsInHasManyFilter } } })
			const article = '{ create: { secret: "s", notes: [{ create: { visible: "yes" } }, { create: { visible: "no" } }] } }'
			await tester(`mutation {
				articles: createSection(data: { slug: "articles", articles: [${article}] }) { ok }
				related: createSection(data: { slug: "related", related: [${article}] }) { ok }
			}`).expect(200).expect(response => {
				expect(response.body.data).toEqual({ articles: { ok: true }, related: { ok: true } })
			})

			const list = async (role: string, filter: string) => {
				const email = `${role}-${crypto.randomUUID()}@example.com`
				const identityId = await tester.tenant.signUp(email)
				const authorizationToken = await tester.tenant.signIn(email)
				await tester.tenant.addProjectMember(identityId, tester.projectSlug, { role, variables: [] })
				const response = await tester(`query { listSection(filter: ${filter}, orderBy: [{ slug: asc }]) { slug } }`, { authorizationToken }).expect(200)
				expect(response.body.errors).toBeUndefined()
				return response.body.data.listSection.map((it: { slug: string }) => it.slug)
			}
			const either = (condition: string) =>
				`{ or: [{ slug: { eq: "articles" }, articles: ${condition} }, { slug: { eq: "related" }, related: ${condition} }] }`

			// The article has a visible note, so this role cannot read it.
			expect(await list('withoutVisibleNote', either('{ secret: { eq: "s" } }'))).toEqual([])
			// The secret is readable and set; the unreadable second note must not make it look empty.
			expect(await list('visibleNotes', either('{ secret: { isNull: true } }'))).toEqual([])
			expect(await list('visibleNotes', either('{ secret: { eq: "s" } }'))).toEqual(['articles', 'related'])
		})
	},
)
