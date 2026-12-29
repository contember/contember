import { MigrationToExecuteOkStatus } from './migrations.js'
import { assertNever } from './utils/assertNever.js'
import { SystemClient } from './SystemClient.js'
import { SchemaState } from './SchemaStateManager.js'
import { DataMigrationStateResolver } from './DataMigrationState.js'
import { ContentMigrationFactoryArgs, isSchemaMigration, ResolvedMigrationContent, SchemaMigration } from './MigrationFile.js'
import { emptySchema } from '@contember/schema-utils'
import { SchemaMigrator } from '@contember/schema-migrations'

export class MigrationExecutor {
	constructor(private readonly schemaMigrator: SchemaMigrator) {}

	async executeMigrations({
		client,
		migrations,
		contentMigrationFactoryArgs,
		force,
		schemaState,
		laterMigrations = [],
		isReplay = false,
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
		/** The project was empty and `migrations` replay its whole history. */
		isReplay?: boolean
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

		if (migrations.length > 0) {
			log('Executing...')
		}

		let stateResolver: DataMigrationStateResolver | undefined
		/** The state for the model that the server has before `remaining` run. Sent in the same call as the migrations leading to it. */
		const resolveStateBefore = async (remaining: MigrationToExecuteOkStatus[]): Promise<SchemaState | undefined> => {
			const newSchemaMigrations = migrationsToRun.filter(isSchemaMigration)
			if (!schemaState || (stateResolver && newSchemaMigrations.length === 0)) {
				return undefined
			}
			stateResolver ??= new DataMigrationStateResolver(this.schemaMigrator, isReplay ? emptySchema : await client.getSchema(), isReplay)
			for (const migration of newSchemaMigrations) {
				try {
					stateResolver.apply(migration)
				} catch (e) {
					throw new Error(`Migration ${migration.name} does not fit the schema on the server: ${e instanceof Error ? e.message : e}`, { cause: e })
				}
			}
			return stateResolver.getState(schemaState, await getSchemaMigrations(remaining))
		}

		for (const [index, migration] of migrations.entries()) {
			const migrationContent = await migration.localMigration.getContent()
			if (migrationContent.type === 'factory') {
				batchSchemaState = await resolveStateBefore([...migrations.slice(index), ...laterMigrations])
				await executeMigrations()
				const result = await migrationContent.factory({
					...contentMigrationFactoryArgs,
					migration: migration.localMigration,
				})
				migrationsToRun.push(result)
				await executeMigrations()
			} else {
				migrationsToRun.push(migrationContent)
			}
		}
		batchSchemaState = laterMigrations.length > 0 ? await resolveStateBefore(laterMigrations) : schemaState
		await executeMigrations()
		if (migrations.length > 0) {
			log('Migration executed')
		}
	}
}

const getSchemaMigrations = async (migrations: MigrationToExecuteOkStatus[]): Promise<SchemaMigration[]> =>
	(await Promise.all(migrations.map(it => it.localMigration.getContent()))).filter(isSchemaMigration)
