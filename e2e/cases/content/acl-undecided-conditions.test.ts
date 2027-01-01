import { beforeAll, expect, test } from 'bun:test'
import { createTester } from '../../src/tester.js'
import { AclDefinition as acl, createSchema, SchemaDefinition as def } from '@contember/schema-definition'

// A permission that evaluates to NULL denies, and an empty condition such as `{ status: {} }` neither allows nor denies.
// No filter and no order of the user may turn either of them into a permission that holds.

namespace UndecidedConditionsModel {
	export const reader = acl.createRole('reader')
	export const statusVariable = acl.createConditionVariable('status', reader)

	const draft = { status: { eq: 'draft' } }
	const notDraftOrSpecialDraft = { or: [{ not: draft }, { and: [draft, { kind: { eq: 'special' } }] }] }

	@acl.allow(reader, { read: ['slug', 'kind'] })
	@acl.allow(reader, { read: ['secret'], when: notDraftOrSpecialDraft })
	export class Task {
		slug = def.stringColumn().notNull().unique()
		status = def.stringColumn()
		kind = def.stringColumn()
		secret = def.stringColumn()
	}

	@acl.allow(reader, { read: true, when: notDraftOrSpecialDraft })
	export class Section {
		name = def.stringColumn().notNull().unique()
		status = def.stringColumn()
		kind = def.stringColumn()
		articles = def.oneHasMany(Article, 'section')
	}

	@acl.allow(reader, { read: true, when: { section: { kind: { eq: 'special' } } } })
	export class Article {
		slug = def.stringColumn().notNull().unique()
		section = def.manyHasOne(Section, 'articles')
	}

	@acl.allow(reader, {
		read: true,
		when: { or: [{ status: { eq: 'open' } }, { and: [{ kind: { eq: 'special' } }, { not: { status: { eq: 'open' } } }] }] },
	})
	export class Entry {
		slug = def.stringColumn().notNull().unique()
		status = def.stringColumn()
		kind = def.stringColumn()
	}

	@acl.allow(reader, { read: true, when: { or: [{ status: {} }, { owner: { eq: 'me' } }] } })
	export class Document {
		slug = def.stringColumn().notNull().unique()
		status = def.stringColumn()
		owner = def.stringColumn()
	}

	@acl.allow(reader, { read: ['secret'], when: { status: statusVariable } })
	@acl.allow(reader, { read: ['slug', 'status'], when: { status: { eq: 'open' } } })
	export class Report {
		slug = def.stringColumn().notNull().unique()
		status = def.stringColumn()
		secret = def.stringColumn()
	}

	@acl.allow(reader, { read: ['slug', 'status'] })
	@acl.allow(reader, { read: ['secret'], when: { not: { status: { eq: 'open' }, kind: statusVariable } } })
	export class Letter {
		slug = def.stringColumn().notNull().unique()
		status = def.stringColumn()
		kind = def.stringColumn()
		secret = def.stringColumn()
	}

	@acl.allow(reader, { read: true, when: { status: { eq: 'open' } } })
	export class Contract {
		slug = def.stringColumn().notNull().unique()
		status = def.stringColumn()
		terms = def.oneHasOne(Terms, 'contract')
	}

	@acl.allow(reader, { read: true, when: { or: [{ not: { contract: { status: { eq: 'open' } } } }, { kind: {} }] } })
	export class Terms {
		kind = def.stringColumn()
		secret = def.stringColumn()
		contract = def.oneHasOneInverse(Contract, 'terms')
	}

	@acl.allow(reader, { read: true, when: { not: { score: { gte: 10, lte: 20 }, kind: statusVariable } } })
	export class Test {
		slug = def.stringColumn().notNull().unique()
		score = def.intColumn()
		kind = def.stringColumn()
	}

	@acl.allow(reader, { read: true, when: { detail: { status: { eq: 'open' } } } })
	export class Parcel {
		slug = def.stringColumn().notNull().unique()
		detail = def.manyHasOne(Detail)
	}

	@acl.allow(reader, { read: ['status'], when: { kind: { isNull: false } } })
	@acl.allow(reader, { read: ['secret'], when: { or: [{ not: { status: { eq: 'open' } } }, { kind: {} }] } })
	export class Detail {
		status = def.stringColumn()
		kind = def.stringColumn()
		secret = def.stringColumn()
	}
}

let read: (query: string) => Promise<unknown>

beforeAll(async () => {
	const tester = await createTester(createSchema(UndecidedConditionsModel))
	const email = `reader-${Date.now()}@example.com`
	const identityId = await tester.tenant.signUp(email)
	const authorizationToken = await tester.tenant.signIn(email)
	await tester.tenant.addProjectMember(identityId, tester.projectSlug, { role: 'reader', variables: [{ name: 'status', values: ['{}'] }] })

	const response = await tester(`mutation {
		transaction {
			task: createTask(data: { slug: "a", kind: "special", secret: "x" }) { ok }
			a: createArticle(data: { slug: "a", section: { create: { name: "s3", kind: "special" } } }) { ok }
			b: createArticle(data: { slug: "b", section: { create: { name: "s1", kind: "special" } } }) { ok }
			c: createArticle(data: { slug: "c", section: { create: { name: "s2", kind: "special" } } }) { ok }
			entry: createEntry(data: { slug: "a", kind: "special" }) { ok }
			mine: createDocument(data: { slug: "mine", status: "x", owner: "me" }) { ok }
			other: createDocument(data: { slug: "other", status: "x", owner: "other" }) { ok }
			open: createReport(data: { slug: "open", status: "open", secret: "o" }) { ok }
			draft: createReport(data: { slug: "draft", status: "draft", secret: "x" }) { ok }
			letter: createLetter(data: { slug: "a", status: "open", kind: "k", secret: "x" }) { ok }
			contract: createContract(data: { slug: "a", status: "open", terms: { create: { kind: "k", secret: "x" } } }) { ok }
			low: createTest(data: { slug: "low", score: 1, kind: "k" }) { ok }
			middle: createTest(data: { slug: "middle", score: 15, kind: "k" }) { ok }
			parcel: createParcel(data: { slug: "a", detail: { create: { status: "open", kind: "k", secret: "x" } } }) { ok }
			ok
		}
	}`).expect(200)
	expect(response.body.data.transaction.ok).toBe(true)

	read = async query => {
		const response = await tester(`query { result: ${query} }`, { authorizationToken }).expect(200)
		expect(response.body.errors).toBeUndefined()
		return response.body.data.result
	}
})

test('a filter that proves one branch does not open a permission that is NULL', async () => {
	expect(await read('listTask { slug secret }')).toEqual([{ slug: 'a', secret: null }])
	expect(await read('listTask(filter: { kind: { eq: "special" }, secret: { startsWith: "x" } }) { slug }')).toEqual([])
})

test('neither filter nor order follows a relation whose permission is NULL', async () => {
	const all = [{ slug: 'a' }, { slug: 'b' }, { slug: 'c' }]
	expect(await read('listArticle(orderBy: [{ slug: asc }]) { section { name } }')).toEqual([{ section: null }, { section: null }, { section: null }])
	expect(await read('listArticle(orderBy: [{ section: { name: asc } }, { slug: asc }]) { slug }')).toEqual(all)
	expect(await read('listArticle(filter: { section: { name: { eq: "s1" } } }) { slug }')).toEqual([])
})

test('a permission whose branches are both NULL denies the row', async () => {
	expect(await read('listEntry { slug }')).toEqual([])
})

test('an empty condition in a filter does not satisfy the same one in a permission', async () => {
	const mine = [{ slug: 'mine' }]
	expect(await read('listDocument { slug }')).toEqual(mine)
	expect(await read('listDocument(filter: { status: {} }) { slug }')).toEqual(mine)
	expect(await read('listDocument(filter: { and: [{ status: {} }, { slug: { isNull: false } }] }) { slug }')).toEqual(mine)
	expect(await read('listDocument(filter: { or: [] }) { slug }')).toEqual(mine)
})

test('an empty condition in a filter does not satisfy the same one in a variable', async () => {
	const open = [{ slug: 'open' }]
	expect(await read('listReport { slug }')).toEqual(open)
	expect(await read('listReport(filter: { status: {} }) { slug }')).toEqual(open)
	expect(await read('listReport(filter: { status: {}, secret: { startsWith: "x" } }) { slug }')).toEqual([])
})

test('a permission with an empty condition stays closed when its other branch is disproved', async () => {
	expect(await read('listParcel { slug detail { secret } }')).toEqual([{ slug: 'a', detail: { secret: null } }])
	expect(await read('listParcel(filter: { detail: { secret: { startsWith: "x" } } }) { slug }')).toEqual([])
})

test('a negated permission with an empty condition stays closed when its other part is proved', async () => {
	expect(await read('listLetter { slug secret }')).toEqual([{ slug: 'a', secret: null }])
	expect(await read('listLetter(filter: { status: { eq: "open" }, secret: { startsWith: "x" } }) { slug }')).toEqual([])
	expect(await read('listTerms { secret }')).toEqual([])
	expect(await read('listContract { slug terms { secret } }')).toEqual([{ slug: 'a', terms: null }])
	expect(await read('listContract(filter: { terms: { secret: { startsWith: "x" } } }) { slug }')).toEqual([])
})

test('a range next to an empty condition below a negation is evaluated', async () => {
	expect(await read('listTest { slug }')).toEqual([{ slug: 'low' }])
	expect(await read('listTest(filter: { not: { score: { gte: 0, lte: 5 }, kind: {} } }) { slug }')).toEqual([])
})
