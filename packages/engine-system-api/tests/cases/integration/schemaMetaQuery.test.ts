import { afterAll, beforeAll, expect, test } from 'bun:test'
import crypto from 'node:crypto'
import { Connection, DatabaseMetadataResolver, wrapIdentifier } from '@contember/database'
import { createLogger, NullLoggerHandler } from '@contember/logger'
import { ModificationHandlerFactory, SchemaMigrator } from '@contember/schema-migrations'
import { calculateSchemaChecksum, emptySchema } from '@contember/schema-utils'
import { SystemMigrationsRunner } from '../../../src/migrations/index.js'
import { DatabaseContext, DatabaseContextFactory, ExecutedMigrationsResolver, SchemaProvider } from '../../../src/model/index.js'
import { SaveSchemaCommand } from '../../../src/model/commands/schema/SaveSchemaCommand.js'

// The content API reads the stored schema's identity on every request; it has to agree with the full read.
// The CI job with PostgreSQL runs this directory.
const databaseUrl = process.env.MIGRATION_TEST_DATABASE_URL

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

const database = `smq_${crypto.randomBytes(4).toString('hex')}`
const schemaProvider = new SchemaProvider(
	new ExecutedMigrationsResolver(),
	new SchemaMigrator(new ModificationHandlerFactory(ModificationHandlerFactory.defaultFactoryMap)),
)
let connection: Connection | undefined
let db: DatabaseContext

beforeAll(async () => {
	if (!databaseUrl) {
		return
	}
	const project = { slug: 'test', stages: [], systemSchema: 'system', db: connectionConfig(database) }
	const dbContextFactory = new DatabaseContextFactory('system', { uuid: () => crypto.randomUUID() })
	await new SystemMigrationsRunner(dbContextFactory, project, schemaProvider, {}, new DatabaseMetadataResolver())
		.run(createLogger(new NullLoggerHandler()))
	connection = Connection.create(project.db, throwError)
	db = dbContextFactory.create(connection)
}, 60_000)

afterAll(async () => {
	if (!databaseUrl) {
		return
	}
	await connection?.end()
	const maintenance = Connection.createSingle(connectionConfig(new URL(databaseUrl).pathname.slice(1) || 'postgres'), throwError)
	try {
		await maintenance.query('DROP DATABASE IF EXISTS ' + wrapIdentifier(database) + ' WITH (FORCE)')
	} finally {
		await maintenance.end()
	}
})

test.skipIf(!databaseUrl)('the stored schema identity matches the stored schema, and is null before one is stored', async () => {
	expect(await schemaProvider.fetchMeta({ db })).toBeNull()

	await db.client.query(`INSERT INTO system.schema_migration (id, version, name, migration) VALUES (1, '2026-01-01-000000', 'init', '{}')`)
	await db.commandBus.execute(
		new SaveSchemaCommand({
			schema: emptySchema,
			meta: { id: 1, version: '2026-01-01-000000', checksum: calculateSchemaChecksum(emptySchema), updatedAt: new Date('2026-01-01T00:00:00Z') },
		}),
	)

	const meta = await schemaProvider.fetchMeta({ db })
	if (!meta) {
		throw new Error('the stored schema has no identity')
	}
	expect(meta.version).toBe('2026-01-01-000000')
	expect((await schemaProvider.fetch({ db })).meta).toEqual(meta)
})
