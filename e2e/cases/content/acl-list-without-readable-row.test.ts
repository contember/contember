import { beforeAll, describe, expect, test } from 'bun:test'
import { createTester } from '../../src/tester.js'
import { AclDefinition as acl, createSchema, SchemaDefinition as def } from '@contember/schema-definition'

// "A post without a comment" inside a list of posts: a hidden comment is as good as none, and next to a readable one it changes nothing.

namespace TagModel {
	export const reader = acl.createRole('reader')
	export const maskedReader = acl.createRole('maskedReader')
	export const liveReader = acl.createRole('liveReader')

	@acl.allow([reader, maskedReader, liveReader], { read: true })
	export class Tag {
		label = def.stringColumn().notNull().unique()
		posts = def.oneHasMany(Post, 'tag')
	}

	@acl.allow([reader, maskedReader, liveReader], { read: true })
	export class Post {
		tag = def.manyHasOne(Tag, 'posts')
		comments = def.oneHasMany(Comment, 'post')
		likes = def.manyHasMany(Like, 'posts')
	}

	@acl.allow([reader, maskedReader], { when: { state: { eq: 'ok' } }, read: true })
	export class Like {
		state = def.stringColumn().notNull()
		posts = def.manyHasManyInverse(Post, 'likes')
	}

	@acl.allow(reader, { when: { state: { eq: 'ok' } }, read: true })
	@acl.allow(liveReader, { when: { deletedBy: { isNull: true } }, read: true })
	@acl.allow(maskedReader, { read: ['id', 'state', 'post'] })
	@acl.allow(maskedReader, { when: { state: { eq: 'ok' } }, read: ['text'] })
	@acl.allow(maskedReader, { when: { state: { isNull: false } }, read: ['summary'] })
	export class Comment {
		state = def.stringColumn().notNull()
		text = def.stringColumn().notNull()
		summary = def.stringColumn()
		note = def.stringColumn()
		deletedBy = def.stringColumn()
		post = def.manyHasOne(Post, 'comments')
		author = def.manyHasOne(Author)
	}

	@acl.allow([reader, maskedReader], { when: { state: { eq: 'ok' } }, read: ['state'] })
	@acl.allow([reader, maskedReader], { when: { not: { state: { eq: 'secret' } } }, read: ['name'] })
	export class Author {
		state = def.stringColumn().notNull()
		name = def.stringColumn().notNull()
	}
}

describe.each([{ useExistsInHasManyFilter: true }, { useExistsInHasManyFilter: false }])(
	'a list without a readable row inside another list, useExistsInHasManyFilter: $useExistsInHasManyFilter',
	({ useExistsInHasManyFilter }) => {
		let tester: Awaited<ReturnType<typeof createTester>>
		const tokens = new Map<string, string>()

		beforeAll(async () => {
			tester = await createTester({ ...createSchema(TagModel), settings: { content: { useExistsInHasManyFilter } } })
			for (const role of ['reader', 'maskedReader', 'liveReader']) {
				const email = `lists-${role.toLowerCase()}-${useExistsInHasManyFilter}-${Date.now()}@example.com`
				const identityId = await tester.tenant.signUp(email)
				tokens.set(role, await tester.tenant.signIn(email))
				await tester.tenant.addProjectMember(identityId, tester.projectSlug, { role, variables: [] })
			}
			for (const states of [[], ['ok'], ['hidden'], ['ok', 'hidden']]) {
				const comments = states.map(state =>
					`{ create: { state: "${state}", text: "a", summary: "a", note: "n", ${
						state === 'hidden' ? 'deletedBy: "x", ' : ''
					}author: { create: { state: "ok", name: "b" } } } }`
				).join(', ')
				const likes = states.map(state => `{ create: { state: "${state}" } }`).join(', ')
				const response = await tester(
					`mutation { createTag(data: { label: "${
						states.join('+') || 'none'
					}", posts: [{ create: { comments: [${comments}], likes: [${likes}] } }] }) { ok } }`,
				).expect(200)
				expect(response.body.data.createTag.ok).toBe(true)
			}
			await tester('mutation { createTag(data: { label: "empty" }) { ok } }').expect(200)
		})

		const labels = async (role: string, filter: string) => {
			const response = await tester(`{ listTag(filter: ${filter}, orderBy: [{ label: asc }]) { label } }`, { authorizationToken: tokens.get(role) })
				.expect(200)
			return response.body.data.listTag.map((it: { label: string }) => it.label)
		}

		test('a post without a readable comment', async () => {
			const withPost = (filter: string) => `{ and: [{ posts: { id: { isNull: false } } }, { posts: ${filter} }] }`
			expect(await labels('reader', withPost('{ not: { comments: { id: { isNull: false } } } }'))).toEqual(['hidden', 'none'])
			expect(await labels('reader', withPost('{ comments: { id: { isNull: false } } }'))).toEqual(['ok', 'ok+hidden'])
		})

		// joined lists answer these only where a comment is there
		if (useExistsInHasManyFilter) {
			test('a post without a readable comment of a value', async () => {
				expect(await labels('reader', '{ posts: { not: { comments: { text: { eq: "a" } } } } }')).toEqual(['hidden', 'none'])
				expect(await labels('reader', '{ posts: { not: { comments: { text: { startsWith: "a" } } } } }')).toEqual(['hidden', 'none'])
				expect(await labels('reader', '{ posts: { not: { comments: { text: { eq: "b" } } } } }')).toEqual(['hidden', 'none', 'ok', 'ok+hidden'])
				expect(await labels('reader', '{ posts: { not: { not: { comments: { text: { eq: "a" } } } } } }')).toEqual(['ok', 'ok+hidden'])
				expect(await labels('reader', '{ posts: { not: { comments: { author: { name: { eq: "b" } } } } } }')).toEqual(['hidden', 'none'])
			})

			test('a rule that holds without a comment too', async () => {
				// a missing value is met by a post without a readable comment, so its negation is not
				expect(await labels('liveReader', '{ posts: { comments: { note: { isNull: true } } } }')).toEqual(['hidden', 'none'])
				expect(await labels('liveReader', '{ posts: { not: { comments: { note: { isNull: true } } } } }')).toEqual(['ok', 'ok+hidden'])
				expect(await labels('liveReader', '{ not: { posts: { not: { comments: { note: { isNull: true } } } } } }')).toEqual(['empty', 'hidden', 'none'])
				expect(await labels('liveReader', '{ posts: { not: { comments: { text: { eq: "a" } } } } }')).toEqual(['hidden', 'none'])
			})

			test('the same over a many-to-many list', async () => {
				expect(await labels('reader', '{ posts: { not: { likes: { state: { eq: "ok" } } } } }')).toEqual(['hidden', 'none'])
				expect(await labels('reader', '{ posts: { not: { likes: { id: { isNull: false } } } } }')).toEqual(['hidden', 'none'])
			})
		}

		test('a post whose every comment has a value: a hidden comment answers like none', async () => {
			const found = await labels('reader', '{ posts: { not: { comments: { not: { text: { eq: "a" } } } } } }')
			expect(found).toContain('ok')
			expect(found.includes('hidden')).toBe(found.includes('none'))
		})

		test('a missing comment is not a comment by somebody else', async () => {
			expect(await labels('reader', '{ posts: { comments: { not: { author: { name: { eq: "a" } } } } } }')).toEqual(['ok', 'ok+hidden'])
			expect(await labels('reader', '{ posts: { comments: { not: { author: { name: { eq: "b" } } } } } }')).toEqual([])
		})

		test('a post without any comment, for a role that reads them all but not their text', async () => {
			expect(
				await labels('maskedReader', '{ and: [{ posts: { id: { isNull: false } } }, { posts: { not: { comments: { id: { isNull: false } } } } }] }'),
			).toEqual(['none'])
		})

		test('a missing comment does not hold a negated value where the rule of the field is false on it', async () => {
			const all = ['empty', 'hidden', 'none', 'ok', 'ok+hidden']
			expect(await labels('maskedReader', '{ posts: { comments: { not: { summary: { eq: "a" } } } } }')).toEqual([])
			expect(await labels('maskedReader', '{ not: { posts: { comments: { not: { summary: { eq: "a" } } } } } }')).toEqual(all)
			expect(await labels('maskedReader', '{ not: { posts: { comments: { not: { summary: { eq: "b" } } } } } }')).toEqual(['empty', 'none'])
			expect(await labels('maskedReader', '{ posts: { comments: { or: [{ not: { summary: { eq: "a" } } }, { id: { isNull: false } }] } } }'))
				.toEqual(['hidden', 'ok', 'ok+hidden'])
		})
	},
)
