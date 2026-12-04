import { expect, test } from 'bun:test'
import { apiRequest } from '../src/tester.js'

test('serves the management panel shell', async () => {
	const response = await apiRequest('GET', '/panel')
		.expect(200)
		.expect('Content-Type', /text\/html/)

	expect(response.text).toContain('<base href="/panel/">')
	expect(response.text).toContain('"apiBaseUrl":"/panel/api"')
	expect(response.text).not.toContain('__CONTEMBER_PANEL_')
})

test('serves the shell for a client-side route', async () => {
	await apiRequest('GET', '/panel/p/some-project/members')
		.expect(200)
		.expect('Content-Type', /text\/html/)
})

test('serves the assets the shell references', async () => {
	const shell = await apiRequest('GET', '/panel').expect(200)
	const src = shell.text.match(/<script type="module" [^>]*src="\.\/([^"]+)"/)?.[1]
	expect(src).toBeDefined()

	await apiRequest('GET', `/panel/${src}`)
		.expect(200)
		.expect('Content-Type', /javascript/)
		.expect('Cache-Control', 'public, max-age=31536000, immutable')
})

test('rejects a write to the panel', async () => {
	await apiRequest('POST', '/panel')
		.expect(405)
})
