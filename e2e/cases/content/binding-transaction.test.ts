import { expect, test } from 'bun:test'
import { createTester, gql } from '../../src/tester.js'
import { c, createSchema } from '@contember/schema-definition'

/*
 * What the admin data binding relies on when it persists several changes in a single transaction.
 */

namespace Model {
	export class Article {
		slug = c.stringColumn().unique()
		cover = c.manyHasOne(Image)
		detail = c.oneHasOneInverse(Detail, 'article')
		locales = c.oneHasMany(ArticleLocale, 'article')
	}

	export class Image {
		url = c.stringColumn()
		alt = c.stringColumn().default('Untitled')
	}

	export class Detail {
		text = c.stringColumn()
		article = c.oneHasOne(Article, 'detail').notNull()
	}

	@c.Unique('article', 'code')
	export class ArticleLocale {
		code = c.stringColumn()
		title = c.stringColumn()
		article = c.manyHasOne(Article, 'locales')
	}
}

const createArticle = async (data: Record<string, unknown>) => {
	const tester = await createTester(createSchema(Model))
	const created = await tester(
		gql`mutation($data: ArticleCreateInput!) { createArticle(data: $data) { ok node { id } } }`,
		{ variables: { data: { slug: 'hello', ...data } } },
	).expect(200)
	return { tester, id: created.body.data.createArticle.node.id }
}

test('Content API: closing queries of a transaction see what the preceding mutations have written', async () => {
	const { tester, id } = await createArticle({})

	const { body } = await tester(
		gql`mutation($id: UUID!) {
			transaction(options: { deferForeignKeyConstraints: true }) {
				ok
				op_1: updateArticle(by: { id: $id }, data: { cover: { create: { url: "new.png" } } }) {
					ok
					node { cover { url } }
				}
				query {
					op_2: getArticle(by: { id: $id }) {
						slug
						cover { url alt }
					}
					op_3: getArticle(by: { slug: "missing" }) { slug }
				}
			}
		}`,
		{ variables: { id } },
	).expect(200)

	expect(body.data.transaction).toEqual({
		ok: true,
		op_1: { ok: true, node: { cover: { url: 'new.png' } } },
		query: { op_2: { slug: 'hello', cover: { url: 'new.png', alt: 'Untitled' } }, op_3: null },
	})
})

for (
	const { relation, original, replacement } of [
		{ relation: 'cover', original: { url: 'old.png' }, replacement: { url: 'new.png' } },
		{ relation: 'detail', original: { text: 'old' }, replacement: { text: 'new' } },
	]
) {
	test(`Content API: '${relation}' can be deleted and then created in a single transaction`, async () => {
		const { tester, id } = await createArticle({ [relation]: { create: original } })

		const { body } = await tester(
			gql`mutation($id: UUID!, $deletion: ArticleUpdateInput!, $creation: ArticleUpdateInput!) {
				transaction(options: { deferForeignKeyConstraints: true }) {
					ok
					errorMessage
					op_2: updateArticle(by: { id: $id }, data: $deletion) { ok }
					op_1: updateArticle(by: { id: $id }, data: $creation) { ok node { cover { url } detail { text } } }
				}
			}`,
			{ variables: { id, deletion: { [relation]: { delete: true } }, creation: { [relation]: { create: replacement } } } },
		).expect(200)
		expect(body.data.transaction).toEqual({
			ok: true,
			errorMessage: null,
			op_2: { ok: true },
			op_1: { ok: true, node: { cover: null, detail: null, [relation]: replacement } },
		})

		const rows = await tester(gql`query { listImage { url } listDetail { text } }`).expect(200)
		expect([...rows.body.data.listImage, ...rows.body.data.listDetail]).toEqual([replacement])
	})
}

test('Content API: an item of a has-many relation can be deleted and then created in a single update', async () => {
	const { tester, id } = await createArticle({ locales: [{ create: { code: 'en', title: 'Old' } }] })

	const { body } = await tester(
		gql`mutation($by: ArticleLocaleUniqueWhere!, $id: UUID!) {
			updateArticle(by: { id: $id }, data: { locales: [
				{ alias: "a", delete: $by }
				{ alias: "a", create: { code: "en", title: "New" } }
			] }) {
				ok
				errorMessage
				node { locales { code title } }
			}
		}`,
		{ variables: { id, by: { article: { id }, code: 'en' } } },
	).expect(200)

	expect(body.data.updateArticle).toEqual({ ok: true, errorMessage: null, node: { locales: [{ code: 'en', title: 'New' }] } })
})
