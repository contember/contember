import { test } from 'bun:test'
import { apiRequest } from '../src/tester.js'

test('show homepage', async () => {
	await apiRequest('GET', '/')
		.expect(200)
		.expect('App is running')
})
