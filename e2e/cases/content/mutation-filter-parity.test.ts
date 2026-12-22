import { beforeAll, expect, test } from 'bun:test'
import { createTester } from '../../src/tester'
import { addProjectMember, signIn, signUp } from '../../src/requests'
import { AclDefinition as acl, createSchema, SchemaDefinition as def } from '@contember/schema-definition'

// The `filter` of an update, upsert or delete is evaluated like the `filter` of a query: with the read permissions
// of the role. Where the role may write the row, the mutation accepts the rows the query returns.

namespace FilterModel {
	export const editor = acl.createRole('editor')

	@acl.allow(editor, { read: ['id', 'name'] })
	export class Author {
		name = def.stringColumn()
	}

	@acl.allow(editor, { read: ['id', 'slug', 'title', 'status', 'comments'], create: true, update: ['title', 'comments'], delete: true })
	@acl.allow(editor, { when: { status: { eq: 'published' } }, read: ['note', 'author'] })
	export class Article {
		slug = def.stringColumn().notNull().unique()
		title = def.stringColumn()
		status = def.stringColumn()
		note = def.stringColumn()
		author = def.manyHasOne(Author)
		comments = def.oneHasMany(Comment, 'article')
	}

	@acl.allow(editor, { when: { state: { eq: 'approved' } }, read: ['id', 'body', 'state'] })
	@acl.allow(editor, { create: true, update: ['article'], delete: true })
	export class Comment {
		article = def.manyHasOne(Article, 'comments').notNull().cascadeOnDelete()
		body = def.stringColumn()
		state = def.stringColumn()
	}
}

const statuses = ['draft', 'published'] as const
type Status = typeof statuses[number]

/** The statuses of the articles each filter accepts. */
const cases: { name: string; filter: string; accepts: Status[] }[] = [
	{ name: 'plain column', filter: '{ status: { eq: "draft" } }', accepts: ['draft'] },
	{ name: 'plain column of no row', filter: '{ title: { eq: "other" } }', accepts: [] },
	{ name: 'conditional column', filter: '{ note: { eq: "checked" } }', accepts: ['published'] },
	{ name: 'conditional column is set', filter: '{ note: { isNull: false } }', accepts: ['published'] },
	{ name: 'conditional column is not set', filter: '{ note: { isNull: true } }', accepts: ['draft'] },
	{ name: 'negated conditional column', filter: '{ not: { note: { isNull: true } } }', accepts: ['published'] },
	{ name: 'conditional column in or', filter: '{ or: [{ note: { eq: "checked" } }, { status: { eq: "draft" } }] }', accepts: ['draft', 'published'] },
	{ name: 'conditional relation', filter: '{ author: { name: { eq: "John" } } }', accepts: ['published'] },
	{ name: 'to-many relation', filter: '{ comments: { body: { eq: "first" } } }', accepts: ['draft', 'published'] },
	{ name: 'to-many relation with conditional rows', filter: '{ comments: { body: { eq: "second" } } }', accepts: [] },
]

let tester: Awaited<ReturnType<typeof createTester>>
let authorizationToken: string

beforeAll(async () => {
	tester = await createTester(createSchema(FilterModel))
	const email = `editor-${Date.now()}@example.com`
	const identityId = await signUp(email)
	authorizationToken = await signIn(email)
	await addProjectMember(identityId, tester.projectSlug, { role: 'editor', variables: [] })
})

let counter = 0
const createArticle = async (status: Status): Promise<string> => {
	const slug = `${status}-${counter++}`
	const response = await tester(`mutation {
		createArticle(data: {
			slug: "${slug}", title: "original", status: "${status}", note: "checked",
			author: { create: { name: "John" } },
			comments: [{ create: { body: "first", state: "approved" } }, { create: { body: "second", state: "waiting" } }]
		}) { ok errorMessage }
	}`).expect(200)
	expect(response.body.data.createArticle).toEqual({ ok: true, errorMessage: null })
	return slug
}

const operations: { name: string; mutation: (slug: string, filter: string) => string }[] = [
	{ name: 'update', mutation: (slug, filter) => `updateArticle(by: { slug: "${slug}" }, filter: ${filter}, data: { title: "changed" })` },
	{
		name: 'update of a relation only',
		mutation: (slug, filter) => `updateArticle(by: { slug: "${slug}" }, filter: ${filter}, data: { comments: [{ create: { body: "changed" } }] })`,
	},
	{
		name: 'upsert',
		mutation: (slug, filter) =>
			`upsertArticle(by: { slug: "${slug}" }, filter: ${filter}, update: { title: "changed" }, create: { slug: "${slug}-new" })`,
	},
	{ name: 'delete', mutation: (slug, filter) => `deleteArticle(by: { slug: "${slug}" }, filter: ${filter})` },
]

/** Everything a mutation above can change, read without any restriction. */
const readArticle = async (slug: string): Promise<unknown> => {
	const response = await tester(`query { getArticle(by: { slug: "${slug}" }) { title comments(orderBy: [{ body: asc }]) { body } } }`).expect(200)
	return response.body.data.getArticle
}

for (const { name: filterName, filter, accepts } of cases) {
	test(`filter by ${filterName}: query returns the accepted articles`, async () => {
		for (const status of statuses) {
			const slug = await createArticle(status)
			const response = await tester(`query { getArticle(by: { slug: "${slug}" }, filter: ${filter}) { slug } }`, { authorizationToken }).expect(200)
			expect(response.body.data.getArticle, status).toEqual(accepts.includes(status) ? { slug } : null)
		}
	})

	for (const { name, mutation } of operations) {
		test(`filter by ${filterName}: ${name} writes the accepted articles only`, async () => {
			for (const status of statuses) {
				const slug = await createArticle(status)
				const before = await readArticle(slug)
				const response = await tester(`mutation { result: ${mutation(slug, filter)} { ok errors { type } } }`, { authorizationToken }).expect(200)
				const after = await readArticle(slug)
				if (accepts.includes(status)) {
					expect(response.body.data.result, status).toEqual({ ok: true, errors: [] })
					expect(after, status).not.toEqual(before)
				} else {
					expect(response.body.data.result, status).toEqual({ ok: false, errors: [{ type: 'NotFoundOrDenied' }] })
					expect(after, status).toEqual(before)
				}
			}
		})
	}
}
