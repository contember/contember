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

		// Before the first call, so that a refused run changes nothing.
		const statesBeforeFactories = schemaState && await this.planStates({ client, migrations, laterMigrations, schemaState, isReplay })

		if (migrations.length > 0) {
			log('Executing...')
		}

		for (const [index, migration] of migrations.entries()) {
			const migrationContent = await migration.localMigration.getContent()
			if (migrationContent.type === 'factory') {
				batchSchemaState = statesBeforeFactories?.get(index)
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
		batchSchemaState = laterMigrations.length > 0 ? statesBeforeFactories?.get(migrations.length) : schemaState
		await executeMigrations()
		if (migrations.length > 0) {
			log('Migration executed')
		}
	}

	/**
	 * The states to send before the factories, by the index of the factory in `migrations`, and at the end of a run that leaves later
	 * migrations out. Each goes in the same call as the migrations leading to its model.
	 */
	private async planStates({ client, migrations, laterMigrations, schemaState, isReplay }: {
		client: SystemClient
		migrations: MigrationToExecuteOkStatus[]
		laterMigrations: MigrationToExecuteOkStatus[]
		schemaState: SchemaState
		isReplay: boolean
	}): Promise<Map<number, SchemaState>> {
		const states = new Map<number, SchemaState>()
		const contents = await Promise.all([...migrations, ...laterMigrations].map(it => it.localMigration.getContent()))
		const stops = contents.slice(0, migrations.length).flatMap((it, index) => it.type === 'factory' ? [index] : [])
		if (laterMigrations.length > 0) {
			stops.push(migrations.length)
		}
		if (stops.length === 0) {
			return states
		}
		const resolver = new DataMigrationStateResolver(this.schemaMigrator, isReplay ? emptySchema : await client.getSchema(), isReplay)
		let start = 0
		for (const stop of stops) {
			const applied = contents.slice(start, stop).filter(isSchemaMigration)
			applied.forEach(it => applyMigration(resolver, it))
			if (stop === migrations.length) {
				states.set(stop, resolver.getCurrentState())
			} else if (start === 0 || applied.length > 0) {
				states.set(stop, resolver.getFactoryState(schemaState, contents.slice(stop).filter(isSchemaMigration)))
			}
			start = stop + 1
		}
		return states
	}
}

const applyMigration = (resolver: DataMigrationStateResolver, migration: SchemaMigration): void => {
	try {
		resolver.apply(migration)
	} catch (e) {
		throw new Error(`Migration ${migration.name} does not fit the schema on the server: ${e instanceof Error ? e.message : e}`, { cause: e })
	}
}
