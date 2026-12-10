import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import crypto from 'node:crypto'
import { Client, Connection, wrapIdentifier } from '@contember/database'
import { createMigrationBuilder } from '@contember/database-migrations'
import { createLogger, NullLoggerHandler } from '@contember/logger'
import { Actions } from '@contember/schema'
import { EventsRepository } from '../../../src/dispatch/EventsRepository.js'
import { EventRow, HandledEvent } from '../../../src/dispatch/types.js'
import { migrationsGroup } from '../../../src/migrations/index.js'

// A dispatcher writes a delivery's outcome after the event may have been stopped through the Actions API.
// The CI job with PostgreSQL runs this directory.
const databaseUrl = process.env.MIGRATION_TEST_DATABASE_URL
const databaseDescribe = describe.skipIf(!databaseUrl)

const connectionConfig = (database: string) => {
	if (!databaseUrl) {
		throw new Error('Set MIGRATION_TEST_DATABASE_URL to a local PostgreSQL server')
	}
	const url = new URL(databaseUrl)
	return {
		host: url.hostname,
		port: Number(url.port || 5432),
		user: decodeURIComponent(url.username),
		password: decodeURIComponent(url.password),
		database,
	}
}

const throwError = (error: unknown) => {
	throw error
}

const target: Actions.WebhookTarget = {
	name: 'hook',
	type: 'webhook',
	url: 'http://localhost',
	batchSize: 2,
	maxAttempts: 3,
}
const actionsSchema: Actions.Schema = { triggers: {}, targets: { hook: target } }
const logger = createLogger(new NullLoggerHandler())

type StoredEvent = Pick<EventRow, 'state' | 'num_retries' | 'log'>

databaseDescribe('an event stopped while its delivery runs', () => {
	const database = `aos_${crypto.randomBytes(4).toString('hex')}`
	const stageId = crypto.randomUUID()
	const repository = new EventsRepository()
	let connection: Connection
	let client: Client

	beforeAll(async () => {
		const maintenance = Connection.createSingle(connectionConfig(new URL(databaseUrl ?? '').pathname.slice(1) || 'postgres'), throwError)
		try {
			await maintenance.query('CREATE DATABASE ' + wrapIdentifier(database))
		} finally {
			await maintenance.end()
		}
		connection = Connection.create(connectionConfig(database), throwError)
		// Only what the actions tables reference; the rest of the system schema plays no part here.
		await connection.query(`CREATE SCHEMA system`)
		await connection.query(`CREATE TABLE system.stage (id UUID PRIMARY KEY)`)
		await connection.query(`CREATE TABLE system.schema_migration (id INTEGER PRIMARY KEY)`)
		const builder = createMigrationBuilder()
		await migrationsGroup.snapshot(builder, { connection })
		await connection.query(`SET search_path TO system;\n` + builder.getSql())
		await connection.query(`INSERT INTO system.stage (id) VALUES (?)`, [stageId])
		await connection.query(`INSERT INTO system.schema_migration (id) VALUES (1)`)
		client = connection.createClient('system', { module: 'actions-test' })
	})

	afterAll(async () => {
		await connection?.end()
		const maintenance = Connection.createSingle(connectionConfig(new URL(databaseUrl ?? '').pathname.slice(1) || 'postgres'), throwError)
		try {
			await maintenance.query('DROP DATABASE IF EXISTS ' + wrapIdentifier(database) + ' WITH (FORCE)')
		} finally {
			await maintenance.end()
		}
	})

	beforeEach(async () => {
		await connection.query(`DELETE FROM system.actions_event`)
	})

	const createEvents = async (count: number, targetName = 'hook'): Promise<void> => {
		for (let i = 0; i < count; i++) {
			await connection.query(
				`INSERT INTO system.actions_event (id, transaction_id, num_retries, stage_id, schema_id, target, trigger, payload, created_at)
				VALUES (?, ?, 0, ?, 1, ?, 'watch', '{}', now() - make_interval(secs => ?))`,
				[crypto.randomUUID(), crypto.randomUUID(), stageId, targetName, count - i],
			)
		}
	}

	/** Claims the due events as the dispatcher does; they are `processing` from here on. */
	const claim = async (): Promise<EventRow[]> => {
		const batch = await repository.fetchBatch(actionsSchema, client, logger)
		if (!batch.ok) {
			throw new Error('Nothing to claim')
		}
		return batch.events
	}

	const fetchEvent = async (id: string): Promise<StoredEvent> => {
		const result = await connection.query<StoredEvent>(`SELECT state, num_retries, log FROM system.actions_event WHERE id = ?`, [id])
		return result.rows[0]
	}

	const outcome = (row: EventRow, ok: boolean): HandledEvent => ({
		row,
		target,
		result: ok ? { ok: true } : { ok: false, code: 500, errorMessage: 'Internal Server Error' },
	})

	test('a successful delivery keeps the stop and still marks the rest of the batch', async () => {
		await createEvents(2)
		const [stopped, delivered] = await claim()
		await repository.markStopped(client, [stopped.id])

		const result = await repository.persistProcessed(client, [outcome(stopped, true), outcome(delivered, true)], logger)

		expect(result).toEqual({ succeeded: 1, retried: 0, failed: 0 })
		expect(await fetchEvent(stopped.id)).toEqual({ state: 'stopped', num_retries: 0, log: [] })
		expect((await fetchEvent(delivered.id)).state).toBe('succeed')
	})

	test('a failed delivery does not put the stopped event back to retrying', async () => {
		await createEvents(2)
		const [stopped, delivered] = await claim()
		await repository.markStopped(client, [stopped.id])

		const result = await repository.persistProcessed(client, [outcome(stopped, false), outcome(delivered, false)], logger)

		expect(result).toEqual({ succeeded: 0, retried: 1, failed: 0 })
		expect(await fetchEvent(stopped.id)).toEqual({ state: 'stopped', num_retries: 0, log: [] })
		expect((await fetchEvent(delivered.id)).state).toBe('retrying')
	})

	test('an outcome written while the stop is still being committed waits for it and keeps it', async () => {
		await createEvents(2)
		const [stopped, delivered] = await claim()
		const stopConnection = Connection.createSingle(connectionConfig(database), throwError)
		let commitStop = () => {}
		const stopCommitted = new Promise<void>(resolve => {
			commitStop = resolve
		})
		let stopWritten = () => {}
		const stopWrittenPromise = new Promise<void>(resolve => {
			stopWritten = resolve
		})
		const stop = stopConnection.transaction(async trx => {
			await repository.markStopped(new Client(trx, 'system', { module: 'actions-test' }), [stopped.id])
			stopWritten()
			await stopCommitted
		})
		try {
			await stopWrittenPromise
			const persisted = repository.persistProcessed(client, [outcome(delivered, true), outcome(stopped, true)], logger)
			await waitForRowLockWait()
			commitStop()
			await stop

			expect(await persisted).toEqual({ succeeded: 1, retried: 0, failed: 0 })
		} finally {
			commitStop()
			await stop.catch(() => {})
			await stopConnection.end()
		}
		expect((await fetchEvent(stopped.id)).state).toBe('stopped')
		expect((await fetchEvent(delivered.id)).state).toBe('succeed')
	})

	test('a late success of an expired claim does not land on the event claimed again', async () => {
		await createEvents(1)
		const [expired] = await claim()
		await connection.query(`UPDATE system.actions_event SET visible_at = now() - interval '1 second' WHERE id = ?`, [expired.id])
		const [reclaimed] = await claim()
		expect(reclaimed.id).toBe(expired.id)

		const late = await repository.persistProcessed(client, [outcome(expired, true)], logger)

		expect(late).toEqual({ succeeded: 0, retried: 0, failed: 0 })
		expect(await fetchEvent(expired.id)).toEqual({ state: 'processing', num_retries: 0, log: [] })

		const current = await repository.persistProcessed(client, [outcome(reclaimed, true)], logger)

		expect(current).toEqual({ succeeded: 1, retried: 0, failed: 0 })
		expect((await fetchEvent(expired.id)).state).toBe('succeed')
	})

	test('a late failure of an expired claim does not land on the event claimed again', async () => {
		await createEvents(1)
		const [expired] = await claim()
		await connection.query(`UPDATE system.actions_event SET visible_at = now() - interval '1 second' WHERE id = ?`, [expired.id])
		const [reclaimed] = await claim()
		expect(reclaimed.id).toBe(expired.id)

		const late = await repository.persistProcessed(client, [outcome(expired, false)], logger)

		expect(late).toEqual({ succeeded: 0, retried: 0, failed: 0 })
		expect(await fetchEvent(expired.id)).toEqual({ state: 'processing', num_retries: 0, log: [] })

		const current = await repository.persistProcessed(client, [outcome(reclaimed, false)], logger)

		expect(current).toEqual({ succeeded: 0, retried: 1, failed: 0 })
		expect(await fetchEvent(reclaimed.id)).toMatchObject({ state: 'retrying', num_retries: 1 })
	})

	test('holding the batch for an undefined variable does not requeue a stopped event', async () => {
		await createEvents(2)
		const [stopped, held] = await claim()
		await repository.markStopped(client, [stopped.id])

		await repository.holdForUndefinedVariables(client, { target: 'hook', batch: [stopped.id, held.id], variables: ['TOKEN'] })

		expect((await fetchEvent(stopped.id)).state).toBe('stopped')
		expect((await fetchEvent(held.id)).state).toBe('created')
	})

	test('an event whose target left the schema fails with the other processing events of that target', async () => {
		await createEvents(2, 'gone')
		await createEvents(1)
		// another worker's claim of the second event of the dead target
		await connection.query(
			`UPDATE system.actions_event SET state = 'processing' WHERE target = 'gone' AND created_at = (SELECT max(created_at) FROM system.actions_event WHERE target = 'gone')`,
		)

		const result = await repository.fetchBatch(actionsSchema, client, logger)

		expect(result.ok).toBe(true)
		expect(result.unknownTargetFailed).toBe(1)
		const stored = await connection.query<{ target: string; state: string; num_retries: number }>(
			`SELECT target, state, num_retries FROM system.actions_event ORDER BY target, created_at`,
		)
		expect(stored.rows).toEqual([
			{ target: 'gone', state: 'failed', num_retries: 1 },
			{ target: 'gone', state: 'failed', num_retries: 1 },
			{ target: 'hook', state: 'processing', num_retries: 0 },
		])
	})

	test('an event whose target left the schema is not failed over a stop made after its claim', async () => {
		await createEvents(1, 'gone')
		// Stands in for a stopEvent committed between the claim and the unknown-target failure, which fetchBatch runs back to back.
		await connection.query(`
			CREATE FUNCTION system.stop_claimed() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN
				IF NEW.state = 'processing' THEN
					NEW.state := 'stopped';
				END IF;
				RETURN NEW;
			END $$`)
		await connection.query(
			`CREATE TRIGGER stop_claimed BEFORE UPDATE ON system.actions_event FOR EACH ROW WHEN (NEW.target = 'gone') EXECUTE FUNCTION system.stop_claimed()`,
		)
		try {
			const result = await repository.fetchBatch(actionsSchema, client, logger)

			expect(result).toEqual({ ok: false, backoffMs: undefined, unknownTargetFailed: 0 })
			const stored = await connection.query<StoredEvent>(`SELECT state, num_retries, log FROM system.actions_event`)
			expect(stored.rows).toEqual([{ state: 'stopped', num_retries: 0, log: [] }])
		} finally {
			await connection.query(`DROP TRIGGER stop_claimed ON system.actions_event`)
			await connection.query(`DROP FUNCTION system.stop_claimed()`)
		}
	})

	/** Resolves once another session waits for a row lock on the event table. */
	const waitForRowLockWait = async () => {
		const deadline = Date.now() + 5_000
		while (Date.now() < deadline) {
			const result = await connection.query<{ waiting: number }>(
				`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
			)
			if (result.rows[0].waiting > 0) {
				return
			}
			await new Promise(resolve => setTimeout(resolve, 20))
		}
		throw new Error('The outcome write did not wait for the stop')
	}
})
