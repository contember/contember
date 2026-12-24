import { beforeAll, describe, expect, test } from 'bun:test'
import { createTester } from '../../src/tester.js'
import { AclDefinition as acl, createSchema, SchemaDefinition as def } from '@contember/schema-definition'

// "A post without a comment" inside a list of posts: a hidden comment is as good as none, and next to a readable one it changes nothing.

namespace TagModel {
	export const reader = acl.createRole('reader')
	export const maskedReader = acl.createRole('maskedReader')

	@acl.allow([reader, maskedReader], { read: true })
	export class Tag {
		label = def.stringColumn().notNull().unique()
		posts = def.oneHasMany(Post, 'tag')
	}

	@acl.allow([reader, maskedReader], { read: true })
	export class Post {
		tag = def.manyHasOne(Tag, 'posts')
		comments = def.oneHasMany(Comment, 'post')
	}

	@acl.allow(reader, { when: { state: { eq: 'ok' } }, read: true })
	@acl.allow(maskedReader, { read: ['id', 'state', 'post'] })
	@acl.allow(maskedReader, { when: { state: { eq: 'ok' } }, read: ['text'] })
	export class Comment {
		state = def.stringColumn().notNull()
		text = def.stringColumn().notNull()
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
			for (const role of ['reader', 'maskedReader']) {
				const email = `lists-${role.toLowerCase()}-${useExistsInHasManyFilter}-${Date.now()}@example.com`
				const identityId = await tester.tenant.signUp(email)
				tokens.set(role, await tester.tenant.signIn(email))
				await tester.tenant.addProjectMember(identityId, tester.projectSlug, { role, variables: [] })
			}
			for (const states of [[], ['ok'], ['hidden'], ['ok', 'hidden']]) {
				const comments = states.map(state => `{ create: { state: "${state}", text: "a", author: { create: { state: "ok", name: "b" } } } }`).join(', ')
				const response = await tester(
					`mutation { createTag(data: { label: "${states.join('+') || 'none'}", posts: [{ create: { comments: [${comments}] } }] }) { ok } }`,
				).expect(200)
				expect(response.body.data.createTag.ok).toBe(true)
			}
		})

		const labels = async (role: string, filter: string) => {
			const response = await tester(`{ listTag(filter: ${filter}, orderBy: [{ label: asc }]) { label } }`, { authorizationToken: tokens.get(role) })
				.expect(200)
			return response.body.data.listTag.map((it: { label: string }) => it.label)
		}

		test('a post without a readable comment', async () => {
			expect(await labels('reader', '{ posts: { not: { comments: { id: { isNull: false } } } } }')).toEqual(['hidden', 'none'])
			expect(await labels('reader', '{ posts: { comments: { id: { isNull: false } } } }')).toEqual(['ok', 'ok+hidden'])
		})

		test('a missing comment is not a comment by somebody else', async () => {
			expect(await labels('reader', '{ posts: { comments: { not: { author: { name: { eq: "a" } } } } } }')).toEqual(['ok', 'ok+hidden'])
			expect(await labels('reader', '{ posts: { comments: { not: { author: { name: { eq: "b" } } } } } }')).toEqual([])
		})

		test('a post without any comment, for a role that reads them all but not their text', async () => {
			expect(await labels('maskedReader', '{ posts: { not: { comments: { id: { isNull: false } } } } }')).toEqual(['none'])
		})
	},
)
