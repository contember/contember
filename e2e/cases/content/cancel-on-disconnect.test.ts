import { expect, test } from 'bun:test'
import { fetch } from 'bun'
import { apiUrl, createTester, gql, rootToken } from '../../src/tester'
import { c, createSchema } from '@contember/schema-definition'

namespace CancelOnDisconnectModel {
	@c.View(`SELECT 'a1767dd9-2e5c-44da-a6be-07bb46b8e275'::uuid AS id, 'foo' AS value FROM (VALUES (pg_sleep(60))) t`)
	export class DisconnectSleep {
		value = c.stringColumn()
	}

	// Watches the statement through the engine itself, so the test needs no database access of its own.
	// md5()::uuid rather than gen_random_uuid(), which PostgreSQL 12 lacks.
	@c.View(`
		SELECT md5(pid::text)::uuid AS id, pid AS backend
		FROM pg_stat_activity
		WHERE datname = current_database() AND state = 'active' AND pid <> pg_backend_pid() AND query LIKE '%disconnect_sleep%'
	`)
	export class DisconnectActivity {
		backend = c.intColumn()
	}
}

test('Content API: a client disconnect cancels the running statement', async () => {
	const tester = await createTester(createSchema(CancelOnDisconnectModel))
	const runningStatements = async (): Promise<number> => {
		const response = await tester(gql`
			query {
				listDisconnectActivity {
					backend
				}
			}
		`).expect(200)
		return response.body.data.listDisconnectActivity.length
	}
	const waitFor = async (condition: (running: number) => boolean, timeoutMs: number): Promise<number> => {
		const deadline = Date.now() + timeoutMs
		let running = await runningStatements()
		while (!condition(running) && Date.now() < deadline) {
			await new Promise(resolve => setTimeout(resolve, 50))
			running = await runningStatements()
		}
		return running
	}

	const client = new AbortController()
	const request = fetch(`${apiUrl}/content/${tester.projectSlug}/live`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${rootToken}` },
		body: JSON.stringify({ query: '{ listDisconnectSleep { value } }' }),
		signal: client.signal,
	}).then(() => 'answered', () => 'aborted')

	expect(await waitFor(running => running > 0, 2000)).toBe(1)
	client.abort()
	expect(await request).toBe('aborted')
	// Well below the engine's statement timeout, which would otherwise end the statement.
	expect(await waitFor(running => running === 0, 1000)).toBe(0)
})
