import { MigrationToExecuteOkStatus } from './migrations.js'
import { assertNever } from './utils/assertNever.js'
import { SystemClient } from './SystemClient.js'
import { SchemaState, SchemaStateManager } from './SchemaStateManager.js'
import { createDataMigrationState } from './DataMigrationState.js'
import { changesSchemaState, ContentMigrationFactoryArgs, isSchemaMigration, ResolvedMigrationContent } from './MigrationFile.js'
import { emptySchema } from '@contember/schema-utils'

export class MigrationExecutor {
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

		const { schemaVersionBuilder } = contentMigrationFactoryArgs
		let current: SchemaState | undefined
		let isStatePushed = false
		/** The state for the model that the server has before `remaining` run. Sent in the same call as the migrations leading to it. */
		const resolveStateBefore = async (remaining: MigrationToExecuteOkStatus[]): Promise<SchemaState | undefined> => {
			if (!schemaState || (isStatePushed && !migrationsToRun.some(isSchemaMigration))) {
				return undefined
			}
			if (isReplay && await someChangesSchemaState(remaining)) {
				// Up to the last migration that changes the rights, a replayed history has the rights of its time.
				return undefined
			}
			const replayed = await schemaVersionBuilder.buildSchemaUntil(remaining[0].version)
			if (!isReplay) {
				current ??= await client.getSchemaState()
			}
			isStatePushed = true
			return createDataMigrationState({
				target: schemaState,
				current: current ?? { ...SchemaStateManager.schemaStateFromSchema(replayed), acl: emptySchema.acl },
				model: replayed.model,
				targetModel: (await schemaVersionBuilder.buildSchema()).model,
			})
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

const someChangesSchemaState = async (migrations: MigrationToExecuteOkStatus[]): Promise<boolean> => {
	for (const { localMigration } of migrations) {
		if (changesSchemaState(await localMigration.getContent())) {
			return true
		}
	}
	return false
}
