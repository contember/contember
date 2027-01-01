import { expect, test } from 'bun:test'
import { AclDefinition as acl, createSchema, SchemaDefinition as def } from '@contember/schema-definition'
import { createTester, gql } from '../../src/tester'

namespace RelationExtensionAclModel {
	export const reader = acl.createRole('reader')

	@acl.allow(reader, { read: ['id', 'name', 'showLocales'] })
	@acl.allow(reader, { read: ['locales'], when: { showLocales: { eq: true } } })
	export class Post {
		name = def.stringColumn().notNull()
		showLocales = def.boolColumn().notNull()
		locales = def.oneHasMany(PostLocale, 'post')
		notes = def.oneHasMany(PostNote, 'post')
	}

	@acl.allow(reader, { read: true })
	@def.Unique({ fields: ['locale', 'post'] })
	export class PostLocale {
		locale = def.stringColumn().notNull()
		title = def.stringColumn().notNull()
		post = def.manyHasOne(Post, 'locales').notNull()
	}

	// The role reads the notes, but has no permission for the relation that leads to them.
	@acl.allow(reader, { read: true })
	@def.Unique({ fields: ['kind', 'post'] })
	export class PostNote {
		kind = def.stringColumn().notNull()
		text = def.stringColumn().notNull()
		post = def.manyHasOne(Post, 'notes').notNull()
	}
}

test('ACL: relation extensions honor the source relation predicate', async () => {
	const tester = await createTester(createSchema(RelationExtensionAclModel))

	await tester(gql`
		mutation {
			allowed: createPost(data: {
				name: "allowed"
				showLocales: true
				locales: [{ create: { locale: "cs", title: "Allowed" } }]
				notes: [{ create: { kind: "own", text: "Denied" } }]
			}) { ok }
			denied: createPost(data: {
				name: "denied"
				showLocales: false
				locales: [{ create: { locale: "cs", title: "Denied" } }]
			}) { ok }
		}
	`).expect(200)

	const email = `relation-extensions-${Date.now()}@example.com`
	const identityId = await tester.tenant.signUp(email)
	const authKey = await tester.tenant.signIn(email)
	await tester.tenant.addProjectMember(identityId, tester.projectSlug, { role: 'reader', variables: [] })

	await tester(
		gql`
		query {
			listPost(orderBy: [{ name: asc }]) {
				name
				locales { title }
				paginateLocales { pageInfo { totalCount } edges { node { title } } }
				localesByLocale(by: { locale: "cs" }) { title }
				notes { text }
				paginateNotes { pageInfo { totalCount } edges { node { text } } }
				notesByKind(by: { kind: "own" }) { text }
				notesBy(by: { kind: "own" }) { text }
			}
		}
	`,
		{ authorizationToken: authKey },
	)
		.expect(response => {
			expect(response.body.errors).toBeUndefined()
			expect(response.body.data).toStrictEqual({
				listPost: [
					{
						name: 'allowed',
						locales: [{ title: 'Allowed' }],
						paginateLocales: { pageInfo: { totalCount: 1 }, edges: [{ node: { title: 'Allowed' } }] },
						localesByLocale: { title: 'Allowed' },
						notes: [],
						paginateNotes: { pageInfo: { totalCount: 0 }, edges: [] },
						notesByKind: null,
						notesBy: null,
					},
					{
						name: 'denied',
						locales: [],
						paginateLocales: { pageInfo: { totalCount: 0 }, edges: [] },
						localesByLocale: null,
						notes: [],
						paginateNotes: { pageInfo: { totalCount: 0 }, edges: [] },
						notesByKind: null,
						notesBy: null,
					},
				],
			})
		})
		.expect(200)
})
