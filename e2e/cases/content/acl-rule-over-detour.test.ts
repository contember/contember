import { beforeAll, describe, expect, test } from 'bun:test'
import { createTester } from '../../src/tester.js'
import { AclDefinition as acl, createSchema, SchemaDefinition as def } from '@contember/schema-definition'

// A rule may go to a related row and back again. Where that related row is missing, there is no way back either, so such a
// rule does not hold, whatever the last step of it asks for.

namespace DetourModel {
	export const listRule = acl.createRole('listRule')
	export const rowRule = acl.createRole('rowRule')
	export const authorRule = acl.createRole('authorRule')
	export const tagRule = acl.createRole('tagRule')
	const all = [listRule, rowRule, authorRule, tagRule]

	@acl.allow(listRule, { when: { detail: { post: { comments: { not: { id: { in: [] } } } } } }, read: true })
	@acl.allow(rowRule, { when: { detail: { post: { id: { isNull: false } } } }, read: true })
	@acl.allow([authorRule, tagRule], { read: true })
	export class Post {
		title = def.stringColumn().notNull().unique()
		detail = def.oneHasOne(Detail, 'post')
		comments = def.oneHasMany(Comment, 'post')
		summary = def.oneHasOneInverse(Summary, 'post')
		author = def.manyHasOne(Author, 'posts')
		tags = def.manyHasMany(Tag, 'posts')
	}

	@acl.allow(all, { read: true })
	export class Detail {
		post = def.oneHasOneInverse(Post, 'detail')
	}

	@acl.allow(all, { read: true })
	export class Comment {
		text = def.stringColumn().notNull().unique()
		post = def.manyHasOne(Post, 'comments')
	}

	@acl.allow(all, { read: true })
	export class Summary {
		text = def.stringColumn().notNull().unique()
		post = def.oneHasOne(Post, 'summary')
	}

	@acl.allow([listRule, rowRule, authorRule], { read: true })
	@acl.allow(tagRule, { when: { badge: { tag: { posts: { not: { id: { in: [] } } } } } }, read: true })
	export class Tag {
		label = def.stringColumn().notNull().unique()
		badge = def.oneHasOne(Badge, 'tag')
		posts = def.manyHasManyInverse(Post, 'tags')
	}

	@acl.allow(all, { read: true })
	export class Badge {
		tag = def.oneHasOneInverse(Tag, 'badge')
	}

	@acl.allow([listRule, rowRule, tagRule], { read: true })
	@acl.allow(authorRule, { when: { status: { eq: 'ok' } }, read: true })
	export class Author {
		name = def.stringColumn()
		status = def.stringColumn()
		posts = def.oneHasMany(Post, 'author')
	}
}

describe.each([{ useExistsInHasManyFilter: true }, { useExistsInHasManyFilter: false }])(
	'a row reached over a detour, useExistsInHasManyFilter: $useExistsInHasManyFilter',
	({ useExistsInHasManyFilter }) => {
		let tester: Awaited<ReturnType<typeof createTester>>
		const tokens = new Map<string, string>()

		beforeAll(async () => {
			tester = await createTester({ ...createSchema(DetourModel), settings: { content: { useExistsInHasManyFilter } } })
			for (const role of ['listRule', 'rowRule', 'authorRule', 'tagRule']) {
				const email = `detour-${role.toLowerCase()}-${useExistsInHasManyFilter}-${Date.now()}@example.com`
				const identityId = await tester.tenant.signUp(email)
				tokens.set(role, await tester.tenant.signIn(email))
				await tester.tenant.addProjectMember(identityId, tester.projectSlug, { role, variables: [] })
			}
			const response = await tester(`mutation {
				seen: createPost(data: {
					title: "seen", detail: { create: {} }, comments: [{ create: { text: "seen" } }], summary: { create: { text: "seen" } }
					author: { create: { name: "readable", status: "ok" } }, tags: [{ create: { label: "seen", badge: { create: {} } } }]
				}) { ok errorMessage }
				secret: createPost(data: {
					title: "secret", comments: [{ create: { text: "secret" } }], summary: { create: { text: "secret" } }
					author: { create: { name: "hidden", status: "no" } }, tags: [{ create: { label: "secret" } }]
				}) { ok errorMessage }
				alone: createPost(data: { title: "alone" }) { ok errorMessage }
			}`).expect(200)
			expect(response.body.data.secret).toEqual({ ok: true, errorMessage: null })
		})

		const read = async (role: string, query: string) => {
			const response = await tester(query, { authorizationToken: tokens.get(role) }).expect(200)
			return response.body.data
		}

		test.each(['listRule', 'rowRule'])('a rule over a missing detail does not hold, %s', async role => {
			expect(await read(role, `{ listPost { title } }`)).toEqual({ listPost: [{ title: 'seen' }] })
			expect(await read(role, `{ listComment(orderBy: [{ text: asc }]) { text post { title } } }`)).toEqual({
				listComment: [{ text: 'secret', post: null }, { text: 'seen', post: { title: 'seen' } }],
			})
			expect(await read(role, `{ listSummary(orderBy: [{ text: asc }]) { text post { title } } }`)).toEqual({
				listSummary: [{ text: 'secret', post: null }, { text: 'seen', post: { title: 'seen' } }],
			})
		})

		test.each(['listRule', 'rowRule'])('a filter does not test a row the rule hides, %s', async role => {
			for (const list of ['listComment', 'listSummary']) {
				expect(await read(role, `{ ${list}(filter: { post: { title: { startsWith: "s" } } }) { text } }`)).toEqual({ [list]: [{ text: 'seen' }] })
				expect(await read(role, `{ ${list}(filter: { post: { title: { eq: "secret" } } }) { text } }`)).toEqual({ [list]: [] })
				expect(await read(role, `{ ${list}(filter: { not: { post: { title: { eq: "secret" } } } }, orderBy: [{ text: asc }]) { text } }`)).toEqual({
					[list]: [{ text: 'secret' }, { text: 'seen' }],
				})
			}
		})

		test('a rule over a missing badge does not hold, over a many-to-many relation', async () => {
			expect(await read('tagRule', `{ listTag { label } }`)).toEqual({ listTag: [{ label: 'seen' }] })
			expect(await read('tagRule', `{ listPost(orderBy: [{ title: asc }]) { title tags { label } } }`)).toEqual({
				listPost: [{ title: 'alone', tags: [] }, { title: 'secret', tags: [] }, { title: 'seen', tags: [{ label: 'seen' }] }],
			})
			expect(await read('tagRule', `{ listPost(filter: { tags: { label: { startsWith: "s" } } }) { title } }`)).toEqual({
				listPost: [{ title: 'seen' }],
			})
		})

		test.each([
			['inside the relation', '{ author: { not: { name: { in: [] } } } }'],
			['above the relation', '{ not: { author: { name: { in: [] } } } }'],
			['over a list of the author', '{ author: { not: { posts: { title: { in: [] } } } } }'],
			['in an alternative', '{ author: { or: [{ name: { eq: "readable" } }, { not: { name: { in: [] } } }] } }'],
		])('a negated empty list holds also without a readable author, %s', async (_, filter) => {
			expect(await read('authorRule', `{ listPost(filter: ${filter}, orderBy: [{ title: asc }]) { title } }`)).toEqual({
				listPost: [{ title: 'alone' }, { title: 'secret' }, { title: 'seen' }],
			})
		})
	},
)
