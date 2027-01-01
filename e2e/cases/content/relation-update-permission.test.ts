import { beforeAll, describe, expect, test } from 'bun:test'
import { createTester } from '../../src/tester'
import { AclDefinition as acl, createSchema, SchemaDefinition as def } from '@contember/schema-definition'

// An update requires the update permission of the row, also when it writes only relations. A write that changes only a related
// row is decided by the permissions of that row instead, as if it was sent for it directly.

namespace RelationUpdateModel {
	export const editor = acl.createRole('editor')

	@acl.allow(editor, { read: true })
	@acl.allow(editor, { when: { status: { eq: 'draft' } }, update: true })
	export class Article {
		slug = def.stringColumn().notNull().unique()
		title = def.stringColumn()
		status = def.stringColumn()
		detail = def.oneHasOneInverse(Detail, 'article')
		comments = def.oneHasMany(Comment, 'article')
		tags = def.manyHasMany(Tag, 'articles')
	}

	@acl.allow(editor, { read: true, create: true, update: true })
	export class Detail {
		article = def.oneHasOne(Article, 'detail')
		text = def.stringColumn()
	}

	@acl.allow(editor, { read: true, create: true, update: true, delete: true })
	export class Comment {
		article = def.manyHasOne(Article, 'comments')
		body = def.stringColumn().unique()
	}

	@acl.allow(editor, { read: true, create: true, update: true })
	export class Tag {
		label = def.stringColumn().notNull().unique()
		articles = def.manyHasManyInverse(Article, 'tags')
	}
}

let tester: Awaited<ReturnType<typeof createTester>>
let authorizationToken: string

beforeAll(async () => {
	tester = await createTester(createSchema(RelationUpdateModel))
	const email = `editor-${Date.now()}@example.com`
	const identityId = await tester.tenant.signUp(email)
	authorizationToken = await tester.tenant.signIn(email)
	await tester.tenant.addProjectMember(identityId, tester.projectSlug, { role: 'editor', variables: [] })
})

let counter = 0
const createArticle = async (status: string): Promise<string> => {
	const slug = `${status}-${counter++}`
	const response = await tester(`mutation {
		createArticle(data: { slug: "${slug}", title: "original", status: "${status}", comments: [{ create: { body: "${slug}" } }] }) { ok errorMessage }
	}`).expect(200)
	expect(response.body.data.createArticle).toEqual({ ok: true, errorMessage: null })
	return slug
}

const readArticle = async (slug: string): Promise<unknown> => {
	const response = await tester(`query { getArticle(by: { slug: "${slug}" }) { title detail { text } comments { body } tags { label } } }`).expect(200)
	return response.body.data.getArticle
}

const updates: { name: string; data: (slug: string) => string; changesOnlyRelatedRow?: boolean }[] = [
	{ name: 'a column', data: () => '{ title: "changed" }' },
	{ name: 'a created one-has-many item', data: slug => `{ comments: [{ create: { body: "${slug}-new" } }] }`, changesOnlyRelatedRow: true },
	{
		name: 'an updated one-has-many item',
		data: slug => `{ comments: [{ update: { by: { body: "${slug}" }, data: { body: "${slug}-new" } } }] }`,
		changesOnlyRelatedRow: true,
	},
	{ name: 'a deleted one-has-many item', data: slug => `{ comments: [{ delete: { body: "${slug}" } }] }`, changesOnlyRelatedRow: true },
	{ name: 'a created one-has-one', data: () => '{ detail: { create: { text: "new" } } }', changesOnlyRelatedRow: true },
	{ name: 'a created many-has-many item', data: slug => `{ tags: [{ create: { label: "${slug}" } }] }` },
]

describe.each(updates)('update writing $name', ({ data, changesOnlyRelatedRow = false }) => {
	test('is accepted where the role may update the row', async () => {
		const slug = await createArticle('draft')
		const before = await readArticle(slug)
		const response = await tester(`mutation { updateArticle(by: { slug: "${slug}" }, data: ${data(slug)}) { ok errors { type } } }`, {
			authorizationToken,
		})
			.expect(200)
		expect(response.body.data.updateArticle).toEqual({ ok: true, errors: [] })
		expect(await readArticle(slug)).not.toEqual(before)
	})

	test(`is ${changesOnlyRelatedRow ? 'accepted' : 'rejected'} where it may not`, async () => {
		const slug = await createArticle('published')
		const before = await readArticle(slug)
		const response = await tester(`mutation { updateArticle(by: { slug: "${slug}" }, data: ${data(slug)}) { ok errors { type } } }`, {
			authorizationToken,
		})
			.expect(200)
		if (changesOnlyRelatedRow) {
			expect(response.body.data.updateArticle).toEqual({ ok: true, errors: [] })
			expect(await readArticle(slug)).not.toEqual(before)
		} else {
			expect(response.body.data.updateArticle).toEqual({ ok: false, errors: [{ type: 'NotFoundOrDenied' }] })
			expect(await readArticle(slug)).toEqual(before)
		}
	})
})
