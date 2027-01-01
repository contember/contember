import { expect, test } from 'bun:test'
import { Schema } from '@contember/schema'
import { c, createSchema } from '@contember/schema-definition'
import {
	Migration,
	MigrationDescriber,
	ModificationHandlerFactory,
	patchAclSchemaModification,
	SchemaDiffer,
	SchemaMigrator,
	VERSION_LATEST,
} from '@contember/schema-migrations'
import { Connection, DatabaseMetadataResolver } from '@contember/database'
import { ConnectionMock } from '@contember/database-tester'
import {
	ContentQueryExecutor,
	DatabaseContextFactory,
	ExecutedMigration,
	ExecutedMigrationsResolver,
	InvalidSchemaError,
	MigrationError,
	MigrationsDatabaseMetadataResolverStoreFactory,
	ProjectMigrator,
	SchemaProvider,
	SchemaWithMeta,
} from '../../../src/model/index.js'
import { MigrationInput, SchemaStateInput } from '../../../src/model/migrations/MigrationInput.js'
import { AllowAllPermissionFactory, emptySchema } from '@contember/schema-utils'

// The state-only path never touches the database (no migrations to apply, no schema row to save on a
// fresh project), so the collaborators that would hit the DB can be stubbed.
const buildMigrator = () =>
	new ProjectMigrator(
		{} as any, // migrationDescriber — unused without schema migrations
		{ fetch: async () => ({ schema: emptySchema, meta: {} }) } as any, // SchemaProvider: fresh project, no schema row
		{ getMigrations: async () => [] } as any, // ExecutedMigrationsResolver: nothing executed
		{ create: () => ({ getMetadata: async () => ({}), invalidate: () => {} }) } as any,
		{} as any, // contentQueryExecutor — unused
		undefined,
	)

const migrate = (schemaState: SchemaStateInput) =>
	buildMigrator().migrate({
		db: {} as any,
		project: { slug: 'test', systemSchema: 'system' },
		identity: { id: '00000000-0000-0000-0000-000000000000' },
		stages: [],
		migrationsToExecute: [],
		schemaState,
		options: {},
	})

const stateWith = (acl: unknown): SchemaStateInput => ({
	acl,
	validation: emptySchema.validation,
	actions: emptySchema.actions,
	settings: emptySchema.settings,
})

test('state-only migrate on a fresh project (no migrations) is a clean no-op, not a crash', async () => {
	// Regression: previously the `!id` guard threw ImplementationException before the intended
	// fresh-project early return — and ImplementationException is not a MigrationError, so it leaked.
	const validAcl = { roles: { admin: { variables: {}, stages: '*', entities: {} } } }
	await expect(migrate(stateWith(validAcl))).resolves.toBeUndefined()
})

test('invalid overlaid schema state is rejected as a MigrationError (clean INVALID_SCHEMA)', async () => {
	// acl referencing an entity that does not exist in the model
	const invalidAcl = { roles: { admin: { variables: {}, stages: '*', entities: { Unknown: { predicates: {}, operations: {} } } } } }
	const err = await migrate(stateWith(invalidAcl)).then(() => null, e => e)
	expect(err).toBeInstanceOf(InvalidSchemaError)
	expect(err).toBeInstanceOf(MigrationError)
})

namespace WithSubtitle {
	export class Article {
		title = c.stringColumn()
		subtitle = c.stringColumn()
	}
}

namespace WithoutSubtitle {
	export class Article {
		title = c.stringColumn()
	}
}

const handlerFactory = new ModificationHandlerFactory(ModificationHandlerFactory.defaultFactoryMap)
const schemaMigrator = new SchemaMigrator(handlerFactory)
const differ = new SchemaDiffer(schemaMigrator)

const withTrigger = (schema: Schema, fields: string[]): Schema => ({
	...schema,
	acl: { roles: { admin: { variables: {}, stages: '*', entities: new AllowAllPermissionFactory().create(schema.model) } } },
	actions: {
		targets: { hook: { type: 'webhook', name: 'hook', url: 'http://localhost' } },
		triggers: { changed: { type: 'watch', name: 'changed', entity: 'Article', target: 'hook', watch: fields, selection: fields } },
	},
})
const before = withTrigger(createSchema(WithSubtitle), ['title', 'subtitle'])
const after = withTrigger(createSchema(WithoutSubtitle), ['title'])

const stateOf = ({ acl, validation, actions, settings }: Schema): SchemaStateInput => ({ acl, validation, actions, settings })

const schemaMigration = (version: string, modifications: Migration.Modification[]): MigrationInput => ({
	type: 'schema',
	version,
	name: `${version}-m`,
	formatVersion: VERSION_LATEST,
	modifications,
})
const dropSubtitle = schemaMigration('2024-01-02-120000', differ.diffSchemas(before, after, { skipNonModelDiffers: true }))
const contentMigration: MigrationInput = { type: 'content', version: '2024-01-03-120000', name: '2024-01-03-120000-c', queries: [{ query: '{ a }' }] }

/** Answers every statement with no rows and keeps what was sent. */
class RecordingConnection extends ConnectionMock {
	public readonly sent: { sql: string; parameters: unknown[] }[] = []

	constructor() {
		super([])
	}

	override async query<Row extends Record<string, unknown>>(sql: string, parameters: unknown[] = []): Promise<Connection.Result<Row>> {
		this.sent.push({ sql, parameters })
		return { rows: [], rowCount: 0 }
	}

	override async scope<Result>(callback: (connection: Connection.TransactionLike) => Promise<Result> | Result): Promise<Result> {
		return await callback(this)
	}

	override async transaction<Result>(callback: (connection: Connection.TransactionLike) => Promise<Result> | Result): Promise<Result> {
		return await callback(this)
	}
}

const createRun = (stored: Schema | null) => {
	class StoredSchemaProvider extends SchemaProvider {
		override async fetch(): Promise<SchemaWithMeta> {
			return stored
				? { schema: stored, meta: { id: 1, version: '2024-01-01-120000', checksum: '', updatedAt: new Date() } }
				: { schema: emptySchema, meta: {} }
		}
	}
	class NoExecutedMigrations extends ExecutedMigrationsResolver {
		override async getMigrations(): Promise<ExecutedMigration[]> {
			return []
		}
	}
	const contentSchemas: Schema[] = []
	const contentQueryExecutor: ContentQueryExecutor = {
		execute: async ({ schema }) => {
			contentSchemas.push(schema)
			return { ok: true, result: { data: {} } }
		},
	}
	const connection = new RecordingConnection()
	const migrator = new ProjectMigrator(
		new MigrationDescriber(handlerFactory),
		new StoredSchemaProvider(new ExecutedMigrationsResolver(), schemaMigrator),
		new NoExecutedMigrations(),
		new MigrationsDatabaseMetadataResolverStoreFactory(new DatabaseMetadataResolver()),
		contentQueryExecutor,
		undefined,
	)
	const db = new DatabaseContextFactory('system', { uuid: () => '00000000-0000-0000-0000-000000000001' }).create(connection)
	const schemaSaves = () => connection.sent.filter(it => /^\s*insert into\s+"system"\."schema"\s/i.test(it.sql))
	const common = { db, project: { slug: 'test', systemSchema: 'system' }, stages: [{ id: '1', name: 'Live', slug: 'live', schema: 'stage_live' }] }
	return {
		migrator,
		common,
		contentSchemas,
		queries: connection.sent,
		/** `has_state` of each saved schema; `null` where a stored value would stay. */
		savedHasState: () =>
			schemaSaves().map(it => /set.*"has_state"/is.test(it.sql) ? it.parameters.find((value): value is boolean => typeof value === 'boolean') : null),
		savedSchemas: () =>
			schemaSaves()
				.map(it => it.parameters.find((value): value is Schema => typeof value === 'object' && value !== null && 'model' in value)),
	}
}

const run = async (stored: Schema, migrationsToExecute: MigrationInput[], schemaState?: SchemaStateInput) => {
	const { migrator, common, ...rest } = createRun(stored)
	const error: unknown = await migrator.migrate({
		...common,
		identity: { id: '00000000-0000-0000-0000-000000000000' },
		migrationsToExecute,
		schemaState,
		options: {},
	}).then(() => null, e => e)
	return { error, ...rest }
}

test('a model migration that removes a field watched by a stored trigger runs with a state without it', async () => {
	const { error, savedSchemas, savedHasState } = await run(before, [dropSubtitle], stateOf(after))
	expect(error).toBeNull()
	expect(savedSchemas()).toStrictEqual([after])
	expect(savedHasState()).toStrictEqual([true])
})

test('a migration without a schema state does not forget the stored one', async () => {
	const { error, savedHasState } = await run(after, [schemaMigration('2024-01-02-120000', differ.diffSchemas(after, before))])
	expect(error).toBeNull()
	expect(savedHasState()).toStrictEqual([null])
})

test('without a schema state, the same migration is refused as before', async () => {
	const { error, queries } = await run(before, [dropSubtitle])
	expect(error).toBeInstanceOf(InvalidSchemaError)
	expect(String(error)).toContain('[ACTIONS_UNDEFINED_FIELD]')
	expect(queries).toStrictEqual([])
})

test('a state that names the removed field is refused before anything runs', async () => {
	const { error, queries } = await run(before, [dropSubtitle], stateOf(before))
	expect(error).toBeInstanceOf(InvalidSchemaError)
	expect(String(error)).toContain('2024-01-02-120000: Schema state is invalid')
	expect(queries).toStrictEqual([])
})

test('a migration that makes the model invalid is refused also with a schema state', async () => {
	const { Article } = before.model.entities
	const broken: Schema = {
		...before,
		model: { ...before.model, entities: { Article: { ...Article, fields: { ...Article.fields, title: { ...Article.fields.title, name: 'x' } } } } },
	}
	const { error, queries } = await run(broken, [dropSubtitle], stateOf(after))
	expect(String(error)).toContain('[MODEL_NAME_MISMATCH]')
	expect(queries).toStrictEqual([])
})

test('a content migration does not meet a trigger on a field removed before it in the same call', async () => {
	const { error, contentSchemas } = await run(before, [dropSubtitle, contentMigration], stateOf(after))
	expect(error).toBeNull()
	expect(contentSchemas.map(it => it.actions.triggers.changed)).toStrictEqual([after.actions.triggers.changed])
})

test('modifications of overridden parts that do not fit the stored ones are recorded, not applied', async () => {
	const unfit = schemaMigration('2024-01-02-110000', [
		patchAclSchemaModification.createModification({
			patch: [{ op: 'replace', path: '/roles/gone/entities/Article/operations/read/title', value: true }],
		}),
		{ modification: 'patchTrigger', triggerName: 'gone', patch: [] },
	])
	const { error, savedSchemas, queries } = await run(before, [unfit], stateOf(before))
	expect(error).toBeNull()
	expect(savedSchemas()).toStrictEqual([before])
	expect(queries.filter(it => /^\s*insert into\s+"system"\."schema_migration"/i.test(it.sql))).toHaveLength(1)
})

test('a snapshot older than the state is saved with the part of the state that its model has, and without rights', async () => {
	const base = createSchema(WithoutSubtitle)
	const modifications = differ.diffSchemas(emptySchema, base, { skipNonModelDiffers: true })
	const save = async (schemaState?: SchemaStateInput) => {
		const { migrator, common, savedSchemas, savedHasState } = createRun(null)
		await migrator.migrateFromSnapshot({
			...common,
			snapshot: { formatVersion: VERSION_LATEST, modifications },
			covers: [schemaMigration('2024-01-01-120000', modifications)],
			schemaState,
		})
		expect(savedHasState()).toStrictEqual([schemaState !== undefined])
		return savedSchemas()
	}
	expect(await save()).toStrictEqual([base])
	expect(Object.keys(before.acl.roles)).not.toHaveLength(0)
	expect(await save(stateOf(before))).toStrictEqual([{ ...after, acl: emptySchema.acl }])
	expect(await save(stateOf(after))).toStrictEqual([after])

	const roles = { reader: { variables: {}, stages: '*', entities: {}, inherits: ['unknown'] } } as const
	await expect(save({ ...stateOf(before), acl: { roles } })).rejects.toThrow('ACL_UNDEFINED_ROLE')
})
