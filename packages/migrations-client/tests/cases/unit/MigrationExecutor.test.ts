import { expect, test } from 'bun:test'
import { Acl, Schema } from '@contember/schema'
import { c, createSchema } from '@contember/schema-definition'
import { AllowAllPermissionFactory, emptySchema, SchemaValidator } from '@contember/schema-utils'
import { GraphQlClient } from '@contember/graphql-client'
import {
	MigrationContent,
	MigrationExecutor,
	MigrationFile,
	MigrationFilesManager,
	MigrationsResolver,
	MigrationState,
	MigrationToExecuteOkStatus,
	ModificationHandlerFactory,
	SchemaDiffer,
	SchemaMigrator,
	SchemaState,
	SchemaStateManager,
	SchemaVersionBuilder,
	SystemClient,
	VERSION_LATEST,
} from '../../../src/index.js'

const migrator = new SchemaMigrator(new ModificationHandlerFactory(ModificationHandlerFactory.defaultFactoryMap))
const differ = new SchemaDiffer(migrator)

namespace Initial {
	export class Article {
		title = c.stringColumn()
		subtitle = c.stringColumn()
	}
}

namespace WithNote {
	export class Article {
		title = c.stringColumn()
		subtitle = c.stringColumn()
		slug = c.stringColumn()
	}
	export class Note {
		text = c.stringColumn()
	}
}

namespace Final {
	export class Article {
		title = c.stringColumn()
		slug = c.stringColumn()
	}
	export class Note {
		text = c.stringColumn()
	}
}

const withAdmin = (schema: Schema, admin: Partial<Acl.RolePermissions> = {}): Schema => ({
	...schema,
	acl: { roles: { admin: { variables: {}, stages: '*', entities: new AllowAllPermissionFactory().create(schema.model), ...admin } } },
})

const initial = withAdmin(createSchema(Initial))
const withNote = withAdmin(createSchema(WithNote))
const final = withAdmin(createSchema(Final))
const stateOf = SchemaStateManager.schemaStateFromSchema

const schemaMigration = (version: string, from: Schema, to: Schema, skipNonModelDiffers = true): MigrationContent => ({
	type: 'schema',
	version,
	name: version,
	formatVersion: VERSION_LATEST,
	modifications: differ.diffSchemas(from, to, { skipNonModelDiffers }),
})
const factory = (version: string): MigrationContent => ({
	type: 'factory',
	factory: async () => ({ type: 'content', version, name: version, queries: [] }),
})

const init = ['2024-01-01-120000', schemaMigration('2024-01-01-120000', emptySchema, initial)] as const
const add = ['2024-01-02-120000', schemaMigration('2024-01-02-120000', initial, withNote)] as const
const fill = ['2024-01-03-120000', factory('2024-01-03-120000')] as const
const drop = ['2024-01-04-120000', schemaMigration('2024-01-04-120000', withNote, final)] as const

type Entry = readonly [version: string, content: MigrationContent]

const run = async ({ executed, pending, later = [], server, target, isReplay }: {
	executed: Entry[]
	pending: Entry[]
	later?: Entry[]
	server: SchemaState
	target?: SchemaState
	isReplay?: boolean
}) => {
	const files = [...executed, ...pending, ...later].map(([version, content]): MigrationFile => ({
		version,
		name: version,
		path: version,
		getContent: async () => content,
	}))
	const manager = new class extends MigrationFilesManager {
		constructor() {
			super('/nonexistent', {})
		}
		override async readFiles() {
			return files
		}
	}()
	const calls: { versions: string[]; state: SchemaState | undefined }[] = []
	const client = new class extends SystemClient {
		constructor() {
			super(new GraphQlClient({ url: 'http://system.test' }))
		}
		override async getSchemaState() {
			return server
		}
		override async migrate(migrations: { version: string }[], force?: boolean, state?: SchemaState) {
			calls.push({ versions: migrations.map(it => it.version), state })
		}
	}()
	const toStatus = ([version]: Entry): MigrationToExecuteOkStatus => {
		const localMigration = files.find(it => it.version === version)
		if (!localMigration) {
			throw new Error(`Unknown migration ${version}`)
		}
		return { state: MigrationState.TO_EXECUTE_OK, version, name: version, localMigration }
	}
	await new MigrationExecutor().executeMigrations({
		client,
		migrations: pending.map(toStatus),
		laterMigrations: later.map(toStatus),
		schemaState: target,
		isReplay,
		log: () => undefined,
		contentMigrationFactoryArgs: {
			apiToken: '',
			apiBaseUrl: '',
			projectName: '',
			schemaVersionBuilder: new SchemaVersionBuilder(new MigrationsResolver(manager), migrator, new SchemaStateManager('/nonexistent')),
		},
	})
	return calls
}

const adminOf = (state: SchemaState | undefined) => state?.acl.roles.admin

test('without schema state mode, no batch carries a state', async () => {
	const calls = await run({ executed: [init], pending: [add, fill, drop], server: stateOf(initial) })
	expect(calls).toStrictEqual([
		{ versions: [add[0]], state: undefined },
		{ versions: [fill[0]], state: undefined },
		{ versions: [drop[0]], state: undefined },
	])
})

test('the batch before a factory carries the rights to the model it leads to', async () => {
	const calls = await run({ executed: [init], pending: [add, fill, drop], server: stateOf(initial), target: stateOf(final) })
	expect(calls.map(it => it.versions)).toStrictEqual([[add[0]], [fill[0]], [drop[0]]])
	expect(calls[0].state?.acl.roles.admin.entities).toMatchObject(withNote.acl.roles.admin.entities)
	expect(SchemaValidator.validate({ ...withNote, ...calls[0].state })).toStrictEqual([])
	expect(calls[1].state).toBeUndefined()
	expect(calls[2].state).toStrictEqual(stateOf(final))
})

test('a retry whose model migration is already executed pushes the rights before the factory', async () => {
	const calls = await run({ executed: [init, add], pending: [fill], server: stateOf(initial), target: stateOf(withNote) })
	expect(calls.map(it => it.versions)).toStrictEqual([[], [fill[0]], []])
	expect(calls[0].state?.acl).toStrictEqual(withNote.acl)
})

test('on a field that a later migration removes, admin keeps only what it has on the server', async () => {
	const restricted = withAdmin(createSchema(Initial), {
		entities: {
			Article: { predicates: { some: { title: { eq: 'a' } } }, operations: { read: { id: true, subtitle: true }, update: { subtitle: 'some' } } },
		},
	})
	const calls = await run({ executed: [init], pending: [add, fill, drop], server: stateOf(restricted), target: stateOf(final) })
	const article = adminOf(calls[0].state)?.entities.Article.operations
	expect(article?.read?.subtitle).toBe(true)
	expect(article?.update?.subtitle).toBeUndefined()
	expect(article?.create?.subtitle).toBeUndefined()
})

test('a field that the target model has but the target admin may not read stays denied', async () => {
	const { slug, ...read } = final.acl.roles.admin.entities.Article.operations.read ?? {}
	const target = withAdmin(createSchema(Final), { entities: { Article: { predicates: {}, operations: { read } } } })
	const calls = await run({ executed: [init], pending: [add, fill, drop], server: stateOf(initial), target: stateOf(target) })
	expect(slug).toBe(true)
	expect(adminOf(calls[0].state)?.entities.Article.operations.read).toStrictEqual({ ...read, subtitle: true })
	expect(adminOf(calls[0].state)?.entities.Note).toBeUndefined()
})

test('an admin that the server does not define stays undefined, and so unrestricted, until the last batch', async () => {
	const calls = await run({ executed: [init], pending: [add, fill, drop], server: stateOf(createSchema(Initial)), target: stateOf(final) })
	expect(adminOf(calls[0].state)).toBeUndefined()
	expect(calls[2].state).toStrictEqual(stateOf(final))
})

test('validation, actions and settings change only with the last batch', async () => {
	const target: SchemaState = {
		...stateOf(withNote),
		validation: { Article: { title: [{ validator: { operation: 'defined', args: [] }, message: { text: 'Required' } }] } },
		settings: { content: { uuidVersion: 7 } },
	}
	const calls = await run({ executed: [init], pending: [add, fill], server: stateOf(initial), target })
	expect(calls[0].state).toMatchObject({ validation: {}, settings: {} })
	expect(calls.at(-1)?.state).toStrictEqual(target)
})

test('a replayed history has the rights of its migrations up to the last one that changes them', async () => {
	const initWithRights: Entry = [init[0], schemaMigration(init[0], emptySchema, initial, false)]
	const rights: Entry = ['2024-01-03-130000', schemaMigration('2024-01-03-130000', initial, withAdmin(createSchema(Initial), { debug: true }), false)]
	const lateFill: Entry = ['2024-01-05-120000', factory('2024-01-05-120000')]
	const calls = await run({
		executed: [],
		pending: [initWithRights, add, fill, rights, drop, lateFill],
		server: stateOf(emptySchema),
		target: stateOf(final),
		isReplay: true,
	})
	expect(calls.map(it => [it.versions, it.state !== undefined])).toStrictEqual([
		[[init[0], add[0]], false],
		[[fill[0]], false],
		[[rights[0], drop[0]], true],
		[[lateFill[0]], false],
		[[], true],
	])
	expect(adminOf(calls[2].state)).toBeUndefined()
})

test('a run that leaves migrations out ends with the rights to the model it reached', async () => {
	const calls = await run({ executed: [init], pending: [add], later: [drop], server: stateOf(initial), target: stateOf(final) })
	expect(calls).toHaveLength(1)
	expect(adminOf(calls[0].state)?.entities).toMatchObject(withNote.acl.roles.admin.entities)
})
