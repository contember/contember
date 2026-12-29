import { expect, test } from 'bun:test'
import { createTester, gql } from '../../src/tester.js'
import { c, createSchema } from '@contember/schema-definition'

namespace MutationFilterModel {
	export class Article {
		slug = c.stringColumn().notNull().unique()
		title = c.stringColumn()
		status = c.stringColumn()
		comments = c.oneHasMany(Comment, 'article')
		tags = c.manyHasMany(Tag, 'articles')
	}

	export class Comment {
		article = c.manyHasOne(Article, 'comments')
		body = c.stringColumn()
	}

	export class Tag {
		label = c.stringColumn().notNull().unique()
		articles = c.manyHasManyInverse(Article, 'tags')
	}
}

const createArticleTester = async () => {
	const tester = await createTester(createSchema(MutationFilterModel))
	await tester(gql`mutation {
		createArticle(data: { slug: "a", title: "original", status: "draft" }) { ok }
		createTag(data: { label: "t" }) { ok }
	}`)
		.expect(200)
		.expect(response => {
			expect(response.body.data).toEqual({ createArticle: { ok: true }, createTag: { ok: true } })
		})
	return tester
}

type ArticleTester = Awaited<ReturnType<typeof createArticleTester>>

const readState = async (tester: ArticleTester) => {
	const response = await tester(gql`query {
		listArticle(orderBy: [{ slug: asc }]) { slug title comments { body } tags { label } }
	}`).expect(200)
	return response.body.data.listArticle
}

const untouchedArticle = { slug: 'a', title: 'original', comments: [], tags: [] }

const rejected = { ok: false, errors: [{ type: 'NotFoundOrDenied' }] }

const mismatchingUpdates = {
	'creates over one-has-many': '{ comments: [{ create: { body: "x" } }] }',
	'connects over many-has-many': '{ tags: [{ connect: { label: "t" } }] }',
	'writes a column and a relation': '{ title: "changed", comments: [{ create: { body: "x" } }] }',
}

for (const [name, data] of Object.entries(mismatchingUpdates)) {
	test(`Content API: an update that ${name} is rejected when its filter does not match`, async () => {
		const tester = await createArticleTester()

		await tester(`mutation {
			updateArticle(by: { slug: "a" }, filter: { status: { eq: "published" } }, data: ${data}) { ok errors { type } }
		}`)
			.expect(200)
			.expect(response => {
				expect(response.body.data.updateArticle).toEqual(rejected)
			})

		expect(await readState(tester)).toEqual([untouchedArticle])
	})

	test(`Content API: an upsert that ${name} is rejected when its filter does not match`, async () => {
		const tester = await createArticleTester()

		await tester(`mutation {
			upsertArticle(by: { slug: "a" }, filter: { status: { eq: "published" } }, update: ${data}, create: { slug: "b" }) { ok errors { type } }
		}`)
			.expect(200)
			.expect(response => {
				expect(response.body.data.upsertArticle).toEqual(rejected)
			})

		expect(await readState(tester)).toEqual([untouchedArticle])
	})
}

test('Content API: a rejected relation-only update rolls back the whole transaction', async () => {
	const tester = await createArticleTester()

	await tester(gql`mutation {
		transaction {
			ok
			createArticle(data: { slug: "b" }) { ok }
			updateArticle(by: { slug: "a" }, filter: { status: { eq: "published" } }, data: { comments: [{ create: { body: "x" } }] }) {
				ok
				errors { type }
			}
		}
	}`)
		.expect(200)
		.expect(response => {
			expect(response.body.data.transaction.ok).toBe(false)
			expect(response.body.data.transaction.updateArticle).toEqual(rejected)
		})

	expect(await readState(tester)).toEqual([untouchedArticle])
})

for (const alias of ['ok', 'errorMessage', 'errors', 'validation']) {
	test(`Content API: a rejected update aliased ${alias} rolls back the whole transaction`, async () => {
		const tester = await createArticleTester()

		await tester(`mutation {
			transaction {
				trxOk: ok
				createArticle(data: { slug: "b" }) { ok }
				${alias}: updateArticle(by: { slug: "missing" }, data: { title: "x" }) {
					ok
					errors { type }
				}
			}
		}`)
			.expect(200)
			.expect(response => {
				expect(response.body.data.transaction).toEqual({ trxOk: false, createArticle: { ok: false }, [alias]: rejected })
			})

		expect(await readState(tester)).toEqual([untouchedArticle])
	})
}

test('Content API: a relation-only update is written when its filter matches', async () => {
	const tester = await createArticleTester()

	await tester(gql`mutation {
		updateArticle(by: { slug: "a" }, filter: { status: { eq: "draft" } }, data: { comments: [{ create: { body: "x" } }] }) { ok errors { type } }
	}`)
		.expect(200)
		.expect(response => {
			expect(response.body.data.updateArticle).toEqual({ ok: true, errors: [] })
		})

	expect(await readState(tester)).toEqual([{ ...untouchedArticle, comments: [{ body: 'x' }] }])
})
