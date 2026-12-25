import { beforeAll, describe, expect, test } from 'bun:test'
import { createTester } from '../../src/tester'
import { AclDefinition as acl, createSchema, SchemaDefinition as def } from '@contember/schema-definition'

// A parent whose children the role may not read answers a filter as a parent without a child.

namespace ParentModel {
	export const maskedReader = acl.createRole('maskedReader')
	export const filledReader = acl.createRole('filledReader')
	export const relationReader = acl.createRole('relationReader')

	@acl.allow(relationReader, { read: true })
	export class Section {
		name = def.stringColumn().notNull()
		posts = def.oneHasMany(Post, 'section')
	}

	@acl.allow(maskedReader, { read: true })
	@acl.allow(relationReader, { read: ['title', 'section'] })
	@acl.allow(relationReader, { when: { title: { isNull: false } }, read: ['comments'] })
	@acl.allow(filledReader, { when: { or: [{ title: { isNull: true } }, { title: { notEq: 'secret' } }] }, read: true })
	export class Post {
		title = def.stringColumn()
		section = def.manyHasOne(Section, 'posts')
		comments = def.oneHasMany(Comment, 'post')
	}

	@acl.allow(maskedReader, { when: { deletedBy: { isNull: true } }, read: ['id', 'label', 'post'] })
	@acl.allow(maskedReader, { when: { deletedBy: { isNull: true }, state: { isNull: false } }, read: ['text'] })
	@acl.allow([filledReader, relationReader], { when: { state: { isNull: false } }, read: true })
	export class Comment {
		label = def.stringColumn().notNull().unique()
		text = def.stringColumn()
		state = def.stringColumn()
		deletedBy = def.stringColumn()
		post = def.manyHasOne(Post, 'comments')
		author = def.manyHasOne(Author)
	}

	@acl.allow([maskedReader, filledReader, relationReader], { read: true })
	export class Author {
		name = def.stringColumn().notNull()
	}
}

describe.each([{ useExistsInHasManyFilter: true }, { useExistsInHasManyFilter: false }])(
	'a parent without a readable child, useExistsInHasManyFilter: $useExistsInHasManyFilter',
	({ useExistsInHasManyFilter }) => {
		let tester: Awaited<ReturnType<typeof createTester>>
		const tokens = new Map<string, string>()

		beforeAll(async () => {
			tester = await createTester({ ...createSchema(ParentModel), settings: { content: { useExistsInHasManyFilter } } })
			for (const role of ['maskedReader', 'filledReader', 'relationReader']) {
				const email = `parent-${role.toLowerCase()}-${useExistsInHasManyFilter}-${Date.now()}@example.com`
				const identityId = await tester.tenant.signUp(email)
				tokens.set(role, await tester.tenant.signIn(email))
				await tester.tenant.addProjectMember(identityId, tester.projectSlug, { role, variables: [] })
			}
			for (
				const mutation of [
					'createPost(data: { title: "childless" }) { ok }',
					'createPost(data: { title: "hidden", comments: [{ create: { label: "hidden", text: "b", deletedBy: "x", author: { create: { name: "b" } } } }] }) { ok }',
					'createPost(data: { title: "b", comments: [{ create: { label: "b", text: "b", state: "ok", author: { create: { name: "b" } } } }] }) { ok }',
					'createPost(data: { title: "a", comments: [{ create: { label: "a", text: "a", state: "ok", author: { create: { name: "a" } } } }] }) { ok }',
					'createPost(data: { title: "secret", comments: [{ create: { label: "secret", text: "a", state: "ok" } }] }) { ok }',
					'createSection(data: { name: "empty" }) { ok }',
					'createSection(data: { name: "filled", posts: [{ create: { title: "in section", comments: [{ create: { label: "in section", text: "b", state: "ok" } }] } }] }) { ok }',
					'createComment(data: { label: "lone", text: "a", state: "ok" }) { ok }',
				]
			) {
				const response = await tester(`mutation { ${mutation} }`).expect(200)
				expect(Object.values(response.body.data)).toEqual([{ ok: true }])
			}
		})

		const ask = async (role: string, query: string, field: string): Promise<string[]> => {
			const response = await tester(`{ rows: ${query} { ${field} } }`, { authorizationToken: tokens.get(role) }).expect(200)
			return response.body.data.rows.map((it: Record<string, string>) => it[field]).sort()
		}

		test.each([
			'text: { eq: "a" }',
			'not: { text: { eq: "a" } }',
			'author: { not: { name: { eq: "a" } } }',
			'not: { author: { not: { name: { eq: "a" } } } }',
		])('a hidden child is like none: comments: { %s }', async filter => {
			for (const role of ['maskedReader', 'filledReader']) {
				for (const where of [`comments: { ${filter} }`, `not: { comments: { ${filter} } }`]) {
					const found = await ask(role, `listPost(filter: { ${where} })`, 'title')
					expect([role, where, found.includes('hidden')]).toEqual([role, where, found.includes('childless')])
				}
			}
		})

		test('a negation holds without a child where the rule asks for a value, also around a to-one hop', async () => {
			expect(await ask('filledReader', 'listPost(filter: { comments: { not: { text: { eq: "a" } } } })', 'title')).toEqual([
				'b',
				'childless',
				'hidden',
				'in section',
			])
			expect(await ask('filledReader', 'listPost(filter: { comments: { not: { author: { not: { name: { eq: "a" } } } } } })', 'title'))
				.toEqual(['a', 'childless', 'hidden'])
		})

		test('nor does the rule of the inner list hold for a missing row', async () => {
			const found = await ask('relationReader', 'listSection(filter: { posts: { not: { comments: { not: { text: { eq: "a" } } } } } })', 'name')
			expect(found).toEqual(['empty'])
		})

		test('a missing parent has no list, like a hidden one', async () => {
			const found = await ask('filledReader', 'listComment(filter: { post: { comments: { not: { text: { notEq: "a" } } } } })', 'label')
			expect(found).toEqual(['a'])
		})
	},
)
