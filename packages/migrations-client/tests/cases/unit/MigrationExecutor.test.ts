import { expect, test } from 'bun:test'
import { Acl, Schema } from '@contember/schema'
import { c, createSchema } from '@contember/schema-definition'
import { AllowAllPermissionFactory, emptySchema, SchemaValidator } from '@contember/schema-utils'
import { GraphQlClient } from '@contember/graphql-client'
import {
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
	SplitDeployRequiredError,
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

const run = async ({ executed, pending, later = [], server, target, isReplay, calls = [] }: {
	executed: Entry[]
	pending: Entry[]
	later?: Entry[]
	server: Schema
	target?: SchemaState
	isReplay?: boolean
	calls?: { versions: string[]; state: SchemaState | undefined }[]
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
	const client = new class extends SystemClient {
		constructor() {
			super(new GraphQlClient({ url: 'http://system.test' }))
		}
		override async getSchema() {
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
	await new MigrationExecutor(migrator).executeMigrations({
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
	for (const { state } of calls) {
		if (state && target) {
			expectRightsOfOneState(state.acl, server.acl, target.acl)
		}
	}
	return calls
}

/** Every root grant is one of the current or the target state, with the same predicate. An undefined `admin` may do everything. */
const expectRightsOfOneState = (acl: Acl.Schema, current: Acl.Schema, target: Acl.Schema) => {
	for (const [role, { entities }] of Object.entries(acl.roles)) {
		for (const [entity, { operations, predicates }] of Object.entries(entities)) {
			const isDeleteGiven = [current, target].some(({ roles }) => {
				return (role === 'admin' && !roles.admin) || roles[role]?.entities[entity]?.operations.delete === operations.delete
			})
			expect([role, entity, !operations.delete || isDeleteGiven]).toStrictEqual([role, entity, true])
			for (const operation of ['read', 'create', 'update'] as const) {
				for (const [field, predicate] of Object.entries(operations[operation] ?? {})) {
					const given = [current, target].some(({ roles }) => {
						if (role === 'admin' && !roles.admin) {
							return true
						}
						const permissions = roles[role]?.entities[entity]
						const givenPredicate = permissions?.operations[operation]?.[field]
						return givenPredicate === true
							|| (typeof predicate === 'string' && typeof givenPredicate === 'string'
								&& Bun.deepEquals(permissions?.predicates[givenPredicate], predicates[predicate]))
					})
					expect([role, entity, operation, field, predicate === false || given]).toStrictEqual([role, entity, operation, field, true])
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

test('the batch before a factory carries the rights to the model it leads to', async () => {
	const calls = await run({ executed: [init], pending: [add, fill, drop], server: initial, target: stateOf(final) })
	expect(calls.map(it => it.versions)).toStrictEqual([[add[0]], [fill[0]], [drop[0]]])
	expect(calls[0].state?.acl.roles.admin.entities).toMatchObject(withNote.acl.roles.admin.entities)
	expect(SchemaValidator.validate({ ...withNote, ...calls[0].state })).toStrictEqual([])
	expect(calls[1].state).toBeUndefined()
	expect(calls[2].state).toStrictEqual(stateOf(final))
})

test('a retry whose model migration is already executed pushes the rights before the factory', async () => {
	const calls = await run({ executed: [init, add], pending: [fill], server: { ...initial, model: withNote.model }, target: stateOf(withNote) })
	expect(calls.map(it => it.versions)).toStrictEqual([[], [fill[0]], []])
	expect(calls[0].state?.acl.roles.admin.entities).toMatchObject(withNote.acl.roles.admin.entities)
})

test('on a field that a later migration removes, admin keeps only what it has on the server', async () => {
	const restricted = withAdmin(createSchema(Initial), {
		entities: {
			Article: { predicates: { some: { title: { eq: 'a' } } }, operations: { read: { id: true, subtitle: true }, update: { subtitle: 'some' } } },
		},
	})
	const calls = await run({ executed: [init], pending: [add, fill, drop], server: restricted, target: stateOf(final) })
	const article = adminOf(calls[0].state)?.entities.Article.operations
	expect(article?.read?.subtitle).toBe(true)
	expect(article?.update?.subtitle).toBe('some')
	expect(article?.create?.subtitle).toBeUndefined()
})

test('a field that the target model has but the target admin may not read stays denied', async () => {
	const { slug, ...read } = final.acl.roles.admin.entities.Article.operations.read ?? {}
	const { create, update, delete: remove } = initial.acl.roles.admin.entities.Article.operations
	const target = withAdmin(createSchema(Final), { entities: { Article: { predicates: {}, operations: { read } } } })
	const calls = await run({ executed: [init], pending: [add, fill, drop], server: initial, target: stateOf(target) })
	expect(slug).toBe(true)
	expect(adminOf(calls[0].state)?.entities.Article.operations).toStrictEqual({ read: { ...read, subtitle: true }, create, update, delete: remove })
	expect(adminOf(calls[0].state)?.entities.Note).toBeUndefined()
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
		isReplay: true,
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
		isReplay: true,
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
	const calls = await run({ executed: [], pending: [init, misfit, add, fill], server: emptySchema, target: stateOf(withNote), isReplay: true })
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

	// The old right was to the renamed column.
	const before = await run({
		executed: [init],
		pending: [reuse, fill],
		server: withReader(initial, all),
		target: stateOf(withReader(initial, none)),
	})
	expect(before[0].state?.acl.roles.reader.entities.Article.operations.read).toStrictEqual({ title: true })

	// The new right is to the column that does not exist yet.
	const server = withAdmin(createSchema(Initial), { entities: { Article: none } })
	const after = await run({ executed: [init], pending: [fill, [`2024-01-04-130000`, reuse[1]]], server, target: stateOf(initial) })
	expect(adminOf(after[0].state)?.entities.Article.operations.read).toStrictEqual({ title: true, id: true })
})

const expectRefused = async (args: Parameters<typeof run>[0], settings: string[]) => {
	const calls: NonNullable<typeof args.calls> = []
	const error = await run({ ...args, calls }).then(() => null, (e: unknown) => e)
	expect(error instanceof SplitDeployRequiredError ? error.settings : error).toStrictEqual(settings)
	expect(calls).toStrictEqual([])
}
const editor = { variables: {}, stages: '*', entities: {} } as const
const withEditor = (schema: Schema, role: Partial<Acl.RolePermissions> = {}): Schema => ({
	...schema,
	acl: { ...schema.acl, roles: { ...schema.acl.roles, editor: { ...editor, ...role } } },
})

test('a run is refused before the first call when it changes more than the rights to entities', async () => {
	const site = { type: Acl.VariableType.entity, entityName: 'Article' } as const
	const cases: [server: Schema, target: Schema, setting: string][] = [
		[withAdmin(initial, { entities: initial.acl.roles.admin.entities, implicit: true }), withNote, 'roles.admin.implicit'],
		[initial, withAdmin(withNote, { stages: ['preview'] }), 'roles.admin.stages'],
		[initial, withAdmin(withNote, { variables: { site } }), 'roles.admin.variables'],
		[initial, withAdmin(withNote, { inherits: ['admin'] }), 'roles.admin.inherits'],
		[initial, withEditor(withNote), 'roles.editor'],
		[withEditor(initial), withNote, 'roles.editor'],
		[initial, createSchema(WithNote), 'roles.admin'],
		[withEditor(initial, { inherits: ['admin'] }), withEditor(withNote), 'roles.editor.inherits'],
		[withEditor(initial, { content: { assumeMembership: { admin: true } } }), withEditor(withNote), 'roles.editor.content'],
		[withEditor(initial, { tenant: { manage: { admin: true } } }), withEditor(withNote), 'roles.editor.tenant'],
		[withEditor(initial), withEditor(withNote, { s3: { '**': { read: true } } }), 'roles.editor.s3'],
	]
	for (const [server, target, setting] of cases) {
		await expectRefused({ executed: [init], pending: [add, fill], server, target: stateOf(target) }, [setting])
	}
})

test('a run is refused before the first call also for a later data migration', async () => {
	const lateFill: Entry = ['2024-01-05-120000', factory('2024-01-05-120000')]
	await expectRefused({ executed: [init], pending: [fill, add, lateFill], server: initial, target: stateOf(withEditor(withNote)) }, ['roles.editor'])
})

test('a run is refused when a role loses for a while the entity of its variable', async () => {
	const recreate = modelMigration('2024-01-02-130000', differ.diffSchemas(withNote, initial, { skipNonModelDiffers: true }))
	const recreated = modelMigration('2024-01-04-120000', differ.diffSchemas(initial, withNote, { skipNonModelDiffers: true }))
	const variables = { note: { type: Acl.VariableType.entity, entityName: 'Note' } } as const
	const server = withEditor(withAdmin(withNote, { entities: {} }), { variables })
	const target = withEditor(withAdmin(withNote, { entities: initial.acl.roles.admin.entities }), { variables })
	await expectRefused({ executed: [init, add], pending: [recreate, fill, recreated], server, target: stateOf(target) }, ['roles.editor.variables'])
})

test('a role with the same settings, and a changed one without a need of new rights, do not refuse the run', async () => {
	const links = { inherits: ['admin'], tenant: { invite: true, manage: { admin: true } } } as const
	const [same] = await run({
		executed: [init],
		pending: [add, fill],
		server: withEditor(initial, links),
		target: stateOf(withEditor(withNote, links)),
	})
	expect(adminOf(same.state)?.entities).toMatchObject(withNote.acl.roles.admin.entities)

	const [noNeed] = await run({ executed: [init], pending: [fill], server: initial, target: stateOf(withEditor(initial)) })
	expect(noNeed.state?.acl).toStrictEqual(initial.acl)

	// Nothing runs as admin here.
	const calls = await run({ executed: [init], pending: [add], server: initial, target: stateOf(withEditor(withNote)) })
	expect(calls.map(it => it.versions)).toStrictEqual([[add[0]]])
})

const withCustomPrimary = (schema: Schema): Schema => withAdmin(schema, { entities: new AllowAllPermissionFactory().create(schema.model, true) })
const importing = (customPrimary?: boolean): Partial<Acl.RolePermissions> => ({
	entities: { Article: { predicates: {}, operations: { create: { title: true }, ...(customPrimary === undefined ? {} : { customPrimary }) } } },
})

test('admin gets an early create right with its own setting of custom primary keys', async () => {
	const server = withEditor(withCustomPrimary(createSchema(Initial)), importing())
	const target = withEditor(withCustomPrimary(createSchema(WithNote)), importing())
	const [same] = await run({ executed: [init], pending: [add, fill], server, target: stateOf(target) })
	expect(adminOf(same.state)?.entities).toStrictEqual(target.acl.roles.admin.entities)

	// Only on the new entity.
	const { Note } = target.acl.roles.admin.entities
	const onlyNote = withAdmin(withNote, { entities: { ...withNote.acl.roles.admin.entities, Note } })
	const [added] = await run({ executed: [init], pending: [add, fill], server: initial, target: stateOf(onlyNote) })
	expect(adminOf(added.state)?.entities).toMatchObject(onlyNote.acl.roles.admin.entities)
})

test('a run is refused when admin alone does not decide on custom primary keys', async () => {
	const adminSetting = 'roles.admin.entities.Article.operations.customPrimary'
	const editorSetting = 'roles.editor.entities.Article.operations.customPrimary'
	const refuse = (server: Schema, target: Schema, settings: string[]) =>
		expectRefused({ executed: [init], pending: [add, fill], server, target: stateOf(target) }, settings)
	await refuse(initial, withCustomPrimary(createSchema(WithNote)), [adminSetting])
	await refuse(withCustomPrimary(createSchema(Initial)), withNote, [adminSetting])
	await refuse(initial, { ...withNote, acl: { ...withNote.acl, customPrimary: true } }, ['customPrimary', adminSetting])
	for (const value of [true, false]) {
		await refuse(withEditor(initial, importing(value)), withEditor(withNote, importing(value)), [editorSetting])
		await refuse(withEditor(initial, importing(value)), withEditor(withNote), [editorSetting])
		await refuse(withEditor(initial), withEditor(withNote, importing(value)), [editorSetting])
	}
})

test('a run that leaves migrations out ends with the current rights, also after a data migration', async () => {
	const calls = await run({ executed: [init], pending: [add, fill], later: [drop], server: initial, target: stateOf(final) })
	expect(calls.map(it => it.versions)).toStrictEqual([[add[0]], [fill[0]], []])
	expect(adminOf(calls[0].state)?.entities.Note).toBeDefined()
	expect(calls[2].state).toStrictEqual(stateOf(initial))

	const [refusable] = await run({ executed: [init], pending: [add], later: [drop], server: initial, target: stateOf(withEditor(final)) })
	expect(refusable.state).toStrictEqual(stateOf(initial))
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
		isReplay: true,
	})
	expect(calls[0].state?.actions.triggers.watch).toMatchObject({ watch: ['title'] })
})

test('a later migration that does not fit does not stop a run before it', async () => {
	const misfit = modelMigration('2024-01-05-120000', [{ modification: 'removeField', entityName: 'Gone', fieldName: 'gone' }])
	const calls = await run({ executed: [init], pending: [add], later: [misfit], server: initial, target: stateOf(withNote) })
	expect(calls.map(it => [it.versions, it.state?.acl])).toStrictEqual([[[add[0]], initial.acl]])
	await expect(run({ executed: [init], pending: [misfit, fill], server: initial, target: stateOf(withNote) })).rejects.toThrow(misfit[0])
})
