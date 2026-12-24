import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import crypto from 'node:crypto'
import { graphql } from 'graphql'
import { makeExecutableSchema } from '@graphql-tools/schema'
import { Connection, DatabaseMetadataResolver, EventManager, wrapIdentifier } from '@contember/database'
import { createLogger, NullLoggerHandler } from '@contember/logger'
import { ProjectRole } from '@contember/schema'
import { ModificationHandlerFactory, SchemaMigrator } from '@contember/schema-migrations'
import { emptySchema } from '@contember/schema-utils'
import { SystemContainerFactory } from '../../../src/SystemContainer.js'
import {
	ContentQueryExecutor,
	DatabaseContextFactory,
	ExecutedMigrationsResolver,
	Identity,
	IdentityFetcher,
	SchemaProvider,
	TenantIdentity,
} from '../../../src/model/index.js'
import { SystemMigrationsRunner } from '../../../src/migrations/index.js'
import { typeDefs } from '../../../src/schema/index.js'

// Runs a System API `events` request against a real system schema while another connection holds a lock on the event table.
// The CI job with PostgreSQL runs this directory.
const databaseUrl = process.env.MIGRATION_TEST_DATABASE_URL
const databaseDescribe = describe.skipIf(!databaseUrl)
const setupTimeoutMs = 60_000
const statementTimeoutMs = 300
const lockHeldMs = 1_500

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

const noContentQueries: ContentQueryExecutor = {
	execute: () => Promise.reject(new Error('content migrations are not used here')),
}

const eventsQuery = `
	query {
		events(args: { stage: "live" }) {
			id
			... on UpdateEvent { oldValues }
		}
	}`

databaseDescribe('System API events statement timeout', () => {
	const database = `est_${crypto.randomBytes(4).toString('hex')}`
	// Built in beforeAll: the describe body also runs when the suite is skipped, without a database URL.
	const createProject = () => ({ slug: 'test', stages: [{ slug: 'live', name: 'live' }], systemSchema: 'system', db: connectionConfig(database) })
	let project: ReturnType<typeof createProject>
	const dbContextFactory = new DatabaseContextFactory('system', { uuid: () => crypto.randomUUID() })
	const modificationHandlerFactory = new ModificationHandlerFactory(ModificationHandlerFactory.defaultFactoryMap)
	let connection: Connection
	let updateEventId: string

	beforeAll(async () => {
		project = createProject()
		const schemaProvider = new SchemaProvider(new ExecutedMigrationsResolver(), new SchemaMigrator(modificationHandlerFactory))
		await new SystemMigrationsRunner(dbContextFactory, project, schemaProvider, {}, new DatabaseMetadataResolver())
			.run(createLogger(new NullLoggerHandler()))
		connection = Connection.create(project.db, throwError)

		const stageId = crypto.randomUUID()
		const transactionId = crypto.randomUUID()
		const rowIds = JSON.stringify([crypto.randomUUID()])
		updateEventId = crypto.randomUUID()
		await connection.query(`INSERT INTO system.schema_migration (id, version, name, migration) VALUES (1, '2024-01-01-000000', 'test', '{}')`)
		await connection.query(`INSERT INTO system.stage (id, name, slug, schema) VALUES (?, 'live', 'live', 'stage_live')`, [stageId])
		await connection.query(
			`INSERT INTO system.event_data (id, type, table_name, row_ids, values, created_at, schema_id, identity_id, transaction_id) VALUES
				(?, 'create', 'article', ?::jsonb, '{"title": "a"}', '2024-01-01T00:00:01Z', 1, '00000000-0000-0000-0000-000000000000', ?),
				(?, 'update', 'article', ?::jsonb, '{"title": "b"}', '2024-01-01T00:00:02Z', 1, '00000000-0000-0000-0000-000000000000', ?)`,
			[crypto.randomUUID(), rowIds, transactionId, updateEventId, rowIds, transactionId],
		)
		await connection.query(`INSERT INTO system.stage_transaction (transaction_id, stage_id, applied_at) VALUES (?, ?, '2024-01-01T00:00:03Z')`, [
			transactionId,
			stageId,
		])
	}, setupTimeoutMs)

	afterAll(async () => {
		await connection?.end()
		const maintenance = Connection.createSingle(connectionConfig(new URL(databaseUrl ?? '').pathname.slice(1) || 'postgres'), throwError)
		try {
			await maintenance.query('DROP DATABASE IF EXISTS ' + wrapIdentifier(database) + ' WITH (FORCE)')
		} finally {
			await maintenance.end()
		}
	})

	const executeEvents = async (
		eventsStatementTimeoutMs: number | undefined,
		identityFetcher: IdentityFetcher,
		db: Connection.ConnectionLike = connection,
	) => {
		const container = new SystemContainerFactory(
			{ uuid: () => crypto.randomUUID() },
			modificationHandlerFactory,
			noContentQueries,
			undefined,
			eventsStatementTimeoutMs,
		).create({ identityFetcher, projectGroup: undefined })
		const schema = makeExecutableSchema({ typeDefs, resolvers: container.systemResolversFactory.create(false) })
		const contextValue = await container.resolverContextFactory.create({
			project,
			identity: new Identity(crypto.randomUUID(), [ProjectRole.ADMIN]),
			getSchema: async () => emptySchema,
			db: dbContextFactory.create(db),
		})
		const result = await graphql({ schema, source: eventsQuery, contextValue })
		return { result, finishedAt: Date.now() }
	}

	// Holds an ACCESS EXCLUSIVE lock on the event table until released; resolves once the lock is granted or, with `queued`,
	// once the request waits behind another transaction.
	const lockEventTable = async ({ queued }: { queued: boolean }): Promise<{ release: () => Promise<void> }> => {
		const lockConnection = Connection.createSingle(project.db, throwError)
		let releaseLock = () => {}
		const held = new Promise<void>(resolve => {
			releaseLock = resolve
		})
		let granted = () => {}
		const lockGranted = new Promise<void>(resolve => {
			granted = resolve
		})
		const transaction = lockConnection.transaction(async trx => {
			await trx.query('LOCK TABLE system.event_data IN ACCESS EXCLUSIVE MODE')
			granted()
			await held
		})
		const release = async () => {
			releaseLock()
			await transaction
			await lockConnection.end()
		}
		try {
			await (queued ? waitForQueuedLock() : Promise.race([lockGranted, transaction]))
		} catch (error) {
			releaseLock()
			await lockConnection.end()
			throw error
		}
		return { release }
	}

	// Releases the lock after lockHeldMs; until then `releasedAt` is Infinity.
	const releaseLater = (lock: { release: () => Promise<void> }) => {
		const state = { releasedAt: Number.POSITIVE_INFINITY, released: Promise.resolve() }
		state.released = new Promise<void>((resolve, reject) => {
			setTimeout(() => {
				state.releasedAt = Date.now()
				lock.release().then(resolve, reject)
			}, lockHeldMs)
		})
		return state
	}

	const waitForQueuedLock = async () => {
		const deadline = Date.now() + 5_000
		while (Date.now() < deadline) {
			const result = await connection.query<{ waiting: number }>(
				`SELECT count(*)::int AS waiting FROM pg_locks WHERE NOT granted AND mode = 'AccessExclusiveLock' AND relation = 'system.event_data'::regclass`,
			)
			if (result.rows[0].waiting > 0) {
				return
			}
			await new Promise(resolve => setTimeout(resolve, 20))
		}
		throw new Error('The lock request was not queued')
	}

	const noIdentities: IdentityFetcher = { fetchIdentities: async (): Promise<TenantIdentity[]> => [] }

	test('without a timeout, the events query waits for a lock as long as it is held', async () => {
		const executed: string[] = []
		const capture = (query: Connection.Query) => executed.push(query.sql)
		connection.eventManager.on(EventManager.Event.queryEnd, capture)
		const lock = releaseLater(await lockEventTable({ queued: false }))
		try {
			const { result, finishedAt } = await executeEvents(undefined, noIdentities)
			await lock.released

			expect(result.errors).toBeUndefined()
			expect(result.data?.events).toContainEqual({ id: updateEventId, oldValues: { title: 'a' } })
			expect(finishedAt).toBeGreaterThanOrEqual(lock.releasedAt)
			expect(executed.filter(sql => sql.includes('statement_timeout'))).toEqual([])
		} finally {
			connection.eventManager.removeListener(EventManager.Event.queryEnd, capture)
		}
	}, setupTimeoutMs)

	test('with a timeout, the events query gives up', async () => {
		const lock = releaseLater(await lockEventTable({ queued: false }))

		const { result, finishedAt } = await executeEvents(statementTimeoutMs, noIdentities)
		await lock.released

		expect(result.errors?.map(it => it.message).join('\n')).toContain('statement timeout')
		expect(finishedAt).toBeLessThan(lock.releasedAt)
	}, setupTimeoutMs)

	test('with a timeout, the oldValues lookup gives up', async () => {
		// Queued while the events query still holds its snapshot, so the lock is granted before oldValues runs.
		let lock: ReturnType<typeof releaseLater> | undefined
		const lockDuringEvents: IdentityFetcher = {
			fetchIdentities: async (): Promise<TenantIdentity[]> => {
				lock = releaseLater(await lockEventTable({ queued: true }))
				return []
			},
		}

		const { result, finishedAt } = await executeEvents(statementTimeoutMs, lockDuringEvents)
		await lock?.released

		expect(result.errors?.map(it => it.message).join('\n')).toContain('statement timeout')
		expect(result.errors?.map(it => it.path?.at(-1))).toContain('oldValues')
		expect(finishedAt).toBeLessThan(lock?.releasedAt ?? 0)
	}, setupTimeoutMs)

	test('the timeout does not stay on the connection after the request', async () => {
		const single = Connection.createSingle(project.db, throwError)
		try {
			// A scope holds one physical connection, so the setting is read from the session the request used.
			await single.scope(async scoped => {
				const { result } = await executeEvents(statementTimeoutMs, noIdentities, scoped)
				expect(result.errors).toBeUndefined()

				const setting = await scoped.query<{ statement_timeout: string }>('SHOW statement_timeout')
				expect(setting.rows[0].statement_timeout).toBe('0')
			})
		} finally {
			await single.end()
		}
	}, setupTimeoutMs)
})
