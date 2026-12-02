import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { Client, Connection, QueryAbortedError, RequestMemoryBudget } from '../../../src/index.js'

const databaseUrl = process.env.MEMORY_TEST_DATABASE_URL
const databaseTest = test.skipIf(!databaseUrl)

function createConnection() {
	if (!databaseUrl) {
		throw new Error('Set MEMORY_TEST_DATABASE_URL to a local PostgreSQL database')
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

		expect((await base.query('SELECT 42 AS value')).rows).toEqual([{ value: 42 }])
	} finally {
		await connection.end()
	}
})

databaseTest('an abort rolls back the transaction of the request, also through a memory budget binding', async () => {
	const connection = createConnection()
	const base = connection.createClient('public', {})
	const table = `query_abort_${randomUUID().replaceAll('-', '')}`
	try {
		await base.query(`CREATE TABLE "${table}" (value integer)`)
		const controller = new AbortController()
		// The Content API binds the abort first and the budget on top of it, without charging.
		const db = base.withAbortSignal(controller.signal)
			.withMemoryBudget(new RequestMemoryBudget({ warnBytes: 512 * 1024, maxBytes: 1024 * 1024 }), { chargeRows: false })
		const transaction = db.transaction(async transaction => {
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
		expect((await healthy.query('SELECT 2 AS value')).rows).toEqual([{ value: 2 }])
		expect(connection.getPoolStatus().active).toBe(0)
	} finally {
		await connection.end()
	}
})

databaseTest('an abort cancels a statement that charges a memory budget', async () => {
	const connection = createConnection()
	try {
		const base = connection.createClient('public', {})
		const controller = new AbortController()
		const marker = `query_abort_${randomUUID().replaceAll('-', '')}`
		// The Content API's selection client: bound to the abort and charging the budget.
		const db = base.withAbortSignal(controller.signal)
			.withMemoryBudget(new RequestMemoryBudget({ warnBytes: 512 * 1024, maxBytes: 1024 * 1024 }), { chargeRows: true })
		const outcome = db.query(`SELECT pg_sleep(30) AS ${marker}`).then(() => undefined, (error: unknown) => error)
		expect(await waitForRunningStatements(base, marker, 1, 2000)).toBe(1)
		controller.abort()
		expect(await outcome).toBeInstanceOf(QueryAbortedError)
		expect(await waitForRunningStatements(base, marker, 0, 1000)).toBe(0)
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
