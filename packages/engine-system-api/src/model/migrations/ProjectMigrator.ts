import {
	calculateMigrationChecksum,
	isSchemaStateModification,
	Migration,
	MigrationDescriber,
	MigrationVersionHelper,
	ModificationDescriptionResult,
	SchemaUpdateError,
	validateAddedSql,
} from '@contember/schema-migrations'
import { Client, DatabaseMetadata, QueryError, wrapIdentifier } from '@contember/database'
import { Schema } from '@contember/schema'
import { SaveMigrationCommand } from '../commands/index.js'
import { Stage } from '../dtos/index.js'
import { DatabaseContext } from '../database/index.js'
import { ExecutedMigrationsResolver } from './ExecutedMigrationsResolver.js'
import { MigrateErrorCode } from '../../schema/index.js'
import {
	calculateSchemaChecksum,
	emptySchema,
	restrictSchemaToModel,
	SchemaValidator,
	SchemaValidatorSkippedErrors,
	ValidationError,
} from '@contember/schema-utils'
import { MigrationsDatabaseMetadataResolverStoreFactory, SchemaDatabaseMetadataResolverStore } from '../metadata/index.js'
import { ContentMigrationQuery, MigrationInput, SchemaStateInput } from './MigrationInput.js'
import { ContentQueryExecutor } from '../dependencies/index.js'
import { SchemaProvider } from './SchemaProvider.js'
import { SaveSchemaCommand } from '../commands/schema/SaveSchemaCommand.js'
import { ImplementationException } from '../../utils/index.js'

type MigrationVariables = {
	system_schema: string
	project_slug: string
}

export class ProjectMigrator {
	constructor(
		private readonly migrationDescriber: MigrationDescriber,
		private readonly schemaProvider: SchemaProvider,
		private readonly executedMigrationsResolver: ExecutedMigrationsResolver,
		private readonly migrationsDatabaseMetadataResolverStoreFactory: MigrationsDatabaseMetadataResolverStoreFactory,
		private readonly contentQueryExecutor: ContentQueryExecutor,
		private readonly projectGroup: string | undefined,
	) {}

	public async migrate({ db, project, identity, options: { ignoreOrder = false, skipExecuted = false }, migrationsToExecute, stages, schemaState }: {
		db: DatabaseContext
		project: { slug: string; systemSchema: string }
		identity: { id: string }
		stages: Stage[]
		migrationsToExecute: readonly MigrationInput[]
		schemaState?: SchemaStateInput
		options: {
			ignoreOrder?: boolean
			skipExecuted?: boolean
		}
	}) {
		if (migrationsToExecute.length === 0 && !schemaState) {
			return
		}
		const schemaWithMeta = await this.schemaProvider.fetch({ db })
		// The state replaces the rights and nothing before that reads them, so no migration has to fit them or keep them valid.
		let schema = schemaState ? { ...schemaWithMeta.schema, acl: emptySchema.acl } : schemaWithMeta.schema
		let id = schemaWithMeta.meta.id

		// Validated in the order they run: in any other order the checked schema is not the one saved.
		const sorted = await this.validateMigrations(
			db,
			schema,
			schemaWithMeta.meta.version ?? null,
			[...migrationsToExecute].sort((a, b) => a.version.localeCompare(b.version)),
			{ ignoreOrder, skipExecuted, schemaState },
		)

		if (sorted.length === 0 && !schemaState) {
			return
		}

		const metadataStore = this.migrationsDatabaseMetadataResolverStoreFactory.create(db)

		for (const migration of sorted) {
			if (migration.type === 'schema') {
				const formatVersion = migration.formatVersion

				for (const modification of migration.modifications) {
					if (schemaState && isSchemaStateModification(modification)) {
						schema = this.describeOverridden(schema, modification, formatVersion)?.schema ?? schema
						continue
					}
					;[schema] = await this.applyModification(
						db.client,
						stages,
						schema,
						modification,
						formatVersion,
						migration.version,
						project,
						metadataStore,
					)
				}
			} else if (migration.type === 'content') {
				if (!id) {
					throw new FailedContentMigrationError(migration.version, `Cannot execute content migration without schema`)
				}
				// Until the state is applied, triggers and validation may still name a field removed by a migration above.
				const contentSchema = schemaState ? restrictSchemaToModel(schema) : schema
				for (const query of migration.queries) {
					await this.executeContentMigration({
						version: migration.version,
						query,
						db,
						schema: contentSchema,
						schemaMeta: { id },
						stages,
						databaseMetadata: await metadataStore.getMetadata(db.client.schema),
						identity,
						project,
					})
				}
				// event log uses deferred constraint triggers, we need to fire them before ALTER
				await db.client.query(`SET CONSTRAINTS ALL IMMEDIATE`)
				await db.client.query(`SET CONSTRAINTS ALL DEFERRED`)
			}
			id = await db.commandBus.execute(new SaveMigrationCommand(migration))
		}

		const latestVersion = sorted.length > 0
			? sorted[sorted.length - 1].version
			: schemaWithMeta.meta.version

		if (schemaState) {
			// Validated in validateMigrations, before anything ran.
			schema = applySchemaState(schema, schemaState)
		}

		if (!latestVersion) {
			if (schemaState) {
				// State-only update on a fresh project with no migrations — there is no schema
				// row to attach the state to yet, so there is nothing to save.
				return
			}
			throw new ImplementationException()
		}

		if (!id) {
			throw new ImplementationException()
		}

		await db.commandBus.execute(
			new SaveSchemaCommand({
				schema,
				meta: {
					id,
					updatedAt: new Date(),
					version: latestVersion,
					checksum: calculateSchemaChecksum(schema),
				},
			}, schemaState ? true : undefined),
		)
	}

	public async migrateFromSnapshot({ db, project, stages, snapshot, covers, schemaState }: {
		db: DatabaseContext
		project: { slug: string; systemSchema: string }
		stages: Stage[]
		snapshot: { formatVersion: number; modifications: Migration.Modification[] }
		covers: readonly MigrationInput[]
		schemaState?: SchemaStateInput
	}) {
		const sortedCovers = [...covers].sort((a, b) => a.version.localeCompare(b.version))
		const latestVersion = sortedCovers.length > 0 ? sortedCovers[sortedCovers.length - 1].version : null
		if (!latestVersion) {
			throw new ImplementationException('Snapshot must cover at least one migration')
		}

		// Hard safety gate: a snapshot may only bootstrap a project that has executed nothing yet.
		const executedMigrations = await this.executedMigrationsResolver.getMigrations(db)
		if (executedMigrations.length > 0) {
			throw new ProjectNotEmptyError(latestVersion, 'Cannot apply snapshot: project already has executed migrations')
		}

		let snapshotSchema = emptySchema
		const sqlErrors: ValidationError[] = []
		for (const modification of snapshot.modifications) {
			const { schema: next } = rejectSchemaUpdateError(
				latestVersion,
				() => this.migrationDescriber.describeModification(snapshotSchema, modification, { formatVersion: snapshot.formatVersion }),
			)
			sqlErrors.push(...validateAddedSql(snapshotSchema, next))
			snapshotSchema = next
		}
		this.assertNoSqlErrors(latestVersion, sqlErrors)

		const metadataStore = this.migrationsDatabaseMetadataResolverStoreFactory.create(db)
		let schema = emptySchema
		for (const modification of snapshot.modifications) {
			;[schema] = await this.applyModification(
				db.client,
				stages,
				schema,
				modification,
				snapshot.formatVersion,
				latestVersion,
				project,
				metadataStore,
			)
		}

		const errors = SchemaValidator.validate(schema)
		if (errors.length > 0) {
			throw new InvalidSchemaError(
				latestVersion,
				'Snapshot generates invalid schema: \n'
					+ errors.map(it => `${it.path.join('.')}: [${it.code}] ${it.message}`).join('\n'),
			)
		}

		// Record covered migrations as executed without replaying their SQL, so the registry
		// ends up identical to a full replay (status, checksums and schema rebuild stay correct).
		let id: number | undefined
		for (const migration of sortedCovers) {
			id = await db.commandBus.execute(new SaveMigrationCommand(migration))
		}
		if (!id) {
			throw new ImplementationException()
		}

		if (schemaState) {
			const target = applySchemaState(schema, schemaState)
			const restricted = restrictSchemaToModel(target)
			assertValidSchemaState(restricted, latestVersion)
			const isOfNewerModel = SchemaValidator.validate(target).length > 0
			// A client can send the latest state while migrations are pending. Its rights then wait for them.
			schema = isOfNewerModel ? { ...restricted, acl: emptySchema.acl } : target
		}

		await db.commandBus.execute(
			new SaveSchemaCommand({
				schema,
				meta: {
					id,
					updatedAt: new Date(),
					version: latestVersion,
					checksum: calculateSchemaChecksum(schema),
				},
			}, !!schemaState),
		)
	}

	private async executeContentMigration({ query, stages, version, ...ctx }: {
		version: string
		db: DatabaseContext
		query: ContentMigrationQuery
		stages: Stage[]
		schema: Schema
		schemaMeta: { id: number }
		project: { slug: string; systemSchema: string }
		identity: { id: string }
		databaseMetadata: DatabaseMetadata
	}) {
		const queryStages = query.stage ? stages.filter(it => it.slug === query.stage) : stages
		for (const stage of queryStages) {
			const response = await this.contentQueryExecutor.execute({
				stage,
				projectGroup: this.projectGroup,
				...ctx,
			}, query)

			if (!response.ok) {
				throw new FailedContentMigrationError(version, response.errors.join(', '))
			}
			if (query.checkMutationResult !== false) {
				for (const [key, value] of Object.entries(response.result.data ?? {})) {
					if (typeof value === 'object' && value !== null && 'ok' in value && !value.ok) {
						const errorDetails = 'errorMessage' in value ? value.errorMessage : 'No details available. Please fetch errorMessage field.'
						throw new NotSuccessfulContentMigrationError(version, `Mutation ${key} failed: ${errorDetails}`)
					}
				}
			}
		}
	}

	private async validateMigrations(
		db: DatabaseContext,
		schema: Schema,
		version: string | null,
		migrationsToExecute: readonly MigrationInput[],
		{ ignoreOrder, skipExecuted, schemaState }: {
			ignoreOrder: boolean
			skipExecuted: boolean
			schemaState?: SchemaStateInput
		},
	): Promise<readonly MigrationInput[]> {
		const executedMigrations = await this.executedMigrationsResolver.getMigrations(db)
		const toExecute: MigrationInput[] = []
		let skippedErrors: SchemaValidatorSkippedErrors[] = []
		for (const migration of migrationsToExecute) {
			const executedMigration = executedMigrations.find(it => it.version === migration.version)
			if (executedMigration) {
				if (skipExecuted && (migration.type !== 'schema' || executedMigration.checksum === calculateMigrationChecksum(migration))) {
					continue
				} else {
					throw new AlreadyExecutedMigrationError(migration.version, `Migration is already executed`)
				}
			}

			if (version && migration.version < version && !ignoreOrder) {
				throw new MustFollowLatestMigrationError(migration.version, `Must follow latest executed migration ${version}`)
			}
			if (migration.type === 'schema') {
				const described = rejectSchemaUpdateError(
					migration.version,
					() => schemaState ? this.describeWithSchemaState(schema, migration) : this.migrationDescriber.describeModifications(schema, migration),
				)
				if (migration.modifications.length === 0) {
					continue
				}
				skippedErrors = [
					...skippedErrors.filter(it => it.skipUntil && MigrationVersionHelper.extractVersion(it.skipUntil) >= migration.version),
					...migration.skippedErrors ?? [],
				]
				// Per modification, so a view dropped and recreated within the migration is checked too.
				const sqlErrors: ValidationError[] = []
				let previousSchema = schema
				for (const { schema: next } of described) {
					sqlErrors.push(...validateAddedSql(previousSchema, next))
					previousSchema = next
				}
				// Never filtered by skippedErrors: the migration that adds the SQL would carry its own waiver.
				this.assertNoSqlErrors(migration.version, sqlErrors)
				schema = previousSchema
				// The other parts are replaced by the state, so only the result has to be valid.
				const errors = schemaState ? SchemaValidator.validateModel(schema.model, skippedErrors) : SchemaValidator.validate(schema, skippedErrors)
				if (errors.length > 0) {
					throw new InvalidSchemaError(
						migration.version,
						'Migration generates invalid schema: \n'
							+ errors.map(it => `${it.path.join('.')}: [${it.code}] ${it.message}`).join('\n'),
					)
				}
			}

			toExecute.push(migration)
		}
		if (schemaState) {
			assertValidSchemaState(applySchemaState(schema, schemaState), toExecute[toExecute.length - 1]?.version ?? version ?? '(schema state)')
			return toExecute
		}
		// intentionally not using skippedErrors here
		const errors = SchemaValidator.validate(schema)
		if (errors.length > 0) {
			throw new InvalidSchemaError(
				toExecute[toExecute.length - 1]?.version ?? version ?? '(schema)',
				'Migration generates invalid schema: \n'
					+ errors.map(it => it.path.join('.') + ': ' + it.message).join('\n'),
			)
		}
		return toExecute
	}

	private describeWithSchemaState(schema: Schema, migration: Migration): ModificationDescriptionResult[] {
		const result: ModificationDescriptionResult[] = []
		for (const modification of migration.modifications) {
			const described = isSchemaStateModification(modification)
				? this.describeOverridden(schema, modification, migration.formatVersion)
				: this.migrationDescriber.describeModification(schema, modification, { formatVersion: migration.formatVersion })
			if (described) {
				schema = described.schema
				result.push(described)
			}
		}
		return result
	}

	/**
	 * A modification of a part that the schema state replaces. It was made against its branch, not the state on the server, so it
	 * may not fit; null then. Validation and actions that fit apply to the content migrations of the same call.
	 */
	private describeOverridden(schema: Schema, modification: Migration.Modification, formatVersion: number): ModificationDescriptionResult | null {
		try {
			const described = this.migrationDescriber.describeModification(schema, modification, { formatVersion })
			return { ...described, schema: { ...described.schema, acl: emptySchema.acl } }
		} catch {
			return null
		}
	}

	private assertNoSqlErrors(version: string, errors: readonly ValidationError[]): void {
		if (errors.length > 0) {
			throw new InvalidSchemaError(
				version,
				'Migration contains invalid SQL: \n' + errors.map(it => `${it.path.join('.')}: [${it.code}] ${it.message}`).join('\n'),
			)
		}
	}

	private sqlPreprocessor(text: string, variables: MigrationVariables): string {
		return Object.entries(variables).reduce(
			(content, [key, value]) => content.replace(new RegExp(`\\{\\{${key}\\}\\}`, 'g'), value),
			text,
		)
	}

	private async applyModification(
		db: Client,
		stages: Stage[],
		schema: Schema,
		modification: Migration.Modification,
		formatVersion: number,
		migrationVersion: string,
		project: { slug: string; systemSchema: string },
		metadataStore: SchemaDatabaseMetadataResolverStore,
	): Promise<[Schema]> {
		// Validation follows the input order and this the version order, so a modification may meet a schema it was not checked against.
		const {
			getSql,
			schema: newSchema,
		} = rejectSchemaUpdateError(migrationVersion, () => this.migrationDescriber.describeModification(schema, modification, { formatVersion }))
		for (const stage of stages) {
			// Read at the modification that uses it, so renames and drops before it in the same call are visible.
			const sql = await metadataStore.withMetadata(stage.schema, databaseMetadata =>
				getSql({
					systemSchema: project.systemSchema,
					databaseMetadata,
					invalidateDatabaseMetadata: () => metadataStore.invalidate(stage.schema),
				}))
			const processedSql = this.sqlPreprocessor(sql, {
				project_slug: project.slug,
				system_schema: project.systemSchema,
			})
			await this.executeOnStage(db, stage, processedSql, migrationVersion)
		}
		return [newSchema]
	}

	private async executeOnStage(db: Client, stage: Stage, sql: string, migrationVersion: string) {
		try {
			// One round trip: migration SQL is sent without parameters, so both run as one multi-statement query.
			await db.query('SET LOCAL search_path TO ' + wrapIdentifier(stage.schema) + ';\n' + sql)
		} catch (e) {
			// Not logged here: the statement may still be retried. The resolver logs the migration's final failure.
			if (e instanceof QueryError) {
				throw new MigrationFailedError(migrationVersion, e.message, e)
			}
			throw e
		}
	}
}

const applySchemaState = (schema: Schema, state: SchemaStateInput): Schema => ({
	...schema,
	acl: state.acl as Schema['acl'],
	validation: state.validation as Schema['validation'],
	actions: state.actions as Schema['actions'],
	settings: state.settings as Schema['settings'],
})

const assertValidSchemaState = (schema: Schema, version: string): void => {
	const errors = SchemaValidator.validate(schema)
	if (errors.length > 0) {
		throw new InvalidSchemaError(
			version,
			'Schema state is invalid: \n' + errors.map(it => `${it.path.join('.')}: [${it.code}] ${it.message}`).join('\n'),
		)
	}
}

/** A modification the schema cannot take (e.g. it removes a constraint the schema does not have) is the migration's fault, not the engine's. */
const rejectSchemaUpdateError = <T>(version: string, describe: () => T): T => {
	try {
		return describe()
	} catch (e) {
		if (e instanceof SchemaUpdateError) {
			throw new InvalidSchemaError(version, 'Migration cannot be applied to the schema: \n' + e.message)
		}
		throw e
	}
}

export abstract class MigrationError extends Error {
	public abstract code: MigrateErrorCode

	constructor(public readonly version: string, public readonly migrationError: string) {
		super(`${version}: ${migrationError}`)
	}
}

export class MustFollowLatestMigrationError extends MigrationError {
	code = MigrateErrorCode.MustFollowLatest
}

export class AlreadyExecutedMigrationError extends MigrationError {
	code = MigrateErrorCode.AlreadyExecuted
}

export class MigrationFailedError extends MigrationError {
	code = MigrateErrorCode.MigrationFailed

	constructor(version: string, migrationError: string, public readonly previous?: QueryError) {
		super(version, migrationError)
	}
}

export class InvalidSchemaError extends MigrationError {
	code = MigrateErrorCode.InvalidSchema
}

export class FailedContentMigrationError extends MigrationError {
	code = MigrateErrorCode.ContentMigrationFailed
}

export class NotSuccessfulContentMigrationError extends MigrationError {
	code = MigrateErrorCode.ContentMigrationNotSuccessful
}

export class ProjectNotEmptyError extends MigrationError {
	code = MigrateErrorCode.ProjectNotEmpty
}
