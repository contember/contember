import { expect, test } from 'bun:test'
import { c, createSchema } from '@contember/schema-definition'
import { apiRequest, createTester, rootToken } from '../../src/tester.js'

namespace GetOperationModel {
	export class Article {
		title = c.stringColumn()
	}
}

test('Content API answers a GET mutation with 405 without executing it, and still executes a GET query', async () => {
	const tester = await createTester(createSchema(GetOperationModel))
	const get = (query: string) =>
		apiRequest('GET', `/content/${tester.projectSlug}/live?${new URLSearchParams({ query })}`).set('Authorization', `Bearer ${rootToken}`)

	const mutation = await get('mutation { createArticle(data: { title: "From GET" }) { ok } }')
		.expect(405)
		.expect('Allow', 'POST')
	expect(mutation.body).toEqual({ errors: [{ message: 'Can only perform a mutation operation from a POST request.' }] })

	const query = await get('query { listArticle { title } }').expect(200)
	expect(query.body.data).toEqual({ listArticle: [] })
})
