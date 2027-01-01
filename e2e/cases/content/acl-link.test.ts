import { beforeAll, describe, expect, test } from 'bun:test'
import { createTester } from '../../src/tester.js'
import { AclDefinition as acl, createSchema, SchemaDefinition as def } from '@contember/schema-definition'

// `link` of an ACL rule: a relation in `update` and not in `link` keeps its row, the role may only edit what is behind it.

namespace LinkModel {
	export const editor = acl.createRole('editor')
	export const planner = acl.createRole('planner')
	export const nested = acl.createRole('nested')
	export const blind = acl.createRole('blind')
	export const visitor = acl.createRole('visitor')

	const isOwned = { category: { owner: { eq: 'editor' } } }

	@acl.allow([editor, nested, blind], { when: { owner: { eq: 'editor' } }, read: true, create: true, update: true })
	@acl.allow(planner, { when: { owner: { eq: 'planner' } }, read: true, update: true })
	@acl.allow(visitor, { read: true })
	@acl.allow(visitor, { when: { owner: { eq: 'visitor' } }, update: true })
	export class Category {
		name = def.stringColumn().notNull().unique()
		owner = def.stringColumn()
		articles = def.oneHasMany(Article, 'category')
		logs = def.oneHasMany(Log, 'category')
	}

	@acl.allow(editor, { when: isOwned, read: true, create: true, update: true, delete: true, link: [] })
	@acl.allow(editor, { when: { and: [isOwned, { state: { eq: 'draft' } }] }, update: ['reviewer'] })
	@acl.allow(planner, { when: { category: { owner: { eq: 'planner' } } }, read: true, update: true })
	@acl.allow(nested, { when: isOwned, read: true, update: ['title'] })
	@acl.allow(nested, { through: true, when: isOwned, update: ['category', 'cover'], link: ['cover'] })
	@acl.allow(blind, { when: isOwned, read: ['slug'], update: ['category', 'cover'], link: [] })
	@acl.allow(visitor, { read: true })
	@acl.allow(visitor, { through: true, update: ['category', 'cover'], link: [] })
	export class Article {
		slug = def.stringColumn().notNull().unique()
		title = def.stringColumn()
		state = def.stringColumn()
		category = def.manyHasOne(Category, 'articles')
		cover = def.oneHasOne(Cover, 'article').setNullOnDelete()
		reviewer = def.manyHasOne(Reviewer, 'articles').setNullOnDelete()
	}

	@acl.allow([editor, nested, blind, visitor], { through: true, read: true, create: true, update: true, delete: true })
	@acl.allow(editor, { read: true, update: ['article'] })
	export class Cover {
		title = def.stringColumn().notNull().unique()
		article = def.oneHasOneInverse(Article, 'cover')
	}

	@acl.allow(editor, { read: true, create: true, update: true, delete: true })
	export class Reviewer {
		name = def.stringColumn().notNull().unique()
		articles = def.oneHasMany(Article, 'reviewer')
	}

	@acl.allow(editor, { read: true })
	@acl.allow(editor, { through: true, update: ['category'], link: [] })
	export class Log {
		text = def.stringColumn().notNull().unique()
		category = def.manyHasOne(Category, 'logs').setNullOnDelete()
	}
}

let tester: Awaited<ReturnType<typeof createTester>>
const tokens: Record<string, string> = {}

beforeAll(async () => {
	tester = await createTester(createSchema(LinkModel))
	for (const roles of [['editor'], ['planner'], ['nested'], ['blind'], ['visitor'], ['editor', 'planner']]) {
		const response = await tester(
			`mutation($project: String!, $memberships: [MembershipInput!]!) {
				createApiKey(projectSlug: $project, memberships: $memberships, description: "test") { ok result { apiKey { token } } }
			}`,
			{ path: '/tenant', variables: { project: tester.projectSlug, memberships: roles.map(role => ({ role, variables: [] })) } },
		).expect(200)
		tokens[roles.join()] = response.body.data.createApiKey.result.apiKey.token
	}
})

let counter = 0

/** Two categories and two articles with the same prefix. `-free` rows are connected to nothing, `-empty` is an article without the relations. */
const createRows = async ({ state = 'final', owner = 'editor' } = {}): Promise<string> => {
	const id = `r${counter++}`
	const article = (name: string, data: string) =>
		`${name}: createArticle(data: { slug: "${id}-${name}", state: "${state}", category: { connect: { name: "${id}-a" } }, ${data} }) { ok errorMessage }`
	const response = await tester(`mutation {
		${['a', 'b'].map(it => `category_${it}: createCategory(data: { name: "${id}-${it}", owner: "${owner}" }) { ok }`).join('\n')}
		foreign: createCategory(data: { name: "${id}-foreign", owner: "other" }) { ok }
		planned: createCategory(data: { name: "${id}-planned", owner: "planner" }) { ok }
		createReviewer(data: { name: "${id}-free" }) { ok }
		createCover(data: { title: "${id}-free" }) { ok }
		createLog(data: { text: "${id}", category: { connect: { name: "${id}-a" } } }) { ok }
		${article('one', `cover: { create: { title: "${id}-one" } }, reviewer: { create: { name: "${id}-one" } }`)}
		${article('two', `cover: { create: { title: "${id}-two" } }, reviewer: { create: { name: "${id}-two" } }`)}
		${article('empty', '')}
	}`).expect(200)
	expect(response.body.errors).toBeUndefined()
	expect(Object.values<{ ok: boolean }>(response.body.data).every(it => it.ok)).toBe(true)
	return id
}

type ArticleState = { title: string | null; category: string | null; cover: string | null; reviewer: string | null }

const getState = async (id: string): Promise<{ articles: Record<string, ArticleState>; rows: unknown }> => {
	const response = await tester(`query {
		listArticle(filter: { slug: { startsWith: "${id}-" } }, orderBy: { slug: asc }) { slug title category { name } cover { title } reviewer { name } }
		listCategory(filter: { name: { startsWith: "${id}-" } }, orderBy: { name: asc }) { name }
		listCover(filter: { title: { startsWith: "${id}-" } }, orderBy: { title: asc }) { title }
		listReviewer(filter: { name: { startsWith: "${id}-" } }, orderBy: { name: asc }) { name }
		listLog(filter: { text: { eq: "${id}" } }) { category { name } }
	}`).expect(200)
	const strip = (name?: string) => name?.replace(`${id}-`, '') ?? null
	type Article = { slug: string; title: string | null; category?: { name: string }; cover?: { title: string }; reviewer?: { name: string } }
	const articles = Object.fromEntries(
		(response.body.data.listArticle as Article[]).map(it => [
			String(strip(it.slug)),
			{ title: it.title, category: strip(it.category?.name), cover: strip(it.cover?.title), reviewer: strip(it.reviewer?.name) },
		]),
	)
	return { articles, rows: response.body.data }
}

const run = async (roles: string, mutation: string): Promise<{ ok: boolean; message: string }> => {
	const response = await tester(`mutation { result: ${mutation} { ok errorMessage } }`, { authorizationToken: tokens[roles] })
	const result = response.body.data?.result
	return { ok: result?.ok === true, message: result?.errorMessage ?? JSON.stringify(response.body.errors) ?? '' }
}

const article = (slug: string, data: string) => `updateArticle(by: { slug: "${slug}" }, data: { ${data} })`

type Case = {
	name: string
	mutation: (id: string) => string
	roles?: string
	rows?: Parameters<typeof createRows>[0]
}

const testRefused = (cases: (Case & { message?: string })[]) =>
	test.each(cases)('$name', async ({ mutation, rows, roles = 'editor', message }) => {
		const id = await createRows(rows)
		const before = await getState(id)
		const result = await run(roles, mutation(id))
		expect(result.ok).toBe(false)
		expect(result.message).toContain(message ?? 'NotFoundOrDenied')
		expect(await getState(id)).toEqual(before)
	})

/** `changes` are all the changes of the articles, `undefined` is a deleted one. */
const testAllowed = (cases: (Case & { changes?: Record<string, Partial<ArticleState> | undefined> })[]) =>
	test.each(cases)('$name', async ({ mutation, rows, roles = 'editor', changes = {} }) => {
		const id = await createRows(rows)
		const { articles } = await getState(id)
		expect(await run(roles, mutation(id))).toEqual({ ok: true, message: '' })
		for (const [slug, change] of Object.entries(changes)) {
			if (change) {
				articles[slug] = { ...articles[slug], ...change }
			} else {
				delete articles[slug]
			}
		}
		expect((await getState(id)).articles).toEqual(articles)
	})

describe('a relation without `link` keeps its row', () => {
	const exchanged = (operation: string, relation: string) =>
		`"${operation}" can not exchange the row of Article.${relation}, the role may only edit it`
	testRefused([
		{
			name: 'connect to another row',
			mutation: id => article(`${id}-one`, `category: { connect: { name: "${id}-b" } }`),
			message: exchanged('connect', 'category'),
		},
		{
			name: 'connect together with a column',
			mutation: id => article(`${id}-one`, `title: "new", category: { connect: { name: "${id}-b" } }`),
			message: exchanged('connect', 'category'),
		},
		{
			name: 'connect from the other side',
			mutation: id => `updateCategory(by: { name: "${id}-b" }, data: { articles: [{ connect: { slug: "${id}-one" } }] })`,
			message: exchanged('connect', 'category'),
		},
		{
			name: 'set from the other side',
			mutation: id => `updateCategory(by: { name: "${id}-b" }, data: { articles: [{ set: [{ connect: { slug: "${id}-one" } }] }] })`,
			message: exchanged('connect', 'category'),
		},
		{
			name: 'disconnect from the other side with an empty set',
			mutation: id => `updateCategory(by: { name: "${id}-a" }, data: { articles: [{ set: [] }] })`,
			message: exchanged('disconnect', 'category'),
		},
		{
			name: 'connect an existing row to an empty relation',
			mutation: id => article(`${id}-empty`, `cover: { connect: { title: "${id}-free" } }`),
			message: exchanged('connect', 'cover'),
		},
		{
			name: 'connect a row of another article',
			mutation: id => article(`${id}-empty`, `cover: { connect: { title: "${id}-one" } }`),
		},
		{
			name: 'connect an article from the one-has-one inverse side',
			mutation: id => `updateCover(by: { title: "${id}-free" }, data: { article: { connect: { slug: "${id}-empty" } } })`,
		},
		{
			name: 'take a row of another article by a new one',
			mutation: id =>
				`createArticle(data: { slug: "${id}-new", category: { connect: { name: "${id}-a" } }, cover: { connect: { title: "${id}-one" } } })`,
		},
		{
			name: 'replace the row by a new one',
			mutation: id => article(`${id}-one`, `cover: { create: { title: "${id}-new" } }`),
			message: exchanged('create', 'cover'),
		},
		{
			name: 'connectOrCreate which finds another row',
			mutation: id =>
				article(`${id}-one`, `category: { connectOrCreate: { connect: { name: "${id}-b" }, create: { name: "${id}-new", owner: "editor" } } }`),
			message: exchanged('connectOrCreate', 'category'),
		},
		{
			name: 'connectOrCreate which creates a row instead of another one',
			mutation: id =>
				article(`${id}-one`, `category: { connectOrCreate: { connect: { name: "${id}-new" }, create: { name: "${id}-new", owner: "editor" } } }`),
			message: exchanged('connectOrCreate', 'category'),
		},
		{
			name: 'connect in an upsert',
			mutation: id => `upsertArticle(by: { slug: "${id}-one" }, update: { category: { connect: { name: "${id}-b" } } }, create: { slug: "${id}-one" })`,
			message: exchanged('connect', 'category'),
		},
	])

	test('updatable tells whether the row may be exchanged', async () => {
		const id = await createRows({ state: 'draft' })
		const response = await tester(
			`query { getArticle(by: { slug: "${id}-one" }) { _meta { title { updatable } category { updatable } reviewer { updatable } } } }`,
			{ authorizationToken: tokens.editor },
		).expect(200)
		expect(response.body.data.getArticle._meta).toEqual({
			title: { updatable: true },
			category: { updatable: false },
			reviewer: { updatable: true },
		})
	})

	test('disconnect is not in the schema', async () => {
		const id = await createRows()
		const { message } = await run('editor', article(`${id}-one`, 'category: { disconnect: true }'))
		expect(message).toContain('Field \\"disconnect\\" is not defined by type \\"ArticleUpdateCategoryEntityRelationInput\\"')
	})
})

describe('a relation without `link` allows everything that keeps its row', () => {
	testAllowed([
		{ name: 'a column of the row', mutation: id => article(`${id}-one`, 'title: "new"'), changes: { one: { title: 'new' } } },
		{
			name: 'edit the related row',
			mutation: id => article(`${id}-one`, `category: { update: { name: "${id}-new" } }, title: "new"`),
			changes: { one: { title: 'new', category: 'new' }, two: { category: 'new' }, empty: { category: 'new' } },
		},
		{
			name: 'connect the row it already has',
			mutation: id => article(`${id}-one`, `title: "new", category: { connect: { name: "${id}-a" } }`),
			changes: { one: { title: 'new' } },
		},
		{
			name: 'connect the one-has-one row it already has',
			mutation: id => article(`${id}-one`, `title: "new", cover: { connect: { title: "${id}-one" } }`),
			changes: { one: { title: 'new' } },
		},
		{
			name: 'connectOrCreate which finds the row it already has',
			mutation: id =>
				article(`${id}-one`, `title: "new", category: { connectOrCreate: { connect: { name: "${id}-a" }, create: { name: "x", owner: "editor" } } }`),
			changes: { one: { title: 'new' } },
		},
		{
			name: 'edit a row reachable only over the relation',
			mutation: id => article(`${id}-one`, `cover: { update: { title: "${id}-new" } }`),
			changes: { one: { cover: 'new' } },
		},
		{
			name: 'edit the row and a column in one save',
			mutation: id => article(`${id}-one`, `title: "new", cover: { update: { title: "${id}-new" } }`),
			changes: { one: { title: 'new', cover: 'new' } },
		},
		{
			name: 'upsert which updates the row',
			mutation: id => article(`${id}-one`, `cover: { upsert: { update: { title: "${id}-new" }, create: { title: "${id}-wrong" } } }`),
			changes: { one: { cover: 'new' } },
		},
		{
			name: 'upsert which creates a row in an empty relation',
			mutation: id => article(`${id}-empty`, `cover: { upsert: { update: { title: "${id}-wrong" }, create: { title: "${id}-new" } } }`),
			changes: { empty: { cover: 'new' } },
		},
		{
			name: 'create a row in an empty relation',
			mutation: id => article(`${id}-empty`, `cover: { create: { title: "${id}-new" } }`),
			changes: { empty: { cover: 'new' } },
		},
		{
			name: 'delete the related row',
			mutation: id => article(`${id}-one`, 'cover: { delete: true }'),
			changes: { one: { cover: null } },
		},
		{
			name: 'delete a row which empties the relation',
			mutation: id => `deleteReviewer(by: { name: "${id}-one" })`,
			changes: { one: { reviewer: null } },
		},
		{
			name: 'delete the row with the relation',
			mutation: id => `deleteArticle(by: { slug: "${id}-one" })`,
			changes: { one: undefined },
		},
		{
			name: 'create a row with the relation',
			mutation: id =>
				`createArticle(data: { slug: "${id}-new", category: { connect: { name: "${id}-b" } }, cover: { create: { title: "${id}-new" } } })`,
			changes: { new: { title: null, category: 'b', cover: 'new', reviewer: null } },
		},
		{
			name: 'create a row from the other side',
			mutation: id => `updateCategory(by: { name: "${id}-b" }, data: { articles: [{ create: { slug: "${id}-new" } }] })`,
			changes: { new: { title: null, category: 'b', cover: null, reviewer: null } },
		},
		{
			name: 'set from the other side with the rows it already has',
			mutation: id =>
				`updateCategory(by: { name: "${id}-a" }, data: { articles: [{ set: [
					{ update: { by: { slug: "${id}-one" }, data: { title: "new" } } }, { connect: { slug: "${id}-two" } }, { connect: { slug: "${id}-empty" } }
				] }] })`,
			changes: { one: { title: 'new' } },
		},
	])
})

describe('another rule of the role adds the right to exchange the row', () => {
	const reviewer = (id: string, name: string) => article(`${id}-${name}`, `reviewer: { connect: { name: "${id}-free" } }`)
	testAllowed([
		{
			name: 'connect where its condition holds',
			rows: { state: 'draft' },
			mutation: id => reviewer(id, 'one'),
			changes: { one: { reviewer: 'free' } },
		},
		{
			name: 'disconnect where its condition holds',
			rows: { state: 'draft' },
			mutation: id => article(`${id}-one`, 'reviewer: { disconnect: true }'),
			changes: { one: { reviewer: null } },
		},
		{
			name: 'editing the row does not need its condition',
			mutation: id => article(`${id}-one`, `reviewer: { update: { name: "${id}-new" } }`),
			changes: { one: { reviewer: 'new' } },
		},
	])
	testRefused([
		{ name: 'connect where its condition does not hold', mutation: id => reviewer(id, 'one') },
		{ name: 'connect to an empty relation where its condition does not hold', mutation: id => reviewer(id, 'empty') },
		{ name: 'disconnect where its condition does not hold', mutation: id => article(`${id}-one`, 'reviewer: { disconnect: true }') },
		{
			name: 'connect in a write after which its condition does not hold',
			rows: { state: 'draft' },
			mutation: id => article(`${id}-one`, `state: "final", reviewer: { connect: { name: "${id}-free" } }`),
		},
	])
})

describe('several roles', () => {
	const move = (id: string, category: string) => article(`${id}-one`, `category: { connect: { name: "${id}-${category}" } }`)
	testAllowed([
		{
			name: 'a role without `link` in its rule may exchange the row',
			rows: { owner: 'planner' },
			roles: 'planner',
			mutation: id => move(id, 'planned'),
			changes: { one: { category: 'planned' } },
		},
		{
			name: 'so may both roles on the rows of that role',
			rows: { owner: 'planner' },
			roles: 'editor,planner',
			mutation: id => move(id, 'planned'),
			changes: { one: { category: 'planned' } },
		},
	])
	testRefused([
		{ name: 'but not on the rows of the other role', roles: 'editor,planner', mutation: id => move(id, 'b') },
		{ name: 'nor from one role to the other', roles: 'editor,planner', mutation: id => move(id, 'planned') },
	])
})

describe('a rule with `through`', () => {
	const overCategory = (id: string, data: string) =>
		`updateCategory(by: { name: "${id}-a" }, data: { articles: [{ update: { by: { slug: "${id}-one" }, data: { ${data} } } }] })`
	testAllowed([
		{
			name: 'its `link` applies over a relation',
			roles: 'nested',
			mutation: id => overCategory(id, `cover: { connect: { title: "${id}-free" } }`),
			changes: { one: { cover: 'free' } },
		},
		{
			name: 'without `link` it allows to edit the related row over a row the role may update',
			roles: 'visitor',
			rows: { owner: 'visitor' },
			mutation: id => overCategory(id, `cover: { update: { title: "${id}-new" } }`),
			changes: { one: { cover: 'new' } },
		},
	])
	testRefused([
		{
			name: 'it does not apply over a row the role may not update',
			roles: 'visitor',
			mutation: id => overCategory(id, `cover: { update: { title: "${id}-new" } }`),
		},
		{
			name: 'its `link` does not apply to a mutation of its own',
			roles: 'nested',
			mutation: id => article(`${id}-one`, `cover: { connect: { title: "${id}-free" } }`),
		},
		{
			name: 'its `update` does not apply to a mutation of its own',
			roles: 'nested',
			mutation: id => article(`${id}-one`, `category: { connect: { name: "${id}-a" } }, title: "new"`),
		},
		{
			name: 'it does not give the right to exchange the row it does not list',
			roles: 'nested',
			mutation: id => `updateCategory(by: { name: "${id}-b" }, data: { articles: [{ connect: { slug: "${id}-one" } }] })`,
			message: '"connect" can not exchange the row of Article.category',
		},
		{
			name: 'nor to a row nobody may point elsewhere',
			mutation: id => `updateCategory(by: { name: "${id}-b" }, data: { logs: [{ connect: { text: "${id}" } }] })`,
			message: '"connect" can not exchange the row of Log.category',
		},
	])
})

describe('a role that may not read the relation', () => {
	// The answer must not tell where the relation points.
	testRefused([
		{
			name: 'connect to another row',
			roles: 'blind',
			mutation: id => article(`${id}-one`, `category: { connect: { name: "${id}-b" } }`),
			message: '"connect" can not exchange the row of Article.category',
		},
		{
			name: 'connect the row it already has',
			roles: 'blind',
			mutation: id => article(`${id}-one`, `category: { connect: { name: "${id}-a" } }`),
			message: '"connect" can not exchange the row of Article.category',
		},
		{
			name: 'create a row in an empty relation',
			roles: 'blind',
			mutation: id => article(`${id}-empty`, `cover: { create: { title: "${id}-new" } }`),
			message: '"create" can not exchange the row of Article.cover',
		},
	])
	testAllowed([
		{
			name: 'edit the related row',
			roles: 'blind',
			mutation: id => article(`${id}-one`, `cover: { update: { title: "${id}-new" } }`),
			changes: { one: { cover: 'new' } },
		},
	])
})

namespace HiddenModel {
	export const blind = acl.createRole('blind')
	export const mixed = acl.createRole('mixed')
	export const outside = acl.createRole('outside')

	@acl.allow([blind, mixed], { read: true, create: true })
	@acl.allow(blind, { update: ['name'] })
	@acl.allow(outside, { read: true, update: true })
	@acl.allow(mixed, { when: { name: { eq: 'nobody' } }, update: true })
	export class Category {
		name = def.stringColumn().notNull().unique()
		articles = def.oneHasMany(Article, 'category')
	}

	@acl.allow(blind, { read: ['slug'] })
	@acl.allow(blind, { when: { state: { eq: 'open' } }, update: ['category', 'cover', 'orphan', 'strict'], link: [] })
	@acl.allow(outside, { through: true, read: true })
	@acl.allow(outside, { when: { state: { eq: 'open' } }, update: ['category'], link: [] })
	@acl.allow(mixed, { read: true })
	@acl.allow(mixed, { when: { state: { eq: 'open' } }, update: ['title', 'note'] })
	@acl.allow(mixed, { through: true, update: ['title'] })
	@acl.allow(mixed, { update: ['category', 'cover'], link: [] })
	export class Article {
		slug = def.stringColumn().notNull().unique()
		state = def.stringColumn()
		title = def.stringColumn()
		note = def.stringColumn()
		category = def.manyHasOne(Category, 'articles')
		cover = def.oneHasOne(Cover, 'article')
		orphan = def.oneHasOne(Orphan, 'article').removeOrphan()
		strict = def.oneHasOne(Strict, 'article')
	}

	@acl.allow(blind, { read: ['name'], create: true, update: ['name'], delete: true })
	@acl.allow(mixed, { read: true, update: true })
	export class Cover {
		name = def.stringColumn().notNull().unique()
		article = def.oneHasOneInverse(Article, 'cover')
	}

	@acl.allow(blind, { read: ['name'], create: true, update: ['name'], delete: true })
	export class Orphan {
		name = def.stringColumn().notNull().unique()
		article = def.oneHasOneInverse(Article, 'orphan')
	}

	@acl.allow(blind, { read: ['name'], create: true, update: ['name'] })
	export class Strict {
		name = def.stringColumn().notNull().unique()
		article = def.oneHasOneInverse(Article, 'strict').notNull()
	}
}

describe('relations of a role with other conditions', () => {
	let tester: Awaited<ReturnType<typeof createTester>>
	const tokens: Record<string, string> = {}

	beforeAll(async () => {
		tester = await createTester(createSchema(HiddenModel))
		for (const role of ['blind', 'mixed', 'outside']) {
			const response = await tester(
				`mutation($project: String!, $role: String!) {
					createApiKey(projectSlug: $project, memberships: [{ role: $role, variables: [] }], description: "test") { ok result { apiKey { token } } }
				}`,
				{ path: '/tenant', variables: { project: tester.projectSlug, role } },
			).expect(200)
			tokens[role] = response.body.data.createApiKey.result.apiKey.token
		}
	})

	const createRows = async (state: string): Promise<string> => {
		const id = `h${counter++}`
		const response = await tester(`mutation {
			createCategory(data: { name: "${id}-free" }) { ok }
			createCover(data: { name: "${id}-free" }) { ok }
			createOrphan(data: { name: "${id}-free" }) { ok }
			empty: createArticle(data: { slug: "${id}-empty", state: "${state}" }) { ok }
			${
			['one', 'two'].map(it =>
				`${it}: createArticle(data: {
					slug: "${id}-${it}", state: "${state}",
					${['category', 'cover', 'orphan', 'strict'].map(relation => `${relation}: { create: { name: "${id}-${it}" } }`).join(', ')}
				}) { ok }`
			).join('\n')
		}
		}`).expect(200)
		expect(Object.values<{ ok: boolean }>(response.body.data).every(it => it.ok)).toBe(true)
		return id
	}

	const getRows = async (id: string): Promise<unknown> => {
		const names = ['Category', 'Cover', 'Orphan', 'Strict'].map(it =>
			`list${it}(filter: { name: { startsWith: "${id}-" } }, orderBy: { name: asc }) { name }`
		)
		const response = await tester(`query {
			listArticle(filter: { slug: { startsWith: "${id}-" } }, orderBy: { slug: asc }) {
				slug title note category { name } cover { name } orphan { name } strict { name }
			}
			${names.join('\n')}
		}`).expect(200)
		return response.body.data
	}

	const run = async (role: string, mutation: string): Promise<{ ok: boolean; message: string | null }> => {
		const response = await tester(`mutation { result: ${mutation} { ok errorMessage } }`, { authorizationToken: tokens[role] }).expect(200)
		expect(response.body.errors).toBeUndefined()
		return { ok: response.body.data.result.ok, message: response.body.data.result.errorMessage }
	}

	describe('the answer does not tell where a hidden relation points', () => {
		const connects = (relation: string, other = '') =>
			['one', 'two', 'free', 'missing'].map(name => ({ article: 'one', input: `${relation}: { connect: { name: "$-${name}" }${other} }` }))
		const onArticles = (input: string) => ['one', 'empty'].map(article => ({ article, input }))
		const create = 'create: { name: "$-new" }'

		test.each([
			{ name: 'connect of a many-has-one', writes: connects('category') },
			{ name: 'connect of a one-has-one', writes: connects('cover') },
			{ name: 'connect of a relation that removes its orphan', writes: connects('orphan') },
			{ name: 'connect next to another operation with a null', writes: connects('category', ', update: null') },
			{ name: 'connect of a one-has-one next to another operation with a null', writes: connects('cover', ', upsert: null, delete: null') },
			{
				name: 'connectOrCreate',
				writes: ['one', 'two', 'free', 'missing'].map(name => ({
					article: 'one',
					input: `cover: { connectOrCreate: { connect: { name: "$-${name}" }, ${create} } }`,
				})),
			},
			{ name: 'create', writes: onArticles(`cover: { ${create} }`) },
			{ name: 'create next to another operation with a null', writes: onArticles(`cover: { ${create}, delete: null }`) },
			{ name: 'create of a row that requires the relation', writes: onArticles(`strict: { ${create} }`) },
			{ name: 'upsert of a row the rule does not hold for', state: 'closed', writes: onArticles(`cover: { upsert: { update: {}, ${create} } }`) },
		])('$name', async ({ writes, state = 'open' }) => {
			const id = await createRows(state)
			const before = await getRows(id)
			const answers: unknown[] = []
			for (const { article, input } of writes) {
				const answer = await run('blind', `updateArticle(by: { slug: "${id}-${article}" }, data: { ${input.replaceAll('$', id)} })`)
				expect(answer.ok).toBe(false)
				answers.push(answer.message?.replaceAll(`${id}-${article}`, 'slug'))
			}
			expect(new Set(answers).size, JSON.stringify(answers)).toBe(1)
			expect(await getRows(id)).toEqual(before)
		})
	})

	describe('the answer does not tell that a row exists which the role reads only over a relation', () => {
		test.each([
			{
				name: 'connect',
				mutation: (id: string, article: string) =>
					`updateArticle(by: { slug: "${id}-${article}" }, data: { category: { connect: { name: "${id}-free" } } })`,
			},
			{
				name: 'connect from the other side',
				mutation: (id: string, article: string) =>
					`updateCategory(by: { name: "${id}-free" }, data: { articles: [{ connect: { slug: "${id}-${article}" } }] })`,
			},
		])('$name', async ({ mutation }) => {
			const id = await createRows('closed')
			const existing = await run('outside', mutation(id, 'one'))
			const missing = await run('outside', mutation(id, 'missing'))
			expect(existing.ok).toBe(false)
			expect(existing.message).toContain('"connect" can not exchange the row of Article.category')
			expect({ ...existing, message: existing.message?.replaceAll(`${id}-one`, `${id}-missing`) }).toEqual(missing)
		})
	})

	describe('a write over a row the role may not update', () => {
		const overCategory = (id: string, data: string) =>
			`updateCategory(by: { name: "${id}-one" }, data: { articles: [{ update: { by: { slug: "${id}-one" }, data: { ${data} } } }] })`

		test('columns do not depend on rules with `link`', async () => {
			const id = await createRows('open')
			expect(await run('mixed', overCategory(id, 'title: "new", note: "new"'))).toEqual({ ok: true, message: null })
		})

		test('a relation in the same write does not hide a column allowed only over a relation', async () => {
			const id = await createRows('closed')
			const before = await getRows(id)
			const { ok } = await run('mixed', overCategory(id, `title: "new", cover: { connect: { name: "${id}-one" } }`))
			expect(ok).toBe(false)
			expect(await getRows(id)).toEqual(before)
		})
	})
})
