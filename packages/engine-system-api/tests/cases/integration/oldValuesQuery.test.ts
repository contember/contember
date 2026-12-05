import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import crypto from 'node:crypto'
import { Connection, DatabaseMetadataResolver, EventManager, wrapIdentifier } from '@contember/database'
import { createLogger, NullLoggerHandler } from '@contember/logger'
import { ModificationHandlerFactory, SchemaMigrator } from '@contember/schema-migrations'
import { DatabaseContext, DatabaseContextFactory, ExecutedMigrationsResolver, OldValuesQuery, SchemaProvider } from '../../../src/model/index.js'
import { SystemMigrationsRunner } from '../../../src/migrations/index.js'

// Runs against a real system schema; the CI job with PostgreSQL runs this directory.
const databaseUrl = process.env.MIGRATION_TEST_DATABASE_URL
const databaseDescribe = describe.skipIf(!databaseUrl)
const setupTimeoutMs = 60_000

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

// The implementation this query replaced: aggregates every earlier event of the row once per requested event.
// Kept as the reference for the result and as the quadratic baseline the work bound must reject.
const previousOldValuesSql = `
	SELECT JSONB_OBJECT_AGG(values.key, values.value ORDER BY previous.created_at ASC) AS values, event_data.id
	FROM system.event_data
	JOIN system.event_data AS previous ON event_data.row_ids = previous.row_ids AND event_data.created_at > previous.created_at
	JOIN JSONB_EACH(previous.values) AS values ON true
	WHERE event_data.id = ANY(?::uuid[])
	GROUP BY event_data.id`

type EventInput = {
	type: 'create' | 'update' | 'delete'
	table: string
	rowIds: readonly string[]
	values: Record<string, unknown> | null
	createdAt: Date
}

const base = Date.parse('2024-01-01T00:00:00Z')
const at = (seconds: number) => new Date(base + seconds * 1000)

databaseDescribe('OldValuesQuery', () => {
	const database = `ovq_${crypto.randomBytes(4).toString('hex')}`
	let connection: Connection
	let db: DatabaseContext

	beforeAll(async () => {
		const project = { slug: 'test', stages: [{ slug: 'live', name: 'live' }], systemSchema: 'system', db: connectionConfig(database) }
		const dbContextFactory = new DatabaseContextFactory('system', { uuid: () => crypto.randomUUID() })
		const schemaProvider = new SchemaProvider(
			new ExecutedMigrationsResolver(),
			new SchemaMigrator(new ModificationHandlerFactory(ModificationHandlerFactory.defaultFactoryMap)),
		)
		await new SystemMigrationsRunner(dbContextFactory, project, schemaProvider, {}, new DatabaseMetadataResolver())
			.run(createLogger(new NullLoggerHandler()))
		connection = Connection.create(project.db, throwError)
		db = dbContextFactory.create(connection)
		await connection.query(`INSERT INTO system.schema_migration (id, version, name, migration) VALUES (1, '2024-01-01-000000', 'test', '{}')`)
	}, setupTimeoutMs)

	afterAll(async () => {
		await connection?.end()
		const maintenance = Connection.createSingle(connectionConfig(new URL(databaseUrl ?? '').pathname.slice(1) || 'postgres'), throwError)
		try {
			await maintenance.query('DROP DATABASE IF EXISTS ' + wrapIdentifier(database))
		} finally {
			await maintenance.end()
		}
	})

	const insertEvents = async (events: readonly EventInput[]): Promise<string[]> => {
		const ids = events.map(() => crypto.randomUUID())
		await connection.query(
			`INSERT INTO system.event_data (id, type, table_name, row_ids, values, created_at, schema_id, identity_id)
			SELECT id, type, table_name, row_ids, values, created_at, 1, '00000000-0000-0000-0000-000000000000'
			FROM JSONB_TO_RECORDSET(?::jsonb) AS e(id uuid, type text, table_name text, row_ids jsonb, values jsonb, created_at timestamptz)`,
			[JSON.stringify(events.map((it, i) => ({
				id: ids[i],
				type: it.type,
				table_name: it.table,
				row_ids: it.rowIds,
				values: it.values,
				created_at: it.createdAt.toISOString(),
			})))],
		)
		return ids
	}

	const fetchPrevious = async (ids: readonly string[]): Promise<Record<string, object>> => {
		const result = await connection.query<{ id: string; values: object }>(previousOldValuesSql, [ids])
		return Object.fromEntries(result.rows.map(it => [it.id, it.values]))
	}

	// The statement OldValuesQuery executes, so it can be explained with its own parameters.
	const executedQuery = async (ids: readonly string[]): Promise<Connection.Query> => {
		const executed: Connection.Query[] = []
		const capture = (query: Connection.Query) => executed.push(query)
		connection.eventManager.on(EventManager.Event.queryEnd, capture)
		try {
			await db.queryHandler.fetch(new OldValuesQuery(ids))
		} finally {
			connection.eventManager.removeListener(EventManager.Event.queryEnd, capture)
		}
		expect(executed).toHaveLength(1)
		return executed[0]
	}

	const explain = async (sql: string, parameters: unknown[]): Promise<PlanNode> => {
		const result = await connection.query<{ 'QUERY PLAN': { Plan: PlanNode }[] }>(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, parameters)
		return result.rows[0]['QUERY PLAN'][0].Plan
	}

	// Total rows produced by all plan nodes, a deterministic measure of the work a statement does.
	const planRows = (node: PlanNode): number =>
		node['Actual Rows'] * node['Actual Loops'] + (node.Plans ?? []).reduce((sum, child) => sum + planRows(child), 0)

	test('returns the latest earlier value of every column, across a delete and re-create of the row', async () => {
		const article = [crypto.randomUUID()]
		const tagged = [article[0], crypto.randomUUID()]
		const sameInstant = [crypto.randomUUID()]
		const orphan = [crypto.randomUUID()]
		const widened = [crypto.randomUUID()]
		// Large enough to be stored out of line (TOAST).
		const largeBody = crypto.randomBytes(64 * 1024).toString('hex')
		const ids = await insertEvents([
			{ type: 'create', table: 'article', rowIds: article, values: { id: article[0], title: 'a', body: 'b', views: 1 }, createdAt: at(1) },
			{ type: 'update', table: 'article', rowIds: article, values: { title: 'a2' }, createdAt: at(2) },
			{ type: 'update', table: 'article', rowIds: article, values: { views: 2, body: null }, createdAt: at(3) },
			{ type: 'update', table: 'article', rowIds: article, values: { title: 'a3' }, createdAt: at(4) },
			{ type: 'delete', table: 'article', rowIds: article, values: null, createdAt: at(5) },
			{ type: 'create', table: 'article', rowIds: article, values: { id: article[0], title: 'new' }, createdAt: at(6) },
			{ type: 'update', table: 'article', rowIds: article, values: { title: 'new2' }, createdAt: at(7) },
			{ type: 'create', table: 'article_tags', rowIds: tagged, values: { article_id: tagged[0], tag_id: tagged[1] }, createdAt: at(1) },
			{ type: 'delete', table: 'article_tags', rowIds: tagged, values: null, createdAt: at(8) },
			{ type: 'create', table: 'article', rowIds: sameInstant, values: { id: sameInstant[0], title: 'x' }, createdAt: at(9) },
			{ type: 'update', table: 'article', rowIds: sameInstant, values: { title: 'y' }, createdAt: at(9) },
			{ type: 'update', table: 'article', rowIds: orphan, values: { title: 'z' }, createdAt: at(10) },
			{ type: 'create', table: 'article', rowIds: widened, values: { id: widened[0], title: 'p', body: largeBody }, createdAt: at(11) },
			{ type: 'update', table: 'article', rowIds: widened, values: { title: 'p2' }, createdAt: at(12) },
			// A column that first appears after the row was created, e.g. added by a later schema migration.
			{ type: 'update', table: 'article', rowIds: widened, values: { extra: 'e' }, createdAt: at(13) },
			{ type: 'update', table: 'article', rowIds: widened, values: { title: 'p3' }, createdAt: at(14) },
		])
		const [
			,
			firstUpdate,
			,
			thirdUpdate,
			articleDelete,
			,
			updateAfterRecreate,
			,
			tagDelete,
			,
			sameInstantUpdate,
			orphanUpdate,
			,
			beforeExtra,
			,
			afterExtra,
		] = ids
		const requested = [
			firstUpdate,
			thirdUpdate,
			articleDelete,
			updateAfterRecreate,
			tagDelete,
			sameInstantUpdate,
			orphanUpdate,
			beforeExtra,
			afterExtra,
		]

		const result = await db.queryHandler.fetch(new OldValuesQuery(requested))

		expect(result).toEqual({
			[firstUpdate]: { id: article[0], title: 'a', body: 'b', views: 1 },
			[thirdUpdate]: { id: article[0], title: 'a2', body: null, views: 2 },
			[articleDelete]: { id: article[0], title: 'a3', body: null, views: 2 },
			[updateAfterRecreate]: { id: article[0], title: 'new', body: null, views: 2 },
			[tagDelete]: { article_id: tagged[0], tag_id: tagged[1] },
			[beforeExtra]: { id: widened[0], title: 'p', body: largeBody },
			[afterExtra]: { id: widened[0], title: 'p2', body: largeBody, extra: 'e' },
		})
		expect(result).toEqual(await fetchPrevious(requested))
	})

	test('matches the previous implementation on random histories', async () => {
		// Deterministic pseudo-random sequence, so a failure reproduces.
		let seed = 7919
		const random = () => {
			seed = (seed * 1103515245 + 12345) % 2147483648
			return seed / 2147483648
		}
		const events: EventInput[] = []
		for (let row = 0; row < 40; row++) {
			const rowIds = [crypto.randomUUID()]
			const columns = ['a', 'b', 'c', 'd', 'e']
			events.push({ type: 'create', table: 't', rowIds, values: Object.fromEntries(columns.map(it => [it, `${it}0`])), createdAt: at(row * 1000) })
			const updates = Math.floor(random() * 30)
			for (let i = 1; i <= updates; i++) {
				const changed = columns.filter(() => random() < 0.3)
				const values = Object.fromEntries((changed.length > 0 ? changed : ['a']).map(it => [it, random() < 0.1 ? null : `${it}${i}`]))
				const type = random() < 0.05 ? 'delete' : 'update'
				events.push({ type, table: 't', rowIds, values: type === 'delete' ? null : values, createdAt: at(row * 1000 + i) })
			}
		}
		const ids = await insertEvents(events)
		const requested = ids.filter((_, i) => events[i].type !== 'create' && random() < 0.6)

		const result = await db.queryHandler.fetch(new OldValuesQuery(requested))

		expect(Object.keys(result).length).toBeGreaterThan(100)
		expect(result).toEqual(await fetchPrevious(requested))
	})

	test('work grows with the row history plus the requested events, not with their product', async () => {
		const history = 2000
		const requestedCount = 500
		const columns = 12
		const rowIds = [crypto.randomUUID()]
		const events: EventInput[] = [{
			type: 'create',
			table: 'counter',
			rowIds,
			values: Object.fromEntries(Array.from({ length: columns }, (_, i) => [`col${i}`, i])),
			createdAt: at(0),
		}]
		for (let i = 1; i <= history; i++) {
			events.push({ type: 'update', table: 'counter', rowIds, values: { [`col${i % 2}`]: i }, createdAt: at(i) })
		}
		const ids = await insertEvents(events)
		const requested = ids.slice(-requestedCount)

		const executed = await executedQuery(requested)

		const bound = 20 * (history + requestedCount * columns)
		expect(planRows(await explain(executed.sql, executed.parameters))).toBeLessThan(bound)
		expect(planRows(await explain(previousOldValuesSql, [requested]))).toBeGreaterThan(bound)
	}, setupTimeoutMs)

	test('reads a large out-of-line value once per event, not once per column', async () => {
		const rowCount = 10
		const columns = 20
		// Stored out of line in at most about valueBytes / 2000 TOAST chunks (fewer if compressed).
		const valueBytes = 128 * 1024
		const events: EventInput[] = []
		for (let row = 0; row < rowCount; row++) {
			const rowIds = [crypto.randomUUID()]
			const values = Object.fromEntries(
				Array.from({ length: columns }, (_, i) => [`col${i}`, i === 0 ? crypto.randomBytes(valueBytes / 2).toString('hex') : i]),
			)
			events.push({ type: 'create', table: 'document', rowIds, values, createdAt: at(row * 10) })
			events.push({ type: 'update', table: 'document', rowIds, values: { col1: 'changed' }, createdAt: at(row * 10 + 1) })
		}
		const ids = await insertEvents(events)
		const requested = ids.filter((_, i) => events[i].type === 'update')

		const executed = await executedQuery(requested)
		const plan = await explain(executed.sql, executed.parameters)

		// Detoasting once per column would read about columns times as many buffers.
		const chunksPerValue = valueBytes / 2000
		expect(plan['Shared Hit Blocks'] + plan['Shared Read Blocks']).toBeLessThan(3 * rowCount * chunksPerValue)
	}, setupTimeoutMs)
})

type PlanNode = {
	'Actual Rows': number
	'Actual Loops': number
	'Shared Hit Blocks': number
	'Shared Read Blocks': number
	Plans?: PlanNode[]
}
