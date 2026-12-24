import { beforeAll, describe, expect, test } from 'bun:test'
import { createTester } from '../../src/tester.js'
import { AclDefinition as acl, createSchema, SchemaDefinition as def } from '@contember/schema-definition'

// The row has to allow the update before any of its relations is written. A delete changes only the related row, which decides it.

namespace ManyHasManyUpdateModel {
	export const editor = acl.createRole('editor')

	@acl.allow(editor, { read: true })
	@acl.allow(editor, { when: { tags: { state: { eq: 'open' } } }, update: ['tags'] })
	export class Article {
		slug = def.stringColumn().notNull().unique()
		tags = def.manyHasMany(Tag, 'articles')
	}

	@acl.allow(editor, { read: true, create: true, update: true, delete: true })
	export class Tag {
		label = def.stringColumn().notNull().unique()
		state = def.stringColumn()
		articles = def.manyHasManyInverse(Article, 'tags')
	}
}

let tester: Awaited<ReturnType<typeof createTester>>
let authorizationToken: string

beforeAll(async () => {
	tester = await createTester(createSchema(ManyHasManyUpdateModel))
	const email = `editor-${Date.now()}@example.com`
	const identityId = await tester.tenant.signUp(email)
	authorizationToken = await tester.tenant.signIn(email)
	await tester.tenant.addProjectMember(identityId, tester.projectSlug, { role: 'editor', variables: [] })
})

let counter = 0
const createArticle = async (state: string): Promise<string> => {
	const slug = `${state}-${counter++}`
	const response = await tester(`mutation {
		createArticle(data: { slug: "${slug}", tags: [{ create: { label: "${slug}", state: "${state}" } }] }) { ok errorMessage }
	}`).expect(200)
	expect(response.body.data.createArticle).toEqual({ ok: true, errorMessage: null })
	return slug
}

const readArticle = async (slug: string): Promise<unknown> => {
	const response = await tester(`query { getArticle(by: { slug: "${slug}" }) { tags(orderBy: [{ label: asc }]) { label state } } }`).expect(200)
	return response.body.data.getArticle
}

const create = (slug: string) => `{ create: { label: "${slug}-new", state: "open" } }`

const updates: { name: string; tags: (slug: string) => string; changesOnlyTag?: boolean }[] = [
	{ name: 'create', tags: slug => create(slug) },
	{ name: 'update', tags: slug => `{ update: { by: { label: "${slug}" }, data: { state: "open", label: "${slug}-renamed" } } }` },
	{ name: 'disconnect', tags: slug => `{ disconnect: { label: "${slug}" } }` },
	{ name: 'delete', tags: slug => `{ delete: { label: "${slug}" } }`, changesOnlyTag: true },
	{
		name: 'update and create',
		tags: slug => `{ update: { by: { label: "${slug}" }, data: { state: "open" } } }, ${create(slug)}`,
	},
	{ name: 'create and delete', tags: slug => `${create(slug)}, { delete: { label: "${slug}" } }` },
]

describe.each(updates)('many-has-many $name', ({ tags, changesOnlyTag = false }) => {
	const update = async (slug: string) => {
		const query = `mutation { updateArticle(by: { slug: "${slug}" }, data: { tags: [${tags(slug)}] }) { ok errors { type } } }`
		const response = await tester(query, { authorizationToken }).expect(200)
		return response.body.data.updateArticle
	}

	test('is accepted where the role may update the row', async () => {
		const slug = await createArticle('open')
		const before = await readArticle(slug)
		expect(await update(slug)).toEqual({ ok: true, errors: [] })
		expect(await readArticle(slug)).not.toEqual(before)
	})

	test(`is ${changesOnlyTag ? 'accepted' : 'rejected'} where the role may not update the row`, async () => {
		const slug = await createArticle('closed')
		const before = await readArticle(slug)
		if (changesOnlyTag) {
			expect(await update(slug)).toEqual({ ok: true, errors: [] })
			expect(await readArticle(slug)).toEqual({ tags: [] })
		} else {
			expect(await update(slug)).toEqual({ ok: false, errors: [{ type: 'NotFoundOrDenied' }] })
			expect(await readArticle(slug)).toEqual(before)
		}
	})
})
