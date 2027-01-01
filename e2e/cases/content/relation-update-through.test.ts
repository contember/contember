import { beforeAll, expect, test } from 'bun:test'
import { createTester } from '../../src/tester'
import { AclDefinition as acl, createSchema, SchemaDefinition as def } from '@contember/schema-definition'

// A relation granted with `through` can be written where the row is reached over a relation, and only there.

namespace ThroughUpdateModel {
	export const editor = acl.createRole('editor')
	export const linker = acl.createRole('linker')
	export const member = acl.createRole('member', { inherits: ['editor', 'linker'] })

	@acl.allow(editor, { read: true, update: true })
	export class Section {
		name = def.stringColumn().notNull().unique()
		articles = def.oneHasMany(Article, 'section')
	}

	@acl.allow(editor, { read: true, update: ['title', 'section'] })
	@acl.allow(linker, { through: true, when: { status: { eq: 'draft' } }, update: ['comments'] })
	export class Article {
		slug = def.stringColumn().notNull().unique()
		title = def.stringColumn()
		status = def.stringColumn()
		section = def.manyHasOne(Section, 'articles')
		comments = def.oneHasMany(Comment, 'article')
	}

	@acl.allow(editor, { read: true })
	@acl.allow(editor, { through: true, create: true, update: true })
	export class Comment {
		article = def.manyHasOne(Article, 'comments')
		body = def.stringColumn()
	}
}

let tester: Awaited<ReturnType<typeof createTester>>
let authorizationToken: string

beforeAll(async () => {
	tester = await createTester(createSchema(ThroughUpdateModel))
	const email = `member-${Date.now()}@example.com`
	const identityId = await tester.tenant.signUp(email)
	authorizationToken = await tester.tenant.signIn(email)
	await tester.tenant.addProjectMember(identityId, tester.projectSlug, { role: 'member', variables: [] })
	for (const status of ['draft', 'published']) {
		const response = await tester(`mutation {
			createSection(data: { name: "${status}", articles: [{ create: { slug: "${status}", status: "${status}" } }] }) { ok }
		}`).expect(200)
		expect(response.body.data.createSection).toEqual({ ok: true })
	}
})

const data = '{ comments: [{ create: { body: "new" } }] }'
const denied = { ok: false, errors: [{ type: 'NotFoundOrDenied' }] }

const run = async (mutation: string): Promise<unknown> => {
	const response = await tester(`mutation { result: ${mutation} { ok errors { type } } }`, { authorizationToken }).expect(200)
	return response.body.data.result
}
const updateNested = (slug: string) =>
	run(`updateSection(by: { name: "${slug}" }, data: { articles: [{ update: { by: { slug: "${slug}" }, data: ${data} } }] })`)

test('a nested update is accepted where the through grant allows the row', async () => {
	expect(await updateNested('draft')).toEqual({ ok: true, errors: [] })
})

test('a nested update is rejected where the through grant does not allow the row', async () => {
	expect(await updateNested('published')).toEqual(denied)
})

test('a root update is rejected', async () => {
	expect(await run(`updateArticle(by: { slug: "draft" }, data: ${data})`)).toEqual(denied)
})
