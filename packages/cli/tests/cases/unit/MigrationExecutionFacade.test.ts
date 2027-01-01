import { afterEach, beforeAll, beforeEach, expect, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { setColorsEnabled } from '@contember/cli-common'
import { GraphQlClient, GraphQlClientError } from '@contember/graphql-client'
import {
	DataMigrationFactoryError,
	ExecutedMigrationInfo,
	isSchemaMigration,
	JsLoader,
	JsonLoader,
	MigrateError,
	MigrateErrorCode,
	MigrationDescriber,
	MigrationExecutor,
	MigrationFilesManager,
	MigrationParser,
	MigrationsResolver,
	MigrationsStatusResolver,
	ModificationHandlerFactory,
	SchemaDiffer,
	SchemaMigrator,
	SchemaState,
	SchemaStateManager,
	SchemaVersionBuilder,
	SnapshotFile,
	SnapshotManager,
	SystemClient,
	VERSION_LATEST,
} from '@contember/migrations-client'
import { emptySchema } from '@contember/schema-utils'
import { c, createSchema } from '@contember/schema-definition'
import { calculateMigrationChecksum, Migration, updateAclSchemaModification } from '@contember/schema-migrations'
import { CliError, ExitCode } from '@contember/cli-common'
import { MigrationExecutionFacade } from '../../../src/lib/migrations/MigrationExecutionFacade.js'
import { MigrationPrinter } from '../../../src/lib/migrations/MigrationPrinter.js'
import { MigrationSnapshotFacade } from '../../../src/lib/migrations/MigrationSnapshotFacade.js'
import { MigrationsStatusFacade } from '../../../src/lib/migrations/MigrationsStatusFacade.js'
import { RemoteProject } from '../../../src/lib/project/RemoteProject.js'
import { RemoteProjectProvider } from '../../../src/lib/project/RemoteProjectProvider.js'
import { SystemClientProvider } from '../../../src/lib/SystemClientProvider.js'
import { TenantClientProvider } from '../../../src/lib/TenantClientProvider.js'
import { TenantApiTransport } from '../../../src/lib/tenant/TenantApiTransport.js'
import { TenantCreateProjectDetails, TenantCreateProjectResult, TenantProjectClient } from '../../../src/lib/tenant/clients/TenantProjectClient.js'
import { createTestOutput } from '../../../../cli-common/tests/lib/testOutput.js'
import { Acl, Actions, JSONObject, Schema } from '@contember/schema'
import { UndefinedActionsVariablesChecker } from '../../../src/lib/actions/UndefinedActionsVariablesChecker.js'
import { staticTokenCredentials } from '../../../src/lib/credentials/ApiCredentials.js'
import type { EnvelopeCoverageResult } from '../../../src/lib/tenant/workloadIdentity/envelopeCoverage.js'
import type { RemoteWorkloadIdentityTrust } from '../../../src/lib/tenant/workloadIdentity/model.js'

type Event =
	| { type: 'create-project'; details: TenantCreateProjectDetails | undefined }
	| { type: 'list-executed' }
	| { type: 'has-state' }
	| { type: 'snapshot-lookup' }
	| { type: 'snapshot-build' }
	| { type: 'snapshot-apply'; schemaState: SchemaState | undefined }
	| { type: 'execute-migrations'; schemaState: SchemaState | undefined; later: string[] }
	| { type: 'list-variables' }

class RecordingSystemClient extends SystemClient {
	constructor(
		private readonly events: Event[],
		private readonly executedMigrations: ExecutedMigrationInfo[],
		/** Also when the snapshot is refused, because another run was faster. */
		private readonly executedBySnapshot: ExecutedMigrationInfo[],
		private readonly missingUntilCreated: boolean,
		private readonly rejection: MigrateError | undefined,
		private readonly schema: Schema,
		private readonly schemaState: boolean | Error,
	) {
		super(new GraphQlClient({ url: 'http://system.test', apiToken: 'token' }))
	}

	override async getSchema(): Promise<Schema> {
		return this.schema
	}

	override async hasSchemaState(): Promise<boolean> {
		this.events.push({ type: 'has-state' })
		if (this.schemaState instanceof Error) {
			throw this.schemaState
		}
		return this.schemaState
	}

	override async migrate(...args: Parameters<SystemClient['migrate']>): Promise<void> {
		void args
		if (this.rejection) {
			throw [this.rejection]
		}
	}

	override async listExecutedMigrations(): Promise<ExecutedMigrationInfo[]> {
		this.events.push({ type: 'list-executed' })
		if (this.missingUntilCreated && !this.events.some(event => event.type === 'create-project')) {
			throw new GraphQlClientError(
				'Project not found',
				'bad request',
				{ url: 'http://system.test', query: '', variables: {} },
				new Response(null, { status: 404 }),
			)
		}
		return this.events.some(event => event.type === 'snapshot-apply') ? this.executedBySnapshot : this.executedMigrations
	}

	override async migrateFromSnapshot(...[, schemaState]: Parameters<SystemClient['migrateFromSnapshot']>): Promise<void> {
		this.events.push({ type: 'snapshot-apply', schemaState })
		if (this.rejection) {
			throw [this.rejection]
		}
	}
}

class RecordingTenantProjectClient extends TenantProjectClient {
	public workloadTrusts: RemoteWorkloadIdentityTrust[] | CliError = []

	constructor(private readonly events: Event[]) {
		super(new TenantApiTransport(new GraphQlClient({ url: 'http://tenant.test', apiToken: 'token' })))
	}

	override async listWorkloadIdentityTrusts(): Promise<RemoteWorkloadIdentityTrust[]> {
		if (this.workloadTrusts instanceof CliError) {
			throw this.workloadTrusts
		}
		return this.workloadTrusts
	}

	override async createProject(
		slug: string,
		ignoreExisting = false,
		details?: TenantCreateProjectDetails,
	): Promise<TenantCreateProjectResult | null> {
		void slug
		void ignoreExisting
		this.events.push({ type: 'create-project', details })
		return null
	}
}

class RecordingTenantClientProvider extends TenantClientProvider {
	constructor(private readonly client: TenantProjectClient) {
		super(new RemoteProjectProvider())
	}

	override get(): TenantProjectClient {
		return this.client
	}
}

class RecordingMigrationExecutor extends MigrationExecutor {
	constructor(private readonly events: Event[], private readonly executionError: Error | undefined) {
		super(new SchemaMigrator(new ModificationHandlerFactory(ModificationHandlerFactory.defaultFactoryMap)))
	}

	override async executeMigrations(args: Parameters<MigrationExecutor['executeMigrations']>[0]): Promise<void> {
		this.events.push({
			type: 'execute-migrations',
			schemaState: args.schemaState,
			later: (args.laterMigrations ?? []).map(it => it.name),
		})
		if (this.executionError) {
			throw this.executionError
		}
		await args.client.migrate([])
	}
}

class RecordingSnapshotFacade extends MigrationSnapshotFacade {
	constructor(
		private readonly events: Event[],
		...args: ConstructorParameters<typeof MigrationSnapshotFacade>
	) {
		super(...args)
	}

	override async getUsableSnapshot(executedMigrations: ExecutedMigrationInfo[]): Promise<SnapshotFile | null> {
		this.events.push({ type: 'snapshot-lookup' })
		return super.getUsableSnapshot(executedMigrations)
	}

	override async buildSnapshotInput(snapshot: SnapshotFile): ReturnType<MigrationSnapshotFacade['buildSnapshotInput']> {
		this.events.push({ type: 'snapshot-build' })
		return super.buildSnapshotInput(snapshot)
	}
}

let workDir: string

namespace ExecutionModel {
	export class Article {
		title = c.stringColumn()
	}
}

beforeAll(() => {
	setColorsEnabled(false)
})

beforeEach(async () => {
	workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'contember-exec-'))
})

afterEach(async () => {
	await fs.rm(workDir, { recursive: true, force: true })
})

const withTargets = (schema: Schema, targets: Actions.Schema['targets']): Schema => ({
	...schema,
	actions: { ...schema.actions, targets: { ...schema.actions.targets, ...targets } },
})

const createHarness = async (
	{
		state = false,
		migration = false,
		snapshot = false,
		remoteExecuted = false,
		remoteMissing = false,
		stdinTty = false,
		answers = [],
		targets = {},
		rejection,
		executionError,
		remoteSchema = emptySchema,
		remoteState = false,
		loadSchema = async () => emptySchema,
	}: {
		state?: boolean
		migration?: boolean
		snapshot?: boolean
		remoteExecuted?: boolean
		remoteMissing?: boolean
		stdinTty?: boolean
		answers?: readonly string[]
		targets?: Actions.Schema['targets']
		rejection?: MigrateError
		executionError?: Error
		remoteSchema?: Schema
		remoteState?: boolean | Error
		loadSchema?: () => Promise<Schema>
	} = {},
) => {
	const events: Event[] = []
	const migrationsDir = path.join(workDir, 'migrations')
	const filesManager = new MigrationFilesManager(migrationsDir, {
		json: new JsonLoader(new MigrationParser()),
		js: new JsLoader(new MigrationParser(), async () => ({ default: () => undefined })),
	})
	const modificationFactory = new ModificationHandlerFactory(ModificationHandlerFactory.defaultFactoryMap)
	const schemaMigrator = new SchemaMigrator(modificationFactory)
	const schemaDiffer = new SchemaDiffer(schemaMigrator)
	if (migration) {
		await filesManager.createDirIfNotExist()
		await filesManager.createFile(
			JSON.stringify({
				formatVersion: VERSION_LATEST,
				modifications: schemaDiffer.diffSchemas(emptySchema, withTargets(createSchema(ExecutionModel), targets)),
			}),
			'2024-01-01-120000-init',
		)
	}
	const migrationsResolver = new MigrationsResolver(filesManager)
	const stateManager = new SchemaStateManager(path.join(migrationsDir, 'state'))
	if (state) {
		await stateManager.extractState(emptySchema)
	}
	const schemaVersionBuilder = new SchemaVersionBuilder(migrationsResolver, schemaMigrator, stateManager)
	const snapshotManager = new SnapshotManager(path.join(migrationsDir, 'snapshot.json'))
	const io = createTestOutput({ stdinTty, stderrTty: stdinTty, answers })
	const snapshotFacade = new RecordingSnapshotFacade(
		events,
		migrationsResolver,
		schemaVersionBuilder,
		schemaDiffer,
		schemaMigrator,
		stateManager,
		snapshotManager,
		io.output,
	)
	if (snapshot) {
		const prepared = await snapshotFacade.prepare()
		await snapshotFacade.write(prepared)
		events.splice(0)
	}
	const executedBySnapshot: ExecutedMigrationInfo[] = []
	if (migration) {
		const [localMigration] = await migrationsResolver.getMigrationFiles()
		const content = await localMigration.getContent()
		if (!isSchemaMigration(content)) {
			throw new Error('Expected a schema migration')
		}
		executedBySnapshot.push({
			name: localMigration.name,
			version: localMigration.version,
			formatVersion: content.formatVersion,
			checksum: calculateMigrationChecksum(content),
			executedAt: new Date(0),
		})
	}
	const systemClient = new RecordingSystemClient(
		events,
		remoteExecuted ? executedBySnapshot : [],
		executedBySnapshot,
		remoteMissing,
		rejection,
		remoteSchema,
		remoteState,
	)
	const tenantClient = new RecordingTenantProjectClient(events)
	const tenantProvider = new RecordingTenantClientProvider(tenantClient)
	const projectProvider = new RemoteProjectProvider()
	projectProvider.setRemoteProject(new RemoteProject('project', 'http://api.test', staticTokenCredentials('token')))
	const systemProvider = new SystemClientProvider(projectProvider, () => systemClient)
	const migrationPrinter = new MigrationPrinter(new MigrationDescriber(modificationFactory), io.output)
	const statusFacade = new MigrationsStatusFacade(
		systemProvider,
		migrationsResolver,
		new MigrationsStatusResolver(),
		migrationPrinter,
		io.output,
	)
	const facade = new MigrationExecutionFacade(
		systemProvider,
		tenantProvider,
		projectProvider,
		schemaVersionBuilder,
		migrationPrinter,
		new RecordingMigrationExecutor(events, executionError),
		statusFacade,
		stateManager,
		snapshotFacade,
		new UndefinedActionsVariablesChecker(io.output, () => ({
			listVariables: async () => {
				events.push({ type: 'list-variables' })
				return []
			},
		})),
		{ loadSchema },
		io.output,
	)
	return { events, facade, io, tenantClient, stateManager, filesManager, snapshotFacade }
}

test('non-interactive state-only execution refuses before any mutation or request', async () => {
	const { facade, events } = await createHarness({ state: true })

	const error = await facade.execute({ requireConfirmation: true }).then(() => null, (reason: unknown) => reason)

	expect(error).toBeInstanceOf(CliError)
	expect(error instanceof CliError ? error.code : null).toBe('TTY_UNAVAILABLE')
	expect(error instanceof CliError ? error.exitCode : null).toBe(ExitCode.InputError)
	expect(events).toStrictEqual([])
})

test('declining state-only execution does not create a project or call the executor', async () => {
	const { facade, events } = await createHarness({ state: true, stdinTty: true, answers: ['2'] })

	const error = await facade.execute({ requireConfirmation: true }).then(() => null, (reason: unknown) => reason)

	expect(error instanceof CliError ? error.code : null).toBe('OPERATION_ABORTED')
	expect(events).toStrictEqual([])
})

test('does not notify confirmation when interactive execution is declined', async () => {
	const { facade } = await createHarness({ state: true, stdinTty: true, answers: ['2'] })
	let confirmations = 0

	await facade.execute({
		requireConfirmation: true,
		onConfirmed: () => {
			confirmations++
		},
	}).then(() => null, () => null)

	expect(confirmations).toBe(0)
})

test('does not notify confirmation when there is no migration work to confirm', async () => {
	const { facade, events } = await createHarness({ stdinTty: true })
	let confirmations = 0

	const result = await facade.execute({
		requireConfirmation: true,
		onConfirmed: () => {
			confirmations++
		},
	})

	expect(result).toBe(false)
	expect(confirmations).toBe(0)
	expect(events).toStrictEqual([])
})

test('an already-current project with local migrations returns without prompting or mutation', async () => {
	const { facade, events } = await createHarness({ migration: true, remoteExecuted: true })
	let confirmations = 0

	const result = await facade.execute({
		requireConfirmation: true,
		onConfirmed: () => {
			confirmations++
		},
	})

	expect(result).toBe(false)
	expect(confirmations).toBe(0)
	expect(events).toStrictEqual([{ type: 'list-executed' }, { type: 'has-state' }])
})

test('declining with a usable snapshot neither builds nor applies it', async () => {
	const { facade, events } = await createHarness({ migration: true, snapshot: true, stdinTty: true, answers: ['3'] })

	const error = await facade.execute({ requireConfirmation: true }).then(() => null, (reason: unknown) => reason)

	expect(error instanceof CliError ? error.code : null).toBe('OPERATION_ABORTED')
	expect(events).toStrictEqual([{ type: 'list-executed' }])
})

test('confirmed snapshot execution creates a tokenless project before building and applying the snapshot', async () => {
	const { facade, events } = await createHarness({ migration: true, snapshot: true, remoteMissing: true, stdinTty: true, answers: ['1'] })

	await facade.execute({ requireConfirmation: true })

	const types = events.map(event => event.type)
	expect(types.indexOf('list-executed')).toBeLessThan(types.indexOf('create-project'))
	expect(events.find(event => event.type === 'create-project')).toStrictEqual({
		type: 'create-project',
		details: { noDeployToken: true },
	})
	expect(types.indexOf('snapshot-build')).toBeGreaterThan(types.indexOf('create-project'))
	expect(types.indexOf('snapshot-apply')).toBeGreaterThan(types.indexOf('snapshot-build'))
	expect(types.indexOf('execute-migrations')).toBeGreaterThan(types.indexOf('snapshot-apply'))
})

test('falls back to a full replay when the project stops being empty before the snapshot is applied', async () => {
	const { facade, events, io } = await createHarness({
		migration: true,
		snapshot: true,
		rejection: {
			code: MigrateErrorCode.ProjectNotEmpty,
			migration: '2024-01-01-120000',
			message: '2024-01-01-120000: Cannot apply snapshot: project already has executed migrations',
		},
	})

	await facade.execute({ requireConfirmation: false }).then(() => null, () => null)

	const types = events.map(event => event.type)
	expect(types.indexOf('execute-migrations')).toBeGreaterThan(types.indexOf('snapshot-apply'))
	expect(io.stderr.text).toContain('Falling back to a full replay.')
})

test('a rejected in-place view update suggests --recreate-views and fails with the reason', async () => {
	const { facade, io } = await createHarness({
		migration: true,
		rejection: {
			code: MigrateErrorCode.MigrationFailed,
			migration: '2024-01-01-120000',
			message: '2024-01-01-120000: Database query error: cannot change name of view column\nSQL: CREATE OR REPLACE VIEW "a" AS SELECT 1',
		},
	})

	const error = await facade.execute({ requireConfirmation: false }).then(() => null, (reason: unknown) => reason)

	expect(io.stderr.text).toContain('--recreate-views')
	expect(error instanceof CliError ? error.message : null).toContain('cannot change name of view column')
})

test('confirmed state-only execution reaches the executor with schema state', async () => {
	const { facade, events } = await createHarness({ state: true, stdinTty: true, answers: ['1'] })

	await facade.execute({ requireConfirmation: true })

	expect(events[0]).toStrictEqual({ type: 'create-project', details: { noDeployToken: true } })
	const execution = events.find(event => event.type === 'execute-migrations')
	expect(execution?.type === 'execute-migrations' ? execution.schemaState : undefined).toBeDefined()
})

test('notifies confirmation once after interactive execution is accepted', async () => {
	const { facade } = await createHarness({ state: true, stdinTty: true, answers: ['1'] })
	let confirmations = 0

	await facade.execute({
		requireConfirmation: true,
		onConfirmed: () => {
			confirmations++
		},
	})

	expect(confirmations).toBe(1)
})

test('warns after executing migrations whose webhook target references an undefined variable', async () => {
	const { facade, events, io } = await createHarness({
		migration: true,
		targets: { hook: { type: 'webhook', name: 'hook', url: 'https://example.com/{{TOKEN}}' } },
	})

	const result = await facade.execute({ requireConfirmation: false })

	expect(result).toBe(true)
	const types = events.map(event => event.type)
	expect(types.indexOf('list-variables')).toBeGreaterThan(types.indexOf('execute-migrations'))
	expect(io.stderr.lines).toContain(
		'Warning: webhook target hook references undefined variables: TOKEN. '
			+ 'Its events wait until they are set (actions set-variables, or the engine environment).',
	)
})

const withRole: Schema = { ...emptySchema, acl: { roles: { editor: { variables: {}, stages: '*', entities: {} } } } }

const writeMigration = async (filesManager: MigrationFilesManager, name: string, modifications: Migration.Modification[]) => {
	await filesManager.createDirIfNotExist()
	await filesManager.createFile(JSON.stringify({ formatVersion: VERSION_LATEST, modifications }), name)
}
const rightsMigration = '2024-01-02-120000-rights'
const writeRightsMigration = (filesManager: MigrationFilesManager) =>
	writeMigration(filesManager, rightsMigration, [updateAclSchemaModification.createModification({ schema: withRole.acl })])

test('refuses a pending rights migration whose change is not in the state files, before any mutation', async () => {
	const { facade, events, filesManager } = await createHarness({ state: true, loadSchema: async () => withRole })
	await writeRightsMigration(filesManager)

	const error = await facade.execute({ requireConfirmation: false }).then(() => null, (reason: unknown) => reason)

	expect(error instanceof CliError ? error.code : null).toBe('SCHEMA_STATE_OUTDATED')
	expect(error instanceof CliError ? error.message : null).toContain(rightsMigration)
	expect(error instanceof CliError ? error.message : null).toContain('acl.roles: Missing property: editor not in right')
	expect(events).toStrictEqual([{ type: 'list-executed' }])
})

test('executes a pending rights migration when the state files match the project schema', async () => {
	const { facade, events, filesManager, stateManager } = await createHarness({ state: true, loadSchema: async () => withRole })
	await writeRightsMigration(filesManager)
	await stateManager.extractState(withRole)

	expect(await facade.execute({ requireConfirmation: false })).toBe(true)
	expect(events.find(it => it.type === 'execute-migrations')).toMatchObject({ schemaState: { acl: withRole.acl } })
})

test('a pending rights migration is not refused for another part, nor for another order of items', async () => {
	const role = (stages: string[]): Schema => ({ ...emptySchema, acl: { roles: { editor: { stages, entities: {}, variables: {} } } } })
	const settings = { content: { uuidVersion: 7 } } as const
	const { facade, filesManager, stateManager } = await createHarness({ state: true, loadSchema: async () => ({ ...role(['a', 'b']), settings }) })
	await writeRightsMigration(filesManager)
	await stateManager.extractState(role(['b', 'a']))

	expect(await facade.execute({ requireConfirmation: false })).toBe(true)
})

test('the order of items has no meaning in a field that has the name of an ordered list', async () => {
	const requiring = (texts: string[]): Schema => ({
		...emptySchema,
		validation: { Article: { body: texts.map(text => ({ validator: { operation: 'defined', args: [] }, message: { text } })) } },
	})
	const { facade, filesManager, stateManager } = await createHarness({ state: true, loadSchema: async () => requiring(['a', 'b']) })
	await writeMigration(filesManager, '2024-01-02-120000-validation', [{ modification: 'updateValidationSchema', schema: {} }])
	await stateManager.extractState(requiring(['b', 'a']))

	expect(await facade.execute({ requireConfirmation: false })).toBe(true)
})

test('a pending trigger migration is refused for another order of a payload path', async () => {
	const targeting = (payloadPath: string[]): Schema => ({
		...emptySchema,
		actions: { targets: { hook: { type: 'webhook', name: 'hook', url: 'http://localhost', payloadPath } }, triggers: {} },
	})
	const { facade, filesManager, stateManager } = await createHarness({ state: true, loadSchema: async () => targeting(['a', 'b']) })
	await writeMigration(filesManager, '2024-01-02-120000-trigger', [{ modification: 'removeTrigger', triggerName: 'old' }])
	await stateManager.extractState(targeting(['b', 'a']))

	await expect(facade.execute({ requireConfirmation: false })).rejects.toThrow('state/ files do not match')
})

test('names the rights that a function migration will not have, before anything runs', async () => {
	const withAdmin: Schema = { ...createSchema(ExecutionModel), acl: { roles: { admin: { entities: {}, variables: {} } } } }
	const { facade, io, events, filesManager } = await createHarness({
		state: true,
		migration: true,
		remoteExecuted: true,
		remoteSchema: withAdmin,
		stdinTty: true,
		answers: ['3'],
	})
	await filesManager.createFile('', '2024-01-02-120000-fill', 'js')
	const lateRights: unknown[] = []

	await expect(facade.execute({ requireConfirmation: true, onLateRights: it => lateRights.push(...it) })).rejects.toThrow('aborted')
	expect(lateRights).toStrictEqual([{ migration: '2024-01-02-120000-fill', rights: ['Article', 'Article.id', 'Article.title'] }])
	expect(io.stderr.text).toContain('- in 2024-01-02-120000-fill: Article, Article.id, Article.title')
	expect(events.map(it => it.type)).toStrictEqual(['list-executed'])
})

test('a failed function migration tells what was executed, what was not and how to split the deploy', async () => {
	const fail = async (lateRights: string[]) => {
		const executionError = new DataMigrationFactoryError('b', ['a'], ['b', 'c'], lateRights, new Error('not authorized\n{ response }'))
		const { facade, io } = await createHarness({ state: true, migration: true, executionError })
		const error = await facade.execute({ requireConfirmation: false }).then(() => null, (reason: unknown) => reason)
		if (!(error instanceof CliError)) {
			throw new Error('Expected a CliError')
		}
		expect(io.stderr.text).toContain('Error: not authorized')
		return error
	}
	const error = await fail(['Article.slug'])
	expect(error).toMatchObject({ code: 'FUNCTION_MIGRATION_FAILED', exitCode: ExitCode.InternalError })
	expect(error.details).toStrictEqual({
		migration: 'b',
		executed: ['a'],
		pending: ['b', 'c'],
		lateRights: ['Article.slug'],
		cause: 'not authorized\n{ response }',
	})
	expect(error.message).toStartWith('Function migration b failed: not authorized. Executed before it, and kept: a. Not executed: b, c.')
	expect(error.message).toContain('lacks some of its rights to: Article.slug. Then split the deploy. First deploy a version')

	expect((await fail([])).message).not.toContain('lacks some of its rights')
})

test('a pending trigger migration is refused for another order that has a meaning', async () => {
	const watching = (orderBy: JSONObject[]): Schema => ({
		...emptySchema,
		actions: {
			targets: { hook: { type: 'webhook', name: 'hook', url: 'http://localhost' } },
			triggers: { watch: { type: 'watch', name: 'watch', entity: 'Article', target: 'hook', watch: [['comments', { orderBy }, ['id']]] } },
		},
	})
	const { facade, filesManager, stateManager } = await createHarness({ state: true, loadSchema: async () => watching([{ a: 'asc' }, { b: 'asc' }]) })
	await writeMigration(filesManager, '2024-01-02-120000-trigger', [{ modification: 'removeTrigger', triggerName: 'old' }])
	await stateManager.extractState(watching([{ b: 'asc' }, { a: 'asc' }]))

	await expect(facade.execute({ requireConfirmation: false })).rejects.toThrow('state/ files do not match')
})

test('a rights migration that cannot be checked runs, and is reported to the caller', async () => {
	const { facade, io, filesManager } = await createHarness({
		state: true,
		loadSchema: () => Promise.reject(new Error('Cannot find module')),
	})
	await writeRightsMigration(filesManager)
	const unchecked: string[][] = []

	expect(await facade.execute({ requireConfirmation: false, onUncheckedStateChanges: it => unchecked.push(it) })).toBe(true)
	expect(unchecked).toStrictEqual([[rightsMigration]])
	expect(io.stderr.text).toContain('Cannot find module')
})

test('without schema state mode, a rights migration never loads the project schema', async () => {
	const { facade, events, filesManager } = await createHarness({ loadSchema: () => Promise.reject(new Error('must not load')) })
	await writeRightsMigration(filesManager)

	expect(await facade.execute({ requireConfirmation: false })).toBe(true)
	expect(events.find(it => it.type === 'execute-migrations')).toMatchObject({ schemaState: undefined })
})

test('the state goes with the snapshot only when no migration follows it', async () => {
	const { facade, events, filesManager, snapshotFacade } = await createHarness({ state: true, migration: true })
	await snapshotFacade.write(await snapshotFacade.prepare())
	await facade.execute({ requireConfirmation: false })
	expect(events.find(it => it.type === 'snapshot-apply')).toMatchObject({ schemaState: { acl: emptySchema.acl } })

	events.splice(0)
	await writeMigration(filesManager, '2024-01-02-120000-enum', [{ modification: 'createEnum', enumName: 'status', values: ['a'] }])
	await facade.execute({ requireConfirmation: false })
	expect(events.find(it => it.type === 'snapshot-apply')).toMatchObject({ schemaState: undefined })
	expect(events.find(it => it.type === 'execute-migrations')).toMatchObject({ schemaState: { acl: emptySchema.acl } })
})

test('--until names the migrations left out, and alone does not push the state', async () => {
	const { facade, events, filesManager } = await createHarness({ state: true, migration: true })
	await writeMigration(filesManager, '2024-01-02-120000-enum', [{ modification: 'createEnum', enumName: 'status', values: ['a'] }])

	expect(await facade.execute({ requireConfirmation: false, until: '2024-01-01-120000' })).toBe(true)
	expect(events.find(it => it.type === 'execute-migrations')).toMatchObject({ later: ['2024-01-02-120000-enum'] })

	expect(await facade.execute({ requireConfirmation: false, until: '2023-01-01-120000' })).toBe(false)
})

const syncTrust: RemoteWorkloadIdentityTrust = {
	id: 'trust-id',
	slug: 'sites-sync',
	issuer: 'https://token.actions.githubusercontent.com',
	audience: 'contember:test:sites-sync',
	jwksUri: null,
	signingAlgs: ['RS256'],
	acceptedTyp: ['JWT'],
	acceptAudienceArray: false,
	requireDpop: false,
	conditions: [{ claim: 'repository_id', equals: '1' }],
	anchorClaims: ['repository_id'],
	auditClaims: [],
	maxTokenLifetime: 600,
	trustForwardedInfo: false,
	description: null,
	disabled: false,
	tokensValidAfter: '2026-10-01T00:00:00.000Z',
	roles: [],
	memberships: [{
		project: 'project',
		role: 'sync',
		variables: [{ name: 'site', values: ['blog'] }],
		assumeMembership: { sync: { variables: { site: 'site' } } },
	}],
}

/** The new schema adds a `locale` condition variable that the envelope rule predates. */
const schemaWithLocale = {
	...emptySchema,
	acl: {
		roles: {
			sync: {
				variables: {
					site: { type: Acl.VariableType.entity, entityName: 'Site' },
					locale: { type: Acl.VariableType.condition },
					identity: { type: Acl.VariableType.predefined, value: 'identityID' },
				},
				entities: {},
			},
		},
	},
} satisfies typeof emptySchema

test('warns before execution about envelope rules the new schema leaves uncovered', async () => {
	const { facade, io, tenantClient, stateManager, events } = await createHarness({ state: true })
	await stateManager.extractState(schemaWithLocale)
	tenantClient.workloadTrusts = [syncTrust]
	const results: EnvelopeCoverageResult[] = []

	await facade.execute({ requireConfirmation: false, onEnvelopeCoverage: result => results.push(result) })

	expect(results).toStrictEqual([{
		status: 'checked',
		issues: [{
			trust: 'sites-sync',
			project: 'project',
			membershipRole: 'sync',
			targetRole: 'sync',
			kind: 'variables-uncovered',
			variables: ['locale'],
		}],
	}])
	expect(io.stderr.text).toContain('does not name variable(s) locale')
	// a warning, never a failure
	expect(events.some(event => event.type === 'execute-migrations')).toBe(true)
})

test('reports the coverage check as skipped when the credential may not list workload identities', async () => {
	const { facade, io, tenantClient, events } = await createHarness({ state: true })
	tenantClient.workloadTrusts = new CliError('Tenant API request failed', { code: 'TENANT_API_FORBIDDEN', exitCode: ExitCode.Forbidden })
	const results: EnvelopeCoverageResult[] = []

	await facade.execute({ requireConfirmation: false, onEnvelopeCoverage: result => results.push(result) })

	expect(results).toStrictEqual([{ status: 'skipped', reason: 'the credential may not list workload identities (workloadIdentity:list)' }])
	expect(io.stderr.text).toContain('envelope coverage check skipped')
	expect(events.some(event => event.type === 'execute-migrations')).toBe(true)
})

test('warns when the server has a schema state and the project does not, also with nothing to execute', async () => {
	for (const pending of [false, true]) {
		const { facade, io, filesManager } = await createHarness({ migration: true, remoteExecuted: true, remoteState: true })
		if (pending) {
			await writeMigration(filesManager, '2024-01-02-120000-later', [{ modification: 'removeTrigger', triggerName: 'old' }])
		}
		let kept = 0

		expect(await facade.execute({ requireConfirmation: false, onKeptServerState: () => kept++ })).toBe(pending)
		expect(kept).toBe(1)
		expect(io.stderr.text).toContain('this version of the project has no state/ directory')
		expect(io.stderr.text).toContain('migrations:init-state')
		await fs.rm(path.join(workDir, 'migrations'), { recursive: true })
	}
})

test('asks for no schema state when the project has its own or nothing is executed on the server', async () => {
	for (const options of [{ state: true, remoteExecuted: true }, { remoteMissing: true }]) {
		const { facade, io, events } = await createHarness({ migration: true, remoteState: true, ...options })
		await facade.execute({ requireConfirmation: false })
		expect(events.map(it => it.type)).not.toContain('has-state')
		expect(io.stderr.text).not.toContain('no state/ directory')
		await fs.rm(path.join(workDir, 'migrations'), { recursive: true })
	}
})

test('a failed question about the schema state does not stop the run', async () => {
	const remoteState = new GraphQlClientError(
		'Unavailable',
		'server error',
		{ url: 'http://system.test', query: '', variables: {} },
		new Response(null, { status: 503 }),
	)
	const { facade, io } = await createHarness({ migration: true, remoteExecuted: true, remoteState })
	let kept = 0

	expect(await facade.execute({ requireConfirmation: false, onKeptServerState: () => kept++ })).toBe(false)
	expect(kept).toBe(0)
	expect(io.stderr.text).toContain('Could not check whether the server has a schema state')
	expect(io.stderr.text).toContain('SYSTEM_API_SERVER_ERROR')
})
