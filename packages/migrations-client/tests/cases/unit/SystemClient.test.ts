import { expect, test } from 'bun:test'
import { GraphQlClient, GraphQlClientError } from '@contember/graphql-client'
import { SystemClient } from '../../../src/index.js'

const clientAnswering = (body: unknown, status = 200) =>
	new SystemClient(new GraphQlClient({ url: 'http://system.test', fetcher: async () => new Response(JSON.stringify(body), { status }) }))

test('reads whether the server has a schema state', async () => {
	expect(await clientAnswering({ data: { hasSchemaState: true } }).hasSchemaState()).toBe(true)
	expect(await clientAnswering({ data: { hasSchemaState: false } }).hasSchemaState()).toBe(false)
})

test('an engine without the field has no known schema state', async () => {
	const body = { errors: [{ message: 'Cannot query field "hasSchemaState" on type "Query". Did you mean "schema"?' }] }
	expect(await clientAnswering(body, 400).hasSchemaState()).toBe(false)
})

test('any other failure of the question is not an answer', async () => {
	await expect(clientAnswering({ errors: [{ message: 'Forbidden' }] }, 403).hasSchemaState()).rejects.toBeInstanceOf(GraphQlClientError)
	await expect(clientAnswering({ errors: [{ message: 'Other' }] }, 400).hasSchemaState()).rejects.toBeInstanceOf(GraphQlClientError)
})
