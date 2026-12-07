import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { Client, Connection, QueryAbortedError } from '../../../src'

const databaseUrl = process.env.TEST_DATABASE_URL
const databaseTest = test.skipIf(!databaseUrl)

function createConnection() {
	if (!databaseUrl) {
		throw new Error('Set TEST_DATABASE_URL to a local PostgreSQL database')
	}
	const url = new URL(databaseUrl)
	return Connection.create({
		host: url.hostname,
		port: Number(url.port || 5432),
		user: decodeURIComponent(url.username),
		password: decodeURIComponent(url.password),
		database: url.pathname.slice(1),
		pool: { maxConnections: 3 },
	}, error => {
		throw error
	})
}

const runningStatements = async (base: Client, marker: string): Promise<number> => {
	const activity = await base.query<{ count: number }>(
		"SELECT count(*)::int AS count FROM pg_stat_activity WHERE state = 'active' AND query LIKE ? AND pid <> pg_backend_pid()",
		[`%${marker}%`],
	)
	return activity.rows[0].count
}

const waitForRunningStatements = async (base: Client, marker: string, expected: number, timeoutMs: number): Promise<number> => {
	const deadline = Date.now() + timeoutMs
	let running = await runningStatements(base, marker)
	while (running !== expected && Date.now() < deadline) {
		await new Promise(resolve => setTimeout(resolve, 20))
		running = await runningStatements(base, marker)
	}
	return running
}

databaseTest('an abort cancels the running statement on the server and the pool serves the next query', async () => {
	const connection = createConnection()
	try {
		const base = connection.createClient('public', {})
		const controller = new AbortController()
		const marker = `query_abort_${randomUUID().replaceAll('-', '')}`
		const sleeping = base.withAbortSignal(controller.signal).query(`SELECT pg_sleep(30) AS ${marker}`)
		const outcome = sleeping.then(() => undefined, (error: unknown) => error)
		expect(await waitForRunningStatements(base, marker, 1, 2000)).toBe(1)

		const abortedAt = Date.now()
		controller.abort(new Error('client went away'))
		expect(await outcome).toBeInstanceOf(QueryAbortedError)
		expect(await waitForRunningStatements(base, marker, 0, 1000)).toBe(0)
		expect(Date.now() - abortedAt).toBeLessThan(1000)
		expect(connection.getPoolStatus().active).toBe(0)

		expect((await base.query('SELECT 42 AS value')).rows).toEqual([{ value: 42 }])
	} finally {
		await connection.end()
	}
})

databaseTest('an abort rolls back the transaction of the request, also inside a savepoint', async () => {
	const connection = createConnection()
	const base = connection.createClient('public', {})
	const table = `query_abort_${randomUUID().replaceAll('-', '')}`
	try {
		await base.query(`CREATE TABLE "${table}" (value integer)`)
		const controller = new AbortController()
		const transaction = base.withAbortSignal(controller.signal).transaction(async transaction => {
			await transaction.query(`INSERT INTO "${table}" VALUES (42)`)
			await transaction.transaction(savepoint => savepoint.query(`SELECT pg_sleep(30) AS "${table}_sleep"`))
		})
		const outcome = transaction.then(() => undefined, (error: unknown) => error)
		expect(await waitForRunningStatements(base, `${table}_sleep`, 1, 2000)).toBe(1)
		controller.abort()
		expect(await outcome).toBeInstanceOf(QueryAbortedError)
		expect(await waitForRunningStatements(base, `${table}_sleep`, 0, 1000)).toBe(0)
		expect((await base.query(`SELECT * FROM "${table}"`)).rows).toEqual([])
	} finally {
		try {
			await base.query(`DROP TABLE IF EXISTS "${table}"`)
		} finally {
			await connection.end()
		}
	}
})

databaseTest('an aborted client refuses further queries and leaves other clients alone', async () => {
	const connection = createConnection()
	try {
		const base = connection.createClient('public', {})
		const controller = new AbortController()
		const aborted = base.withAbortSignal(controller.signal)
		const healthy = base.withAbortSignal(new AbortController().signal)
		expect((await aborted.query('SELECT 1 AS value')).rows).toEqual([{ value: 1 }])
		controller.abort()
		await expect(aborted.query('SELECT 1 AS value')).rejects.toBeInstanceOf(QueryAbortedError)
		await expect(aborted.transaction(transaction => transaction.query('SELECT 1 AS value'))).rejects.toBeInstanceOf(QueryAbortedError)
		await expect(aborted.forSchema('public').query('SELECT 1 AS value')).rejects.toBeInstanceOf(QueryAbortedError)
		expect((await healthy.query('SELECT 2 AS value')).rows).toEqual([{ value: 2 }])
		expect(connection.getPoolStatus().active).toBe(0)
	} finally {
		await connection.end()
	}
})

databaseTest('an abort after the last statement prevents the commit', async () => {
	const connection = createConnection()
	const base = connection.createClient('public', {})
	const table = `query_abort_${randomUUID().replaceAll('-', '')}`
	try {
		await base.query(`CREATE TABLE "${table}" (value integer)`)
		const controller = new AbortController()
		await expect(
			base.withAbortSignal(controller.signal).transaction(async transaction => {
				await transaction.query(`INSERT INTO "${table}" VALUES (42)`)
				controller.abort()
			}),
		).rejects.toBeInstanceOf(QueryAbortedError)
		expect((await base.query(`SELECT * FROM "${table}"`)).rows).toEqual([])
	} finally {
		try {
			await base.query(`DROP TABLE IF EXISTS "${table}"`)
		} finally {
			await connection.end()
		}
	}
})

databaseTest('a connection ended by an abort is not returned to the pool, even when the caller swallows the abort', async () => {
	const connection = createConnection()
	try {
		const base = connection.createClient('public', {})
		const controller = new AbortController()
		const marker = `query_abort_${randomUUID().replaceAll('-', '')}`
		const swallowed = base.withAbortSignal(controller.signal).scope(async client => {
			const sleeping = client.query(`SELECT pg_sleep(30) AS ${marker}`).then(() => undefined, (error: unknown) => error)
			expect(await waitForRunningStatements(base, marker, 1, 2000)).toBe(1)
			controller.abort()
			return await sleeping
		})
		expect(await swallowed).toBeInstanceOf(QueryAbortedError)
		// With a pool of three, each of these would hit the ended connection if it went back to the pool.
		for (let i = 0; i < 4; i++) {
			expect((await base.query('SELECT 42 AS value')).rows).toEqual([{ value: 42 }])
		}
	} finally {
		await connection.end()
	}
})

databaseTest('an abort while COMMIT waits behind another scope of the transaction prevents the commit', async () => {
	const connection = createConnection()
	const base = connection.createClient('public', {})
	const table = `query_abort_${randomUUID().replaceAll('-', '')}`
	try {
		await base.query(`CREATE TABLE "${table}" (value integer)`)
		const controller = new AbortController()
		let releaseScope = () => {}
		await expect(
			base.withAbortSignal(controller.signal).transaction(async transaction => {
				await transaction.query(`INSERT INTO "${table}" VALUES (42)`)
				// Holds the transaction's connection without a running statement, so COMMIT queues behind it.
				void transaction.scope(() => new Promise<void>(resolve => (releaseScope = resolve)))
				setTimeout(() => {
					controller.abort()
					releaseScope()
				}, 50)
			}),
		).rejects.toBeInstanceOf(QueryAbortedError)
		expect((await base.query(`SELECT * FROM "${table}"`)).rows).toEqual([])
	} finally {
		try {
			await base.query(`DROP TABLE IF EXISTS "${table}"`)
		} finally {
			await connection.end()
		}
	}
})
