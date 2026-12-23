import { expect, test } from 'bun:test'
import { c, createSchema } from '@contember/schema-definition'
import {
	calculateMigrationChecksum,
	createCheckConstraintModification,
	createColumnModification,
	createUniqueConstraintModification,
	createViewModification,
	MigrationDescriber,
	ModificationHandlerFactory,
	removeCheckConstraintModification,
	removeUniqueConstraintModification,
	SchemaDiffer,
	SchemaMigrator,
	updateAclSchemaModification,
	VERSION_CORRECT_PRIMARY_COLUMN_NAME,
} from '@contember/schema-migrations'
import { emptySchema } from '@contember/schema-utils'
import { Model, Schema } from '@contember/schema'
import { Connection, DatabaseMetadataResolver } from '@contember/database'
import { ConnectionMock } from '@contember/database-tester'
import crypto from 'node:crypto'
import {
	ContentQueryExecutor,
	DatabaseContextFactory,
	ExecutedMigration,
	ExecutedMigrationsResolver,
	InvalidSchemaError,
	MigrationsDatabaseMetadataResolverStoreFactory,
	ProjectMigrator,
	SchemaProvider,
	SchemaWithMeta,
} from '../../../src/model/index.js'
import { SchemaMigrationInput } from '../../../src/model/migrations/MigrationInput.js'

namespace Base {
	export class Article {
		title = c.stringColumn()
	}
}

namespace WithView {
	export class Article {
		title = c.stringColumn()
	}

	@c.View('SELECT id, title FROM article; DELETE FROM article')
	export class ArticleView {
		title = c.stringColumn()
	}
}

namespace WithViewAndIndex {
	@c.Index({ fields: ['title'], where: "title <> ';'" })
	export class Article {
		title = c.stringColumn()
	}

	@c.View('SELECT id, title FROM article; DELETE FROM article')
	export class ArticleView {
		title = c.stringColumn()
	}
}

const formatVersion = VERSION_CORRECT_PRIMARY_COLUMN_NAME
const handlerFactory = new ModificationHandlerFactory(ModificationHandlerFactory.defaultFactoryMap)
const schemaMigrator = new SchemaMigrator(handlerFactory)
const differ = new SchemaDiffer(schemaMigrator)

// Built by hand: the differ refuses to add a multi-statement view, as it should for new migrations.
const multiStatementViewMigration: SchemaMigrationInput = {
	type: 'schema',
	version: '2026-01-01-100000',
	name: '2026-01-01-100000-view',
	formatVersion,
	modifications: [
		...differ.diffSchemas(emptySchema, createSchema(Base)),
		createViewModification.createModification({ entity: createSchema(WithView).model.entities.ArticleView }),
	],
}

// The final schema has no check, so only validating each modification catches the injected statement.
const createThenRemoveCheckMigration: SchemaMigrationInput = {
	type: 'schema',
	version: '2026-01-01-100000',
	name: '2026-01-01-100000-check',
	formatVersion,
	modifications: [
		...differ.diffSchemas(emptySchema, createSchema(Base)),
		createCheckConstraintModification.createModification({
			entityName: 'Article',
			check: { name: 'terminated', expression: 'true); DELETE FROM article; --' },
		}),
		removeCheckConstraintModification.createModification({ entityName: 'Article', checkName: 'terminated' }),
	],
}

const indexMigration: SchemaMigrationInput = {
	type: 'schema',
	version: '2026-01-02-100000',
	name: '2026-01-02-100000-index',
	formatVersion,
	modifications: differ.diffSchemas(createSchema(WithView), createSchema(WithViewAndIndex)),
}

class FixedSchemaProvider extends SchemaProvider {
	constructor(private readonly result: SchemaWithMeta) {
		super(new ExecutedMigrationsResolver(), schemaMigrator)
	}

	override async fetch(): Promise<SchemaWithMeta> {
		return this.result
	}
}

class FixedExecutedMigrationsResolver extends ExecutedMigrationsResolver {
	constructor(private readonly migrations: ExecutedMigration[]) {
		super()
	}

	override async getMigrations(): Promise<ExecutedMigration[]> {
		return this.migrations
	}
}

/** Answers every statement with no rows and keeps the SQL it was sent. */
class RecordingConnection extends ConnectionMock {
	public readonly statements: string[] = []

	constructor() {
		super([])
	}

	override async query<Row extends Record<string, unknown>>(sql: string): Promise<Connection.Result<Row>> {
		this.statements.push(sql)
		return { rows: [], rowCount: 0 }
	}

	override async scope<Result>(callback: (connection: Connection.TransactionLike) => Promise<Result> | Result): Promise<Result> {
		return await callback(this)
	}

	override async transaction<Result>(callback: (connection: Connection.TransactionLike) => Promise<Result> | Result): Promise<Result> {
		return await callback(this)
	}
}

const noContentQueries: ContentQueryExecutor = {
	execute: () => Promise.reject(new Error('content migrations are not used here')),
}

const createMigrator = (stored: SchemaWithMeta, executedMigrations: ExecutedMigration[]) =>
	new ProjectMigrator(
		new MigrationDescriber(handlerFactory),
		new FixedSchemaProvider(stored),
		new FixedExecutedMigrationsResolver(executedMigrations),
		new MigrationsDatabaseMetadataResolverStoreFactory(new DatabaseMetadataResolver()),
		noContentQueries,
		undefined,
	)

const createDb = (connection: RecordingConnection) => new DatabaseContextFactory('system', { uuid: () => crypto.randomUUID() }).create(connection)

const savedMigrationsOf = (connection: RecordingConnection) =>
	connection.statements.filter(it => /^insert into\s+"system"\."schema_migration"/.test(it))

const migrate = async ({ executed, migrationsToExecute }: { executed: SchemaMigrationInput[]; migrationsToExecute: SchemaMigrationInput[] }) => {
	const storedSchema: Schema = executed.reduce(
		(schema, it) => schemaMigrator.applyModifications(schema, it.modifications, it.formatVersion),
		emptySchema,
	)
	const latest = executed[executed.length - 1]
	const executedMigrations = executed.map((it, i) =>
		new ExecutedMigration(i + 1, it.name, it.formatVersion, [...it.modifications], new Date(), calculateMigrationChecksum(it), 'schema')
	)
	const migrator = createMigrator({
		schema: storedSchema,
		meta: latest ? { id: 1, version: latest.version, checksum: '', updatedAt: new Date() } : {},
	}, executedMigrations)
	const connection = new RecordingConnection()
	await migrator.migrate({
		db: createDb(connection),
		project: { slug: 'test', systemSchema: 'system' },
		identity: { id: '00000000-0000-0000-0000-000000000000' },
		stages: [],
		migrationsToExecute,
		options: { skipExecuted: true },
	})
	return savedMigrationsOf(connection)
}

test('an executed multi-statement view migration does not block a later deploy', async () => {
	const savedMigrations = await migrate({
		executed: [multiStatementViewMigration],
		migrationsToExecute: [multiStatementViewMigration, indexMigration],
	})
	expect(savedMigrations).toHaveLength(1)
})

namespace WithGhost {
	export class Article {
		title = c.stringColumn()
	}

	export class Ghost {
		name = c.stringColumn()
	}
}

test('migrations sent out of version order are validated in the order they run', async () => {
	const base: SchemaMigrationInput = {
		type: 'schema',
		version: '2026-01-01-100000',
		name: '2026-01-01-100000-base',
		formatVersion,
		modifications: differ.diffSchemas(emptySchema, createSchema(WithGhost)),
	}
	const removeGhost: SchemaMigrationInput = {
		type: 'schema',
		version: '2026-01-02-100000',
		name: '2026-01-02-100000-remove-ghost',
		formatVersion,
		modifications: differ.diffSchemas(createSchema(WithGhost), createSchema(Base)),
	}
	const aclOnGhost: SchemaMigrationInput = {
		type: 'schema',
		version: '2026-01-03-100000',
		name: '2026-01-03-100000-acl',
		formatVersion,
		modifications: [
			updateAclSchemaModification.createModification({
				schema: { roles: { admin: { variables: {}, stages: '*', entities: { Ghost: { predicates: {}, operations: { read: { id: true } } } } } } },
			}),
		],
	}
	// Sent newest first, each step is valid: the ACL names Ghost while it exists, and removing Ghost drops its ACL.
	// Run by version, Ghost is removed first and the ACL then names an entity that does not exist.
	const result = migrate({ executed: [base], migrationsToExecute: [base, aclOnGhost, removeGhost] })
	await expect(result).rejects.toBeInstanceOf(InvalidSchemaError)
	await expect(result).rejects.toThrow('2026-01-03-100000: Migration generates invalid schema')
	await expect(result).rejects.toThrow('[ACL_UNDEFINED_ENTITY] Entity Ghost not found')
})

test('a multi-statement view migration about to be executed is rejected before anything runs', async () => {
	const result = migrate({ executed: [], migrationsToExecute: [multiStatementViewMigration] })
	await expect(result).rejects.toBeInstanceOf(InvalidSchemaError)
	await expect(result).rejects.toThrow('entities.ArticleView: [MODEL_INVALID_VIEW] View SQL must be a single SQL statement.')
})

test('a skippedErrors entry does not waive the SQL check of a migration about to be executed', async () => {
	const skipping: SchemaMigrationInput = {
		...multiStatementViewMigration,
		skippedErrors: [{ code: 'MODEL_INVALID_VIEW', path: 'entities.ArticleView' }],
	}
	const result = migrate({ executed: [], migrationsToExecute: [skipping] })
	await expect(result).rejects.toBeInstanceOf(InvalidSchemaError)
	await expect(result).rejects.toThrow('[MODEL_INVALID_VIEW]')
})

test('a skippedErrors entry of a covered migration does not waive the SQL check of a snapshot', async () => {
	const covered: SchemaMigrationInput = { ...multiStatementViewMigration, skippedErrors: [{ code: 'MODEL_INVALID_VIEW' }] }
	const connection = new RecordingConnection()
	const result = createMigrator({ schema: emptySchema, meta: {} }, []).migrateFromSnapshot({
		db: createDb(connection),
		project: { slug: 'test', systemSchema: 'system' },
		stages: [],
		snapshot: { formatVersion, modifications: [...covered.modifications] },
		covers: [covered],
	})
	await expect(result).rejects.toBeInstanceOf(InvalidSchemaError)
	expect(savedMigrationsOf(connection)).toHaveLength(0)
})

test('a column type carrying SQL is rejected, also with a skippedErrors entry', async () => {
	const columnTypeMigration = (columnType: string): SchemaMigrationInput => ({
		type: 'schema',
		version: '2026-01-01-100000',
		name: '2026-01-01-100000-column',
		formatVersion,
		modifications: [
			...differ.diffSchemas(emptySchema, createSchema(Base)),
			createColumnModification.createModification({
				entityName: 'Article',
				field: { name: 'injected', columnName: 'injected', nullable: true, type: Model.ColumnType.String, columnType },
			}),
		],
		skippedErrors: [{ code: 'MODEL_INVALID_COLUMN_TYPE' }],
	})
	for (const columnType of ['text; DROP TABLE other_schema.t; --', "varchar; UPDATE other_schema.t SET v = 'x'; --"]) {
		const result = migrate({ executed: [], migrationsToExecute: [columnTypeMigration(columnType)] })
		await expect(result).rejects.toThrow('entities.Article.fields.injected: [MODEL_INVALID_COLUMN_TYPE]')
	}
})

test('a check expression with a statement terminator is rejected even when the migration removes it again', async () => {
	const result = migrate({ executed: [], migrationsToExecute: [createThenRemoveCheckMigration] })
	await expect(result).rejects.toBeInstanceOf(InvalidSchemaError)
	await expect(result).rejects.toThrow('entities.Article.checks: [MODEL_INVALID_CHECK] Check constraint "terminated" expression must not contain ";".')
})

// A migration written against a schema the project never had: before, a bare Error made the request fail with no message.
const removeUnknownUniqueMigration: SchemaMigrationInput = {
	type: 'schema',
	version: '2026-01-02-100000',
	name: '2026-01-02-100000-remove-unique',
	formatVersion,
	modifications: [removeUniqueConstraintModification.createModification({ entityName: 'Article', constraintName: 'unique_Article_title_0ab1' })],
}

test('removing a unique constraint the schema does not have is rejected, naming the constraint and the entity', async () => {
	const baseMigration: SchemaMigrationInput = {
		type: 'schema',
		version: '2026-01-01-100000',
		name: '2026-01-01-100000-base',
		formatVersion,
		modifications: differ.diffSchemas(emptySchema, createSchema(Base)),
	}
	const result = migrate({ executed: [baseMigration], migrationsToExecute: [baseMigration, removeUnknownUniqueMigration] })
	await expect(result).rejects.toBeInstanceOf(InvalidSchemaError)
	await expect(result).rejects.toThrow(
		'2026-01-02-100000: Migration cannot be applied to the schema: \nUnique constraint named "unique_Article_title_0ab1" not found on entity Article',
	)
})

test('a removal sent before the migration creating the constraint, but older, is rejected as INVALID_SCHEMA when it runs', async () => {
	const baseMigration: SchemaMigrationInput = {
		type: 'schema',
		version: '2026-01-01-100000',
		name: '2026-01-01-100000-base',
		formatVersion,
		modifications: differ.diffSchemas(emptySchema, createSchema(Base)),
	}
	const createUnique: SchemaMigrationInput = {
		type: 'schema',
		version: '2026-01-03-100000',
		name: '2026-01-03-100000-create-unique',
		formatVersion,
		modifications: [
			createUniqueConstraintModification.createModification({ entityName: 'Article', unique: { fields: ['title'], name: 'unique_Article_title_0ab1' } }),
		],
	}
	// Validated in this order, the removal finds the constraint; executed by version, it runs first.
	const result = migrate({ executed: [baseMigration], migrationsToExecute: [createUnique, removeUnknownUniqueMigration] })
	await expect(result).rejects.toBeInstanceOf(InvalidSchemaError)
	await expect(result).rejects.toThrow(
		'2026-01-02-100000: Migration cannot be applied to the schema: \nUnique constraint named "unique_Article_title_0ab1" not found on entity Article',
	)
})

test('a snapshot removing a unique constraint the schema does not have is rejected before anything runs', async () => {
	const connection = new RecordingConnection()
	const result = createMigrator({ schema: emptySchema, meta: {} }, []).migrateFromSnapshot({
		db: createDb(connection),
		project: { slug: 'test', systemSchema: 'system' },
		stages: [],
		snapshot: { formatVersion, modifications: [...differ.diffSchemas(emptySchema, createSchema(Base)), ...removeUnknownUniqueMigration.modifications] },
		covers: [removeUnknownUniqueMigration],
	})
	await expect(result).rejects.toBeInstanceOf(InvalidSchemaError)
	await expect(result).rejects.toThrow('Unique constraint named "unique_Article_title_0ab1" not found on entity Article')
	expect(savedMigrationsOf(connection)).toHaveLength(0)
})
