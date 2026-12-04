import { expect, test } from 'bun:test'
import { apiUrl, rootToken } from '../../src/tester.js'

// An HTML form can POST these content types cross-site without a CORS preflight. Even with a credential attached
// (a proxy that turns a session cookie into a bearer token), such a request must not execute a GraphQL operation.
const query = 'query { me { id } }'

const post = (contentType: string, body: string) =>
	fetch(apiUrl + '/tenant', {
		method: 'POST',
		headers: { 'Authorization': `Bearer ${rootToken}`, 'Content-Type': contentType },
		body,
	})

test('a JSON request executes', async () => {
	const response = await post('application/json', JSON.stringify({ query }))
	expect(response.status).toBe(200)
	expect((await response.json()).data.me.id).toBeString()
})

for (
	const [contentType, body] of [
		['application/x-www-form-urlencoded', new URLSearchParams({ query }).toString()],
		['text/plain', JSON.stringify({ query })],
		['multipart/form-data; boundary=b', `--b\r\nContent-Disposition: form-data; name="query"\r\n\r\n${query}\r\n--b--\r\n`],
	]
) {
	test(`a ${contentType.split(';')[0]} request is not executed`, async () => {
		const response = await post(contentType, body)
		expect(response.status).toBe(400)
		expect(await response.json()).toEqual({ errors: [{ message: 'Missing request query' }] })
	})
}

test('OIDC back-channel logout still reads its form-encoded logout_token', async () => {
	const logout = (body: string) =>
		fetch(apiUrl + '/oidc/backchannel-logout?provider=nonexistent', {
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body,
		})
	// the token is read, so the lookup of the unknown provider is what fails
	expect((await logout('logout_token=x')).status).toBe(404)
	expect((await logout('other=x')).status).toBe(400)
})
