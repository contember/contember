import { expect, test } from 'bun:test'
import { createTester, gql } from '../../src/tester.js'
import { c, createSchema } from '@contember/schema-definition'

namespace Model {
	export class Article {
		slug = c.stringColumn().unique()
		cover = c.manyHasOne(Image)
	}

	export class Image {
		url = c.stringColumn()
		alt = c.stringColumn().default('Untitled')
	}
}

// The admin data binding relies on this to load the fields that the response to its mutation lacks.
test('Content API: a query in a transaction sees what the preceding mutations have written', async () => {
	const tester = await createTester(createSchema(Model))

	const created = await tester(gql`mutation { createArticle(data: { slug: "hello" }) { ok node { id } } }`).expect(200)
	const id = created.body.data.createArticle.node.id

	await tester(
		gql`mutation($id: UUID!) {
			transaction(options: { deferForeignKeyConstraints: true }) {
				ok
				op_1: updateArticle(by: { id: $id }, data: { cover: { create: { url: "new.png" } } }) {
					ok
					node { cover { url } }
				}
				op_2: query {
					value: getArticle(by: { id: $id }) {
						slug
						cover { url alt }
					}
				}
			}
		}`,
		{ variables: { id } },
	)
		.expect(200)
		.expect(({ body }) => {
			expect(body.data.transaction).toEqual({
				ok: true,
				op_1: { ok: true, node: { cover: { url: 'new.png' } } },
				op_2: { value: { slug: 'hello', cover: { url: 'new.png', alt: 'Untitled' } } },
			})
		})
})
