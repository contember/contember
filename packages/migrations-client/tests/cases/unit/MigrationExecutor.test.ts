import { expect, test } from 'bun:test'
import { Acl, Input, Schema } from '@contember/schema'
import { c, createSchema } from '@contember/schema-definition'
import { AllowAllPermissionFactory, emptySchema, SchemaValidator } from '@contember/schema-utils'
import { GraphQlClient } from '@contember/graphql-client'
import {
	DataMigrationFactoryError,
	Migration,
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
const toFile = ([version, content]: Entry): MigrationFile => ({ version, name: version, path: version, getContent: async () => content })
const toStatus = (entry: Entry): MigrationToExecuteOkStatus => {
	const localMigration = toFile(entry)
	return { state: MigrationState.TO_EXECUTE_OK, version: localMigration.version, name: localMigration.name, localMigration }
}

const run = async ({ executed, pending, later = [], server, target, refused, calls = [] }: {
	executed: Entry[]
	pending: Entry[]
	later?: Entry[]
	server: Schema
	target?: SchemaState
	/** The server refuses this migration. */
	refused?: string
	calls?: { versions: string[]; state: SchemaState | undefined }[]
}) => {
	const files = [...executed, ...pending, ...later].map(toFile)
	const manager = new class extends MigrationFilesManager {
		constructor() {
			super('/nonexistent', {})
		}
		override async readFiles() {
			return files
		}
	}()
	const client = new class extends SystemClient {
		constructor() {
			super(new GraphQlClient({ url: 'http://system.test' }))
		}
		override async getSchema() {
			return server
		}
		override async migrate(migrations: { version: string }[], force?: boolean, state?: SchemaState) {
			calls.push({ versions: migrations.map(it => it.version), state })
			if (migrations.some(it => it.version === refused)) {
				throw new Error('refused')
			}
		}
	}()
	await new MigrationExecutor(migrator).executeMigrations({
		client,
		migrations: pending.map(toStatus),
		laterMigrations: later.map(toStatus),
		schemaState: target,
		log: () => undefined,
		contentMigrationFactoryArgs: {
			apiToken: '',
			apiBaseUrl: '',
			projectName: '',
			schemaVersionBuilder: new SchemaVersionBuilder(new MigrationsResolver(manager), migrator, new SchemaStateManager('/nonexistent')),
		},
	})
	for (const { state } of calls) {
		if (state && state !== target) {
			expectNoNewRights(state.acl, server.acl)
		}
	}
	return calls
}

/** Every root grant is one that the server has, with the same predicate. An undefined `admin` may do everything. */
const expectNoNewRights = (acl: Acl.Schema, current: Acl.Schema) => {
	for (const [role, { entities }] of Object.entries(acl.roles)) {
		expect(Object.keys(current.roles)).toContain(role)
		for (const [entity, { operations, predicates }] of Object.entries(entities)) {
			const given = current.roles[role].entities[entity]
			expect([role, entity, operations.delete || given?.operations.delete]).toStrictEqual([role, entity, given?.operations.delete])
			for (const operation of ['read', 'create', 'update'] as const) {
				for (const [field, predicate] of Object.entries(operations[operation] ?? {})) {
					const givenPredicate = given?.operations[operation]?.[field]
					const isGiven = predicate === false || (predicate === true ? givenPredicate === true : typeof givenPredicate === 'string'
						&& Bun.deepEquals(given?.predicates[givenPredicate], predicates[predicate]))
					expect([role, entity, operation, field, isGiven]).toStrictEqual([role, entity, operation, field, true])
				}
			}
		}
	}
}

const adminOf = (state: SchemaState | undefined) => state?.acl.roles.admin

test('without schema state mode, no batch carries a state', async () => {
	const calls = await run({ executed: [init], pending: [add, fill, drop], server: initial })
	expect(calls).toStrictEqual([
		{ versions: [add[0]], state: undefined },
		{ versions: [fill[0]], state: undefined },
		{ versions: [drop[0]], state: undefined },
	])
})

test('no role gets a right before the last batch, not even admin to what the run creates', async () => {
	const calls = await run({ executed: [init], pending: [add, fill, drop], server: initial, target: stateOf(final) })
	expect(calls.map(it => it.versions)).toStrictEqual([[add[0]], [fill[0]], [drop[0]]])
	expect(calls[0].state).toStrictEqual(stateOf(initial))
	expect(SchemaValidator.validate({ ...withNote, ...calls[0].state })).toStrictEqual([])
	expect(calls[1].state).toBeUndefined()
	expect(calls[2].state).toStrictEqual(stateOf(final))
})

test('a retry whose model migration is already executed runs with the same rights as before', async () => {
	const calls = await run({ executed: [init, add], pending: [fill], server: { ...initial, model: withNote.model }, target: stateOf(withNote) })
	expect(calls.map(it => it.versions)).toStrictEqual([[], [fill[0]], []])
	expect(calls[0].state).toStrictEqual(stateOf(initial))
})

test('an admin that the server does not define stays undefined, and so unrestricted, until the last batch', async () => {
	const calls = await run({ executed: [init], pending: [add, fill, drop], server: createSchema(Initial), target: stateOf(final) })
	expect(adminOf(calls[0].state)).toBeUndefined()
	expect(calls[2].state).toStrictEqual(stateOf(final))
})

test('validation, actions and settings change only with the last batch', async () => {
	const target: SchemaState = {
		...stateOf(withNote),
		validation: { Article: { title: [{ validator: { operation: 'defined', args: [] }, message: { text: 'Required' } }] } },
		settings: { content: { uuidVersion: 7 } },
	}
	const calls = await run({ executed: [init], pending: [add, fill], server: initial, target })
	expect(calls[0].state).toMatchObject({ validation: {}, settings: {} })
	expect(calls.at(-1)?.state).toStrictEqual(target)
})

test('a replayed history has no rights, and an unrestricted admin, until the last batch', async () => {
	const triggers = { watch: { type: 'watch', name: 'watch', entity: 'Article', target: 'hook', watch: ['subtitle'] } } as const
	const targets = { hook: { type: 'webhook', name: 'hook', url: 'http://localhost' } } as const
	const watched: Schema = {
		...initial,
		acl: { roles: { ...initial.acl.roles, reader: { variables: {}, stages: '*', entities: initial.acl.roles.admin.entities } } },
		actions: { triggers, targets },
	}
	const initWithRights: Entry = [init[0], schemaMigration(init[0], emptySchema, watched, false)]
	const lateFill: Entry = ['2024-01-05-120000', factory('2024-01-05-120000')]
	// Of a branch from before the switch, merged later.
	const rights: Entry = ['2024-01-06-120000', schemaMigration('2024-01-06-120000', initial, withAdmin(createSchema(Initial), { debug: true }), false)]
	const calls = await run({
		executed: [],
		pending: [initWithRights, add, fill, drop, lateFill, rights],
		server: emptySchema,
		target: stateOf(final),
	})
	expect(calls.map(it => [it.versions, it.state?.acl])).toStrictEqual([
		[[init[0], add[0]], emptySchema.acl],
		[[fill[0]], undefined],
		[[drop[0]], emptySchema.acl],
		[[lateFill[0]], undefined],
		[[rights[0]], final.acl],
	])
	expect(calls[0].state?.actions).toStrictEqual({ triggers, targets })
	expect(SchemaValidator.validate({ ...final, ...calls[2].state })).toStrictEqual([])
})

test('--until on a replay leaves no rights of the history behind', async () => {
	const open: Schema = {
		...initial,
		acl: { roles: { ...initial.acl.roles, reader: { variables: {}, stages: '*', entities: initial.acl.roles.admin.entities } } },
	}
	const calls = await run({
		executed: [],
		pending: [[init[0], schemaMigration(init[0], emptySchema, open, false)]],
		later: [add],
		server: emptySchema,
		target: stateOf(withNote),
	})
	expect(calls.map(it => it.state?.acl)).toStrictEqual([emptySchema.acl])
})

test('a rights migration that does not fit is left out of a replay', async () => {
	const misfit: Entry = ['2024-01-01-130000', {
		type: 'schema',
		version: '2024-01-01-130000',
		name: '2024-01-01-130000',
		formatVersion: VERSION_LATEST,
		modifications: [{ modification: 'patchValidationSchema', patch: [{ op: 'replace', path: '/Gone/title', value: [] }] }],
	}]
	const calls = await run({ executed: [], pending: [init, misfit, add, fill], server: emptySchema, target: stateOf(withNote) })
	expect(calls.map(it => it.versions)).toStrictEqual([[init[0], misfit[0], add[0]], [fill[0]], []])
})

const withReader = (schema: Schema, reader: Acl.EntityPermissions): Schema => ({
	...schema,
	acl: { roles: { ...schema.acl.roles, reader: { variables: {}, stages: '*', entities: { Article: reader } } } },
})

test('a role gets a rule about a new field only at the end, when the data migration has filled it', async () => {
	const own = { predicates: { a: { title: { eq: 'a' } } }, operations: { read: { title: 'a' } } }
	const server = withReader(initial, own)
	const target = withReader(withNote, { predicates: { empty: { slug: { isNull: true } } }, operations: { read: { title: 'empty' } } })
	const calls = await run({ executed: [init], pending: [add, fill], server, target: stateOf(target) })
	expect(calls[0].state?.acl.roles.reader.entities.Article).toStrictEqual(own)
	expect(calls.at(-1)?.state).toStrictEqual(stateOf(target))
})

const modelMigration = (version: string, modifications: Migration.Modification[]): Entry => [version, {
	type: 'schema',
	version,
	name: version,
	formatVersion: VERSION_LATEST,
	modifications,
}]
const renameSubtitle = { modification: 'updateFieldName', entityName: 'Article', fieldName: 'subtitle', newFieldName: 'internal' }
const createSubtitle = {
	modification: 'createColumn',
	entityName: 'Article',
	field: { name: 'subtitle', columnName: 'subtitle_new', type: 'String', columnType: 'text', nullable: true },
}

test('a right does not pass to another field of the same name', async () => {
	const all = { predicates: {}, operations: { read: { title: true, subtitle: true } } }
	const none = { predicates: {}, operations: { read: { title: true } } }
	const reuse = modelMigration('2024-01-02-130000', [renameSubtitle, createSubtitle])

	const calls = await run({
		executed: [init],
		pending: [reuse, fill],
		server: withReader(initial, all),
		target: stateOf(withReader(initial, none)),
	})
	expect(calls[0].state?.acl.roles.reader.entities.Article.operations.read).toStrictEqual({ title: true })
})

namespace Tagged {
	export class Article {
		title = c.stringColumn()
		tags = c.manyHasMany(Tag)
	}
	export class Tag {
		articles = c.manyHasOne(Article)
	}
}
namespace Joined {
	export class ArticleTag {
		article = c.manyHasOne(Article, 'tags').notNull().cascadeOnDelete()
		tag = c.manyHasOne(Tag).notNull().cascadeOnDelete()
	}
	export class Article {
		title = c.stringColumn()
		tags = c.oneHasMany(ArticleTag, 'article')
	}
	export class Tag {
		articles = c.manyHasOne(Article)
	}
}

test('a right does not pass to a relation of the same name that leads to another entity, but survives a rename of its entity', async () => {
	const tagged = createSchema(Tagged)
	const { ArticleTag, Article } = createSchema(Joined).model.entities
	const server = withReader(tagged, {
		predicates: { notSecret: { not: { tags: { id: { eq: '00000000-0000-0000-0000-000000000001' } } } } },
		operations: { read: { title: 'notSecret', tags: true } },
	})
	const convert = modelMigration('2024-01-02-120000', [{
		modification: 'convertManyHasManyToJoiningEntity',
		entityName: 'Article',
		fieldName: 'tags',
		joiningEntity: ArticleTag,
		sourceInverseSide: Article.fields.tags,
	}])
	const [converted] = await run({ executed: [init], pending: [convert, fill], server, target: stateOf(server) })
	expect(converted.state?.acl.roles.reader.entities.Article).toStrictEqual({ predicates: {}, operations: { read: { title: false } } })

	const rename = modelMigration('2024-01-02-120000', [{ modification: 'updateEntityName', entityName: 'Tag', newEntityName: 'Label' }])
	const [renamed] = await run({ executed: [init], pending: [rename, fill], server, target: stateOf(server) })
	expect(renamed.state?.acl.roles.reader).toStrictEqual(server.acl.roles.reader)
})

const getLateRights = (server: Schema, target: Schema, pending: Entry[], later: Entry[] = []) => {
	const client = new class extends SystemClient {
		constructor() {
			super(new GraphQlClient({ url: 'http://system.test' }))
		}
		override async getSchema() {
			return server
		}
	}()
	return new MigrationExecutor(migrator).findLateRights({
		client,
		migrations: pending.map(toStatus),
		laterMigrations: later.map(toStatus),
		schemaState: stateOf(target),
	})
}

test('names what the run creates before a factory, also when a later migration removes it', async () => {
	const lateFill: Entry = ['2024-01-05-120000', factory('2024-01-05-120000')]
	const dropNote = modelMigration('2024-01-04-120000', [{ modification: 'removeEntity', entityName: 'Note' }])
	expect(await getLateRights(initial, withAdmin(createSchema(WithNote), { entities: {} }), [fill, add, lateFill, dropNote]))
		.toStrictEqual([{ migration: lateFill[0], rights: ['Article.slug', 'Note'] }])
})

test('on a retry still names a field that only this run has', async () => {
	const server = { ...initial, model: withNote.model }
	const target = withAdmin(createSchema(Initial))
	const dropNew = modelMigration('2024-01-04-120000', differ.diffSchemas(withNote, target, { skipNonModelDiffers: true }))
	const expected = [{ migration: fill[0], rights: ['Article.slug', 'Note.id', 'Note.text'] }]
	expect(await getLateRights(server, target, [fill, dropNew])).toStrictEqual(expected)
	expect(await getLateRights(server, target, [fill], [dropNew])).toStrictEqual(expected)
})

test('names a right that admin loses with a removed field, also when it keeps a narrower one', async () => {
	const { Article } = withAdmin(createSchema(Final)).acl.roles.admin.entities
	const conditional = (predicate: Acl.PredicateDefinition): Acl.EntityPermissions => ({
		predicates: { some: predicate },
		operations: { read: { title: 'some' } },
	})
	const own = conditional({ subtitle: { eq: 'public' } })
	const inherited: Acl.RolePermissions = { variables: {}, stages: '*', entities: { Article: conditional({ title: { eq: 'x' } }) } }
	const dropSubtitle = modelMigration('2024-01-02-120000', [{ modification: 'removeField', entityName: 'Article', fieldName: 'subtitle' }])
	const target = withAdmin(createSchema(Final), { entities: { Article: { ...Article, operations: {} } } })
	const others: Acl.Roles[] = [{}, { base: inherited }]
	for (const roles of others) {
		const server = withAdmin(createSchema(Initial), { inherits: Object.keys(roles), entities: { Article: own } })
		expect(await getLateRights({ ...server, acl: { roles: { ...server.acl.roles, ...roles } } }, target, [dropSubtitle, fill]))
			.toStrictEqual([{ migration: fill[0], rights: ['Article.title'] }])
	}
})

test('names a missing stage and a change of variables of admin', async () => {
	const withFallback = (fallback: Input.Condition) =>
		withAdmin(createSchema(Initial), { variables: { scope: { type: Acl.VariableType.condition, fallback } } })
	expect(await getLateRights(withFallback({ never: true }), withFallback({ always: true }), [fill]))
		.toStrictEqual([{ migration: fill[0], rights: ['admin.variables'] }])
	const onStages = (stages: Acl.StagesDefinition) => withAdmin(createSchema(Initial), { stages })
	for (const [server, target] of [[['dev'], '*'], [['dev'], ['live']]] as const) {
		expect(await getLateRights(onStages(server), onStages(target), [fill])).toStrictEqual([{ migration: fill[0], rights: ['admin.stages'] }])
	}
	for (const [server, target] of [['*', ['live']], [['a', 'b'], ['b', 'a']]] as const) {
		expect(await getLateRights(onStages(server), onStages(target), [fill])).toStrictEqual([])
	}
})

test('an undefined admin lacks nothing', async () => {
	expect(await getLateRights(createSchema(Initial), withNote, [add, fill])).toStrictEqual([])
})

test('names the entities and fields to which only the new state gives admin a right', async () => {
	const conditional = (predicate: Acl.PredicateDefinition | true): Partial<Acl.RolePermissions> => ({
		entities: {
			Article: {
				predicates: predicate === true ? {} : { some: predicate },
				operations: { read: { id: true, title: predicate === true ? true : 'some', subtitle: true } },
			},
		},
	})
	const all = withAdmin(createSchema(Initial), conditional(true))
	const some = withAdmin(createSchema(Initial), conditional({ title: { eq: 'a' }, subtitle: { eq: 'b' } }))
	const sameSome = withAdmin(createSchema(Initial), conditional({ subtitle: { eq: 'b' }, title: { eq: 'a' } }))
	const withOperations = (operations: Acl.EntityOperations): Schema => {
		const { Article } = all.acl.roles.admin.entities
		return withAdmin(createSchema(Initial), { entities: { Article: { ...Article, operations: { ...Article.operations, ...operations } } } })
	}
	const inheriting: Schema = {
		...all,
		acl: { roles: { admin: { ...all.acl.roles.admin, inherits: ['remover'] }, remover: withOperations({ delete: true }).acl.roles.admin } },
	}
	const cases: [server: Schema, target: Schema, rights: string[]][] = [
		[all, all, []],
		[all, some, []],
		[some, sameSome, []],
		[some, all, ['Article.title']],
		[withAdmin(createSchema(Initial), { entities: {} }), all, ['Article.id', 'Article.title', 'Article.subtitle']],
		[all, withOperations({ delete: true }), ['Article']],
		[all, inheriting, ['Article']],
		[inheriting, withOperations({ delete: true }), []],
		[all, withOperations({ customPrimary: true }), ['Article']],
		[all, { ...all, acl: { ...all.acl, customPrimary: true } }, ['Article']],
		[withOperations({ noRoot: ['read'] }), all, ['Article.id', 'Article.title', 'Article.subtitle']],
		[all, withOperations({ through: { read: { title: true } } }), []],
		[all, withOperations({ update: { title: true } }), ['Article.title']],
		[all, createSchema(Initial), ['Article', 'Article.id', 'Article.title', 'Article.subtitle']],
	]
	for (const [server, target, rights] of cases) {
		expect(await getLateRights(server, target, [fill])).toStrictEqual(rights.length > 0 ? [{ migration: fill[0], rights }] : [])
	}
})

test('a factory that fails tells what ran and which rights it did not have, and sends nothing more', async () => {
	const cause = new Error('not authorized')
	const failing: Entry = [fill[0], { type: 'factory', factory: () => Promise.reject(cause) }]
	const calls: { versions: string[]; state: SchemaState | undefined }[] = []
	const fail = (server: Schema, target?: SchemaState) =>
		run({ executed: [init], pending: [add, failing, drop], server, target, calls }).then(() => null, (e: unknown) => e)

	const error = await fail(initial, stateOf(final))
	expect(error instanceof DataMigrationFactoryError ? { ...error, cause: error.cause } : error)
		.toStrictEqual({ migration: fill[0], executed: [add[0]], pending: [fill[0], drop[0]], lateRights: ['Article.slug', 'Note'], cause })
	expect(calls).toStrictEqual([{ versions: [add[0]], state: stateOf(initial) }])

	expect(await fail(initial)).toBe(cause)
})

test('a query returned by a factory that fails ends the run the same way', async () => {
	const calls: { versions: string[]; state: SchemaState | undefined }[] = []
	const error = await run({ executed: [init], pending: [add, fill, drop], server: initial, target: stateOf(final), calls, refused: fill[0] }).then(
		() => null,
		(e: unknown) => e,
	)
	expect(error instanceof DataMigrationFactoryError ? error.executed : error).toStrictEqual([add[0]])
	expect(calls.map(it => it.versions)).toStrictEqual([[add[0]], [fill[0]]])
})

test('only an empty project follows the actions and validation of the migrations, not one after a snapshot', async () => {
	const required = { validator: { operation: 'defined', args: [] }, message: { text: 'Required' } } as const
	const old: Entry = modelMigration('2024-01-02-120000', [
		{ modification: 'updateValidationSchema', schema: { Article: { title: [required] } } },
		// Its target is in a migration that the snapshot covers, but not in the snapshot.
		{ modification: 'createTrigger', trigger: { type: 'watch', name: 'watch', entity: 'Article', target: 'hook', watch: ['title'] } },
	])
	const [batch] = await run({ executed: [init], pending: [old, fill], server: createSchema(Initial), target: stateOf(initial) })
	expect(batch.state).toStrictEqual(stateOf(createSchema(Initial)))
	const createHook = modelMigration('2024-01-01-130000', [{
		modification: 'createTarget',
		target: { type: 'webhook', name: 'hook', url: 'http://localhost' },
	}])
	const [replayed] = await run({ executed: [], pending: [init, createHook, old, fill], server: emptySchema, target: stateOf(initial) })
	expect(replayed.state).toMatchObject({ validation: { Article: { title: [required] } }, actions: { triggers: { watch: { name: 'watch' } } } })

	const [withoutHook] = await run({ executed: [], pending: [init, old, fill], server: emptySchema, target: stateOf(initial) })
	expect(withoutHook.state?.actions).toStrictEqual({ targets: {}, triggers: {} })
})

test('a run that leaves migrations out ends with the current rights, also after a data migration', async () => {
	const calls = await run({ executed: [init], pending: [add, fill], later: [drop], server: initial, target: stateOf(final) })
	expect(calls.map(it => it.versions)).toStrictEqual([[add[0]], [fill[0]], []])
	expect(calls[2].state).toStrictEqual(stateOf(initial))

	const [modelOnly] = await run({ executed: [init], pending: [add], later: [drop], server: initial, target: stateOf(final) })
	expect(modelOnly.state).toStrictEqual(stateOf(initial))
})

test('a predicate that a new column type makes invalid is denied', async () => {
	const server = withReader(initial, { predicates: { a: { subtitle: { eq: 'a' } } }, operations: { read: { title: 'a' } } })
	const toInt = modelMigration('2024-01-02-120000', [{
		modification: 'updateColumnDefinition',
		entityName: 'Article',
		fieldName: 'subtitle',
		definition: { type: 'Integer', columnType: 'integer', nullable: true },
	}])
	const calls = await run({ executed: [init], pending: [toInt, fill], server, target: stateOf(initial) })
	expect(calls[0].state?.acl.roles.reader.entities.Article).toStrictEqual({ predicates: {}, operations: { read: { title: false } } })
})

test('a replay applies the patches of a trigger to the trigger as it was, and sends it without removed fields', async () => {
	const watching = (schema: Schema, watch: string[]): Schema => ({
		...schema,
		actions: {
			triggers: { watch: { type: 'watch', name: 'watch', entity: 'Article', target: 'hook', watch } },
			targets: { hook: { type: 'webhook', name: 'hook', url: 'http://localhost' } },
		},
	})
	const watched = watching(initial, ['subtitle', 'title', 'id'])
	const dropSubtitle = modelMigration('2024-01-02-120000', [{ modification: 'removeField', entityName: 'Article', fieldName: 'subtitle' }])
	const unwatchId = modelMigration('2024-01-02-130000', [{
		modification: 'patchTrigger',
		triggerName: 'watch',
		patch: [{ op: 'remove', path: '/watch/2' }],
	}])
	const calls = await run({
		executed: [],
		pending: [[init[0], schemaMigration(init[0], emptySchema, watched, false)], dropSubtitle, unwatchId, fill],
		server: emptySchema,
		target: stateOf(final),
	})
	expect(calls[0].state?.actions.triggers.watch).toMatchObject({ watch: ['title'] })
})

test('a later migration that does not fit does not stop a run before it', async () => {
	const misfit = modelMigration('2024-01-05-120000', [{ modification: 'removeField', entityName: 'Gone', fieldName: 'gone' }])
	const calls = await run({ executed: [init], pending: [add], later: [misfit], server: initial, target: stateOf(withNote) })
	expect(calls.map(it => [it.versions, it.state?.acl])).toStrictEqual([[[add[0]], initial.acl]])
	await expect(run({ executed: [init], pending: [misfit, fill], server: initial, target: stateOf(withNote) })).rejects.toThrow(misfit[0])
})
