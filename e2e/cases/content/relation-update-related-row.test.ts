import { beforeAll, describe, expect, test } from 'bun:test'
import { createTester } from '../../src/tester.js'
import { AclDefinition as acl, createSchema, SchemaDefinition as def } from '@contember/schema-definition'

// A write over a relation that changes only the related row is decided by the permissions of that row, as if it was sent for it directly.

namespace RelatedRowModel {
	export const editor = acl.createRole('editor')

	@acl.allow(editor, { when: { status: { notEq: 'hidden' } }, read: true })
	@acl.allow(editor, { when: { status: { eq: 'draft' } }, update: true })
	export class Article {
		slug = def.stringColumn().notNull().unique()
		title = def.stringColumn()
		status = def.stringColumn()
		author = def.manyHasOne(Author, 'articles').setNullOnDelete()
		detail = def.oneHasOneInverse(Detail, 'article')
		comments = def.oneHasMany(Comment, 'article')
		notes = def.oneHasMany(Note, 'article')
		tags = def.manyHasMany(Tag, 'articles')
		memos = def.oneHasMany(Memo, 'article')
	}

	@acl.allow(editor, { when: { kind: { notEq: 'hidden' } }, read: true })
	@acl.allow(editor, { when: { kind: { eq: 'open' } }, create: true, update: ['bio', 'articles'], delete: true })
	export class Author {
		name = def.stringColumn().notNull().unique()
		kind = def.stringColumn()
		bio = def.stringColumn()
		articles = def.oneHasMany(Article, 'author')
	}

	@acl.allow(editor, { read: true })
	@acl.allow(editor, { when: { kind: { eq: 'open' } }, create: true, update: true, delete: true })
	export class Detail {
		article = def.oneHasOne(Article, 'detail')
		text = def.stringColumn()
		kind = def.stringColumn()
	}

	// `pinned` is an item whose link to the article the role may not change.
	@acl.allow(editor, { read: true })
	@acl.allow(editor, { when: { kind: { eq: 'open' } }, create: true, update: true, delete: true })
	@acl.allow(editor, { when: { kind: { eq: 'pinned' } }, create: ['body', 'kind'], update: ['body'] })
	export class Comment {
		article = def.manyHasOne(Article, 'comments')
		body = def.stringColumn().notNull().unique()
		text = def.stringColumn()
		kind = def.stringColumn()
	}

	@acl.allow(editor, { read: true })
	@acl.allow(editor, { through: true, create: true, update: true })
	export class Note {
		article = def.manyHasOne(Article, 'notes')
		body = def.stringColumn().notNull().unique()
	}

	@acl.allow(editor, { read: true, create: true, update: ['body', 'article'] })
	@acl.allow(editor, { through: true, update: ['tags'] })
	export class Memo {
		article = def.manyHasOne(Article, 'memos')
		body = def.stringColumn().notNull().unique()
		tags = def.manyHasMany(Tag, 'memos')
	}

	@acl.allow(editor, { read: true, create: true, update: true })
	@acl.allow(editor, { when: { kind: { eq: 'open' } }, delete: true })
	export class Tag {
		label = def.stringColumn().notNull().unique()
		kind = def.stringColumn()
		articles = def.manyHasManyInverse(Article, 'tags')
		memos = def.manyHasManyInverse(Memo, 'tags')
	}
}

let tester: Awaited<ReturnType<typeof createTester>>
let authorizationToken: string

beforeAll(async () => {
	tester = await createTester(createSchema(RelatedRowModel))
	const email = `related-${Date.now()}@example.com`
	const identityId = await tester.tenant.signUp(email)
	authorizationToken = await tester.tenant.signIn(email)
	await tester.tenant.addProjectMember(identityId, tester.projectSlug, { role: 'editor', variables: [] })
})

const kinds = ['open', 'closed', 'pinned']
let counter = 0

/** The slug also names the author, the comments and the tags: `<slug>-<kind>` are linked, `<slug>-free-<kind>` are not. */
const createArticle = async (
	{ status = 'published', author = 'open', detail = 'open' }: { status?: string; author?: string; detail?: string },
): Promise<string> => {
	const slug = `a${counter++}`
	const response = await tester(`mutation {
		createAuthor(data: { name: "${slug}", kind: "${author}" }) { ok }
		createArticle(data: {
			slug: "${slug}", status: "${status}", title: "original"
			author: { connect: { name: "${slug}" } }
			${detail === 'none' ? '' : `detail: { create: { kind: "${detail}", text: "original" } }`}
			comments: [${kinds.map(kind => `{ create: { body: "${slug}-${kind}", kind: "${kind}" } }`)}]
			notes: [{ create: { body: "${slug}" } }]
			tags: [${kinds.map(kind => `{ create: { label: "${slug}-${kind}", kind: "${kind}" } }`)}]
		}) { ok errorMessage }
		${kinds.map(kind => `free_${kind}: createComment(data: { body: "${slug}-free-${kind}", kind: "${kind}" }) { ok }`).join('\n')}
	}`).expect(200)
	expect(response.body.data.createArticle).toEqual({ ok: true, errorMessage: null })
	return slug
}

const run = async (mutation: string): Promise<boolean> => {
	const response = await tester(`mutation { result: ${mutation} { ok } }`, { authorizationToken })
	return response.body.data?.result?.ok === true
}
const update = (slug: string, data: string, filter = '') => run(`updateArticle(by: { slug: "${slug}" }, ${filter} data: ${data})`)
const updateNested = (slug: string, data: string) =>
	run(`updateAuthor(by: { name: "${slug}" }, data: { articles: [{ update: { by: { slug: "${slug}" }, data: ${data} } }] })`)

const snapshot = async (slug: string): Promise<unknown> => {
	const response = await tester(`query {
		getArticle(by: { slug: "${slug}" }) {
			title author { bio } detail { text } notes { body } memos { body tags { label } }
			comments(orderBy: { body: asc }) { body text }
			tags(orderBy: { label: asc }) { label }
		}
		listComment(filter: { body: { startsWith: "${slug}-" } }, orderBy: { body: asc }) { body text article { slug } }
	}`).expect(200)
	return response.body.data
}

type Case = {
	name: string
	/** The write over the article. */
	data: (slug: string) => string
	/** The same write sent for the related row. */
	direct: (slug: string) => string
	ok: boolean
	article?: Parameters<typeof createArticle>[0]
	/** The schema offers no field back to the author in an article updated over that author. */
	isAuthor?: boolean
}
const link = (slug: string) => `article: { connect: { slug: "${slug}" } }`

const cases: Case[] = [
	...[{ kind: 'open', ok: true }, { kind: 'closed', ok: false }].flatMap(({ kind, ok }): Case[] => [
		{
			name: `create of a comment, ${kind}`,
			data: slug => `{ comments: [{ create: { body: "${slug}-new", kind: "${kind}" } }] }`,
			direct: slug => `createComment(data: { body: "${slug}-new", kind: "${kind}", ${link(slug)} })`,
			ok,
		},
		{
			name: `update of a comment, ${kind}`,
			data: slug => `{ comments: [{ update: { by: { body: "${slug}-${kind}" }, data: { text: "new" } } }] }`,
			direct: slug => `updateComment(by: { body: "${slug}-${kind}" }, data: { text: "new" })`,
			ok,
		},
		{
			name: `delete of a comment, ${kind}`,
			data: slug => `{ comments: [{ delete: { body: "${slug}-${kind}" } }] }`,
			direct: slug => `deleteComment(by: { body: "${slug}-${kind}" })`,
			ok,
		},
		{
			name: `connect of a comment, ${kind}`,
			data: slug => `{ comments: [{ connect: { body: "${slug}-free-${kind}" } }] }`,
			direct: slug => `updateComment(by: { body: "${slug}-free-${kind}" }, data: { ${link(slug)} })`,
			ok,
		},
		{
			name: `disconnect of a comment, ${kind}`,
			data: slug => `{ comments: [{ disconnect: { body: "${slug}-${kind}" } }] }`,
			direct: slug => `updateComment(by: { body: "${slug}-${kind}" }, data: { article: { disconnect: true } })`,
			ok,
		},
		{
			name: `upsert of a comment, ${kind}`,
			data: slug =>
				`{ comments: [{ upsert: { by: { body: "${slug}-${kind}" }, update: { text: "new" }, create: { body: "${slug}-${kind}", kind: "${kind}" } } }] }`,
			direct: slug => `updateComment(by: { body: "${slug}-${kind}" }, data: { text: "new" })`,
			ok,
		},
		{
			name: `connectOrCreate of a comment, ${kind}`,
			data: slug =>
				`{ comments: [{ connectOrCreate: { connect: { body: "${slug}-free-${kind}" }, create: { body: "${slug}-free-${kind}", kind: "${kind}" } } }] }`,
			direct: slug => `updateComment(by: { body: "${slug}-free-${kind}" }, data: { ${link(slug)} })`,
			ok,
		},
		{
			name: `create of a one-has-one, ${kind}`,
			data: () => `{ detail: { create: { text: "new", kind: "${kind}" } } }`,
			direct: slug => `createDetail(data: { text: "new", kind: "${kind}", ${link(slug)} })`,
			ok,
			article: { detail: 'none' },
		},
		{
			name: `update of a one-has-one, ${kind}`,
			data: () => '{ detail: { update: { text: "new" } } }',
			direct: slug => `updateDetail(by: { article: { slug: "${slug}" } }, data: { text: "new" })`,
			ok,
			article: { detail: kind },
		},
		{
			name: `delete of a one-has-one, ${kind}`,
			data: () => '{ detail: { delete: true } }',
			direct: slug => `deleteDetail(by: { article: { slug: "${slug}" } })`,
			ok,
			article: { detail: kind },
		},
		{
			name: `disconnect of a one-has-one, ${kind}`,
			data: () => '{ detail: { disconnect: true } }',
			direct: slug => `updateDetail(by: { article: { slug: "${slug}" } }, data: { article: { disconnect: true } })`,
			ok,
			article: { detail: kind },
		},
		{
			name: `update of the author, ${kind}`,
			data: () => '{ author: { update: { bio: "new" } } }',
			direct: slug => `updateAuthor(by: { name: "${slug}" }, data: { bio: "new" })`,
			ok,
			article: { author: kind },
			isAuthor: true,
		},
		{
			name: `upsert of the author, ${kind}`,
			data: slug => `{ author: { upsert: { update: { bio: "new" }, create: { name: "${slug}-new" } } } }`,
			direct: slug => `updateAuthor(by: { name: "${slug}" }, data: { bio: "new" })`,
			ok,
			article: { author: kind },
			isAuthor: true,
		},
		{
			name: `delete of a tag, ${kind}`,
			data: slug => `{ tags: [{ delete: { label: "${slug}-${kind}" } }] }`,
			direct: slug => `deleteTag(by: { label: "${slug}-${kind}" })`,
			ok,
		},
		{
			name: `set of the comments that disconnects one, ${kind}`,
			data: slug => `{ comments: [{ set: [${kinds.filter(it => it !== kind).map(it => `{ update: { by: { body: "${slug}-${it}" }, data: {} } }`)}] }] }`,
			direct: slug => `updateComment(by: { body: "${slug}-${kind}" }, data: { article: { disconnect: true } })`,
			ok,
		},
		{
			name: `set of the comments that deletes one, ${kind}`,
			data: slug =>
				`{ comments: [{ orphanStrategy: delete, set: [${
					kinds.filter(it => it !== kind).map(it => `{ update: { by: { body: "${slug}-${it}" }, data: {} } }`)
				}] }] }`,
			direct: slug => `deleteComment(by: { body: "${slug}-${kind}" })`,
			ok,
		},
	]),
	{
		name: 'update of a comment whose link the role may not change',
		data: slug => `{ comments: [{ update: { by: { body: "${slug}-pinned" }, data: { body: "${slug}-new" } } }] }`,
		direct: slug => `updateComment(by: { body: "${slug}-pinned" }, data: { body: "${slug}-new" })`,
		ok: true,
	},
	{
		name: 'create of a comment whose link the role may not set',
		data: slug => `{ comments: [{ create: { body: "${slug}-new", kind: "pinned" } }] }`,
		direct: slug => `createComment(data: { body: "${slug}-new", kind: "pinned", ${link(slug)} })`,
		ok: false,
	},
	{
		name: 'connect of a comment whose link the role may not change',
		data: slug => `{ comments: [{ connect: { body: "${slug}-free-pinned" } }] }`,
		direct: slug => `updateComment(by: { body: "${slug}-free-pinned" }, data: { ${link(slug)} })`,
		ok: false,
	},
	{
		name: 'disconnect of a comment whose link the role may not change',
		data: slug => `{ comments: [{ disconnect: { body: "${slug}-pinned" } }] }`,
		direct: slug => `updateComment(by: { body: "${slug}-pinned" }, data: { article: { disconnect: true } })`,
		ok: false,
	},
	{
		name: 'delete of the author, which would clear the key the role may not change',
		data: () => '{ author: { delete: true } }',
		direct: slug => `deleteAuthor(by: { name: "${slug}" })`,
		ok: false,
		isAuthor: true,
	},
	{
		name: 'create of a note, which only its article may write',
		data: slug => `{ notes: [{ create: { body: "${slug}-new" } }] }`,
		direct: slug => `createNote(data: { body: "${slug}-new", ${link(slug)} })`,
		ok: false,
	},
	{
		name: 'update of a note, which only its article may write',
		data: slug => `{ notes: [{ update: { by: { body: "${slug}" }, data: { body: "${slug}-new" } } }] }`,
		direct: slug => `updateNote(by: { body: "${slug}" }, data: { body: "${slug}-new" })`,
		ok: false,
	},
	{
		name: 'create of a memo without tags',
		data: slug => `{ memos: [{ create: { body: "${slug}-new" } }] }`,
		direct: slug => `createMemo(data: { body: "${slug}-new", ${link(slug)} })`,
		ok: true,
	},
	{
		name: 'create of a memo with a tag, which only its article may write',
		data: slug => `{ memos: [{ create: { body: "${slug}-new", tags: [{ connect: { label: "${slug}-open" } }] } }] }`,
		direct: slug => `createMemo(data: { body: "${slug}-new", ${link(slug)}, tags: [{ connect: { label: "${slug}-open" } }] })`,
		ok: false,
	},
]

describe.each(cases)('$name', ({ data, direct, ok, article, isAuthor = false }) => {
	const expectWrite = async (slug: string, write: () => Promise<boolean>, accepted: boolean) => {
		const before = await snapshot(slug)
		expect(await write()).toBe(accepted)
		const after = await snapshot(slug)
		accepted ? expect(after).not.toEqual(before) : expect(after).toEqual(before)
	}

	test('over an article the role may read and not update', async () => {
		const slug = await createArticle({ ...article })
		await expectWrite(slug, () => update(slug, data(slug)), ok)
	})

	test('sent for the related row', async () => {
		const slug = await createArticle({ ...article })
		await expectWrite(slug, () => run(direct(slug)), ok)
	})

	if (!isAuthor) {
		test('over an article the role reaches from its author', async () => {
			const slug = await createArticle({ ...article })
			await expectWrite(slug, () => updateNested(slug, data(slug)), ok)
		})
	}

	test('over an article the role cannot read', async () => {
		const slug = await createArticle({ ...article, status: 'hidden' })
		await expectWrite(slug, () => update(slug, data(slug)), false)
		if (!isAuthor) {
			await expectWrite(slug, () => updateNested(slug, data(slug)), false)
		}
	})
})

test('an author the role cannot read is refused', async () => {
	const slug = await createArticle({ author: 'hidden' })
	expect(await update(slug, '{ author: { update: { bio: "new" } } }')).toBe(false)
})

test('a note and a tag of a memo follow the article', async () => {
	const slug = await createArticle({ status: 'draft' })
	expect(await update(slug, `{ notes: [{ create: { body: "${slug}-new" } }] }`)).toBe(true)
	expect(await update(slug, `{ memos: [{ create: { body: "${slug}-new", tags: [{ connect: { label: "${slug}-open" } }] } }] }`)).toBe(true)
})

describe('a write that changes the article still needs its permission', () => {
	const comment = (slug: string) => `comments: [{ create: { body: "${slug}-new", kind: "open" } }]`
	test.each([
		{ name: 'a column', data: () => 'title: "new"' },
		{ name: 'its author', data: () => 'author: { disconnect: true }' },
		{ name: 'a created author', data: (slug: string) => `author: { create: { name: "${slug}-new", kind: "open" } }` },
		{ name: 'a created tag', data: (slug: string) => `tags: [{ create: { label: "${slug}-new" } }]` },
		{ name: 'a connected tag', data: () => 'tags: [{ connect: { label: "a0-open" } }]' },
		{ name: 'a disconnected tag', data: (slug: string) => `tags: [{ disconnect: { label: "${slug}-open" } }]` },
	])('$name', async ({ data }) => {
		const slug = await createArticle({})
		const before = await snapshot(slug)
		expect(await update(slug, `{ ${data(slug)} }`)).toBe(false)
		expect(await update(slug, `{ ${data(slug)}, ${comment(slug)} }`)).toBe(false)
		expect(await updateNested(slug, `{ ${data(slug)}, ${comment(slug)} }`)).toBe(false)
		expect(await snapshot(slug)).toEqual(before)
	})
})

test('a filter that does not match still refuses', async () => {
	const slug = await createArticle({})
	const data = `{ comments: [{ create: { body: "${slug}-new", kind: "open" } }] }`
	expect(await update(slug, data, 'filter: { status: { eq: "draft" } },')).toBe(false)
	expect(await update(slug, data, 'filter: { status: { eq: "published" } },')).toBe(true)
})

namespace FieldRulesModel {
	export const editor = acl.createRole('editor')

	// A published article lets the role write its author, although it hides which one it is. The comments decide for themselves.
	@acl.allow(editor, { read: ['slug', 'status', 'comments'] })
	@acl.allow(editor, { when: { status: { eq: 'published' } }, update: ['author'] })
	@acl.allow(editor, { when: { status: { eq: 'draft' } }, read: ['author'], update: ['comments'] })
	export class Article {
		slug = def.stringColumn().notNull().unique()
		status = def.stringColumn()
		author = def.manyHasOne(Author)
		comments = def.oneHasMany(Comment, 'article')
	}

	@acl.allow(editor, { read: true, update: true })
	export class Author {
		bio = def.stringColumn()
	}

	@acl.allow(editor, { read: true, create: true, update: true })
	export class Comment {
		article = def.manyHasOne(Article, 'comments')
		body = def.stringColumn()
	}
}

test('relations allowed one by one are allowed in one update', async () => {
	const fieldTester = await createTester(createSchema(FieldRulesModel))
	const email = `fields-${Date.now()}@example.com`
	const identity = await fieldTester.tenant.signUp(email)
	const token = await fieldTester.tenant.signIn(email)
	await fieldTester.tenant.addProjectMember(identity, fieldTester.projectSlug, { role: 'editor', variables: [] })
	const create = (status: string) =>
		`${status}: createArticle(data: { slug: "${status}", status: "${status}", author: { create: { bio: "old" } } }) { ok }`
	await fieldTester(`mutation { ${['published', 'closed'].map(create).join('\n')} }`).expect(200)

	const send = async (slug: string, data: string): Promise<boolean> => {
		const response = await fieldTester(`mutation { updateArticle(by: { slug: "${slug}" }, data: { ${data} }) { ok } }`, { authorizationToken: token })
		expect(response.body.errors).toBeUndefined()
		return response.body.data.updateArticle.ok
	}
	const author = 'author: { update: { bio: "new" } }'
	const comments = 'comments: [{ create: { body: "new" } }]'

	expect([await send('published', author), await send('published', comments), await send('published', `${author}, ${comments}`)]).toEqual([
		true,
		true,
		true,
	])
	expect([await send('closed', author), await send('closed', comments), await send('closed', `${author}, ${comments}`)]).toEqual([false, true, false])
})
