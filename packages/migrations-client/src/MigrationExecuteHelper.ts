import { MigrationToExecuteOkStatus } from './migrations.js'
import { assertNever } from './utils/assertNever.js'
import { SystemClient } from './SystemClient.js'
import { SchemaState } from './SchemaStateManager.js'
import { DataMigrationStateResolver } from './DataMigrationState.js'
import { ContentMigrationFactoryArgs, isSchemaMigration, ResolvedMigrationContent, SchemaMigration } from './MigrationFile.js'
import { emptySchema } from '@contember/schema-utils'
import { Model, Schema } from '@contember/schema'
import { isSchemaStateModification, SchemaMigrator } from '@contember/schema-migrations'

/** What `admin`, as which data migration factories work, may not use while one of them runs. */
export interface LateRights {
	readonly migration: string
	/** Entities (`Article`), fields (`Article.title`), `admin.stages` when it lacks one, `admin.variables` when they change. */
	readonly rights: readonly string[]
}

/** In schema state mode: a factory, or a query it returned, failed. Everything before it stays executed, nothing after it has started. */
export class DataMigrationFactoryError extends Error {
	constructor(
		public readonly migration: string,
		public readonly executed: readonly string[],
		public readonly pending: readonly string[],
		public readonly lateRights: readonly string[],
		cause: unknown,
	) {
		super(`Migration ${migration} failed: ${cause instanceof Error ? cause.message : cause}`, { cause })
	}
}

interface PlanArgs {
	readonly client: SystemClient
	readonly migrations: MigrationToExecuteOkStatus[]
	readonly laterMigrations: MigrationToExecuteOkStatus[]
	readonly schemaState: SchemaState
}

interface FactoryPlan {
	/** To send before the factory, in the same call as the migrations leading to its model. Undefined when the last one still holds. */
	readonly state: SchemaState | undefined
	readonly lateRights: readonly string[]
}

export class MigrationExecutor {
	constructor(private readonly schemaMigrator: SchemaMigrator) {}

	/** Rights that the factories in `migrations` do not have yet. Changes nothing. */
	async findLateRights(args: Pick<PlanArgs, 'client' | 'migrations' | 'laterMigrations' | 'schemaState'>): Promise<LateRights[]> {
		const { migrations } = args
		const { factories } = await this.plan(args)
		return [...factories]
			.map(([index, { lateRights }]) => ({ migration: migrations[index].name, rights: lateRights }))
			.filter(it => it.rights.length > 0)
	}

	async executeMigrations({
		client,
		migrations,
		contentMigrationFactoryArgs,
		force,
		schemaState,
		laterMigrations = [],
		log = () => null,
	}: {
		client: SystemClient
		migrations: MigrationToExecuteOkStatus[]
		contentMigrationFactoryArgs: Omit<ContentMigrationFactoryArgs, 'migration'>
		log: (message: string) => void
		force?: boolean
		/** The latest one; of a model that `migrations` followed by `laterMigrations` lead to. */
		schemaState?: SchemaState
		/** Pending migrations that this run leaves out. */
		laterMigrations?: MigrationToExecuteOkStatus[]
	}): Promise<void> {
		if (migrations.length === 0 && !schemaState) {
			return
		}
		let migrationsToRun: ResolvedMigrationContent[] = []
		let batchSchemaState: SchemaState | undefined

		const executeMigrations = async () => {
			if (migrationsToRun.length === 0 && !batchSchemaState) {
				return
			}
			await client.migrate(
				migrationsToRun.map(it => {
					if (it.type === 'schema') {
						return {
							version: it.version,
							name: it.name,
							type: 'SCHEMA',
							schemaMigration: {
								formatVersion: it.formatVersion,
								modifications: it.modifications,
								skippedErrors: it.skippedErrors,
							},
						}
					}
					if (it.type === 'content') {
						return {
							version: it.version,
							name: it.name,
							type: 'CONTENT',
							contentMigration: it.queries,
						}
					}
					return assertNever(it)
				}),
				force,
				batchSchemaState,
			)
			migrationsToRun.forEach(it => {
				log(it.name)
			})
			migrationsToRun = []
			batchSchemaState = undefined
		}

		// Before the first call, so that migrations that do not fit stop the run before it changes anything.
		const plan = schemaState && await this.plan({ client, migrations, laterMigrations, schemaState })

		if (migrations.length > 0) {
			log('Executing...')
		}

		for (const [index, migration] of migrations.entries()) {
			const migrationContent = await migration.localMigration.getContent()
			if (migrationContent.type === 'factory') {
				const factoryPlan = plan?.factories.get(index)
				batchSchemaState = factoryPlan?.state
				await executeMigrations()
				try {
					migrationsToRun.push(await migrationContent.factory({ ...contentMigrationFactoryArgs, migration: migration.localMigration }))
					await executeMigrations()
				} catch (e) {
					if (!factoryPlan) {
						throw e
					}
					const names = migrations.map(it => it.name)
					throw new DataMigrationFactoryError(migration.name, names.slice(0, index), names.slice(index), factoryPlan.lateRights, e)
				}
			} else {
				migrationsToRun.push(migrationContent)
			}
		}
		batchSchemaState = laterMigrations.length > 0 ? plan?.stateAtEnd : schemaState
		await executeMigrations()
		if (migrations.length > 0) {
			log('Migration executed')
		}
	}

	/** What to send before the factories, by their index in `migrations`, and at the end of a run that leaves later migrations out. */
	private async plan(
		{ client, migrations, laterMigrations, schemaState }: PlanArgs,
	): Promise<{ factories: Map<number, FactoryPlan>; stateAtEnd: SchemaState | undefined }> {
		const factories = new Map<number, FactoryPlan>()
		const contents = await Promise.all(migrations.map(it => it.localMigration.getContent()))
		const lastFactory = contents.map(it => it.type).lastIndexOf('factory')
		const leavesLater = laterMigrations.length > 0
		if (lastFactory < 0 && !leavesLater) {
			return { factories, stateAtEnd: undefined }
		}
		const server = await client.getSchema()
		const laterContents = await Promise.all(laterMigrations.map(it => it.localMigration.getContent()))
		const finalModel = this.resolveModel(server.model, [...contents, ...laterContents].filter(isSchemaMigration))
		const resolver = new DataMigrationStateResolver(this.schemaMigrator, server)
		let isSent = false
		for (const [index, content] of contents.entries()) {
			if (isSchemaMigration(content)) {
				if (index < lastFactory || leavesLater) {
					applyMigration(resolver, content)
					isSent = false
				}
			} else if (content.type === 'factory') {
				factories.set(index, { state: isSent ? undefined : resolver.getCurrentState(), lateRights: resolver.getLateRights(schemaState, finalModel) })
				isSent = true
			}
		}
		return { factories, stateAtEnd: leavesLater ? resolver.getCurrentState() : undefined }
	}

	/** Undefined when the migrations do not fit; the server refuses them later. */
	private resolveModel(model: Model.Schema, migrations: SchemaMigration[]): Model.Schema | undefined {
		try {
			return migrations.reduce<Schema>(
				(schema, { modifications, formatVersion }) =>
					this.schemaMigrator.applyModifications(schema, modifications.filter(it => !isSchemaStateModification(it)), formatVersion),
				{
					...emptySchema,
					model,
				},
			).model
		} catch {
			return undefined
		}
	}
}

const applyMigration = (resolver: DataMigrationStateResolver, migration: SchemaMigration): void => {
	try {
		resolver.apply(migration)
	} catch (e) {
		throw new Error(`Migration ${migration.name} does not fit the schema on the server: ${e instanceof Error ? e.message : e}`, { cause: e })
	}
}
