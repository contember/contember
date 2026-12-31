import { GraphQlClient, GraphQlClientError } from '@contember/graphql-client'
import { ExecutedMigration, ExecutedMigrationInfo } from './migrations.js'
import { SchemaState } from './SchemaStateManager.js'
import { Schema } from '@contember/schema'
import { schemaType } from '@contember/schema-utils'

export type MigrateError = {
	readonly code: MigrateErrorCode
	readonly migration: string
	readonly message: string
}

export enum MigrateErrorCode {
	MustFollowLatest = 'MUST_FOLLOW_LATEST',
	AlreadyExecuted = 'ALREADY_EXECUTED',
	InvalidFormat = 'INVALID_FORMAT',
	InvalidSchema = 'INVALID_SCHEMA',
	MigrationFailed = 'MIGRATION_FAILED',
	ProjectNotEmpty = 'PROJECT_NOT_EMPTY',
}

export type SnapshotInput = {
	formatVersion: number
	modifications: unknown[]
	covers: unknown[]
}

export type MigrateResponse = {
	readonly ok: boolean
	readonly errors: MigrateError[]
}

export class SystemClient {
	constructor(private readonly apiClient: GraphQlClient) {}

	public static create(baseUrl: string, projectName: string, apiToken: string): SystemClient {
		const graphqlClient = new GraphQlClient({ url: createSystemUrl(baseUrl, projectName), apiToken })
		return new SystemClient(graphqlClient)
	}

	public async migrate(migrations: any[], force = false, schemaState?: SchemaState): Promise<void> {
		const query = `
mutation($migrations: [Migration!]!, $schemaState: SchemaStateInput) {
	migrate: ${force ? 'forceMigrate' : 'migrate'}(migrations: $migrations, schemaState: $schemaState) {
		ok
		errors {
			code
			migration
			message: developerMessage
		}
	}
}
`
		const result = (
			await this.apiClient.execute<{
				migrate: { ok: boolean; errors: { code: MigrateErrorCode; migration: string; message: string }[] }
			}>(query, {
				variables: {
					migrations,
					schemaState: schemaState ?? null,
				},
			})
		).migrate
		if (!result.ok) {
			throw result.errors
		}
	}

	public async migrateFromSnapshot(snapshot: SnapshotInput, schemaState?: SchemaState): Promise<void> {
		const query = `
mutation($snapshot: SnapshotInput!, $schemaState: SchemaStateInput) {
	migrateFromSnapshot(snapshot: $snapshot, schemaState: $schemaState) {
		ok
		errors {
			code
			migration
			message: developerMessage
		}
	}
}
`
		const result = (
			await this.apiClient.execute<{
				migrateFromSnapshot: { ok: boolean; errors: { code: MigrateErrorCode; migration: string; message: string }[] }
			}>(query, {
				variables: {
					snapshot,
					schemaState: schemaState ?? null,
				},
			})
		).migrateFromSnapshot
		if (!result.ok) {
			throw result.errors
		}
	}

	public async migrationDelete(version: string): Promise<void> {
		const query = `
mutation($version: String!) {
	migrationDelete(migration: $version) {
		ok
		error {
			developerMessage
		}
	}
}
`
		const result = (
			await this.apiClient.execute<{
				migrationDelete: { ok: boolean; error?: { developerMessage: string } }
			}>(query, {
				variables: {
					version,
				},
			})
		).migrationDelete
		if (!result.ok) {
			throw result.error?.developerMessage
		}
	}

	public async migrationModify(version: string, modification: Partial<any>): Promise<void> {
		const query = `
mutation($version: String!, $modification: MigrationModification!) {
	migrationModify(migration: $version, modification: $modification) {
		ok
		error {
			developerMessage
		}
	}
}
`
		const result = (
			await this.apiClient.execute<{
				migrationModify: { ok: boolean; error?: { developerMessage: string } }
			}>(query, {
				variables: {
					version,
					modification,
				},
			})
		).migrationModify
		if (!result.ok) {
			throw result.error?.developerMessage
		}
	}

	/** The schema stored on the server. */
	public async getSchema(): Promise<Schema> {
		const { schema } = await this.apiClient.execute<{ schema: unknown }>(`query { schema }`, {})
		return schemaType(schema)
	}

	/** Whether the server has a schema state. `false` also from an engine that does not know the field yet. */
	public async hasSchemaState(): Promise<boolean> {
		try {
			return (await this.apiClient.execute<{ hasSchemaState: boolean }>(`query { hasSchemaState }`, {})).hasSchemaState
		} catch (e) {
			if (e instanceof GraphQlClientError && e.errors?.some(it => String(it?.message).startsWith('Cannot query field "hasSchemaState"'))) {
				return false
			}
			throw e
		}
	}

	public async listExecutedMigrations(): Promise<ExecutedMigrationInfo[]> {
		const query = `query {
	executedMigrations {
		name
		version
		formatVersion
		checksum
		executedAt
	}
}`
		return (
			await this.apiClient.execute<{
				executedMigrations: ExecutedMigrationInfo[]
			}>(query, {})
		).executedMigrations.map(it => ({ ...it, executedAt: new Date(it.executedAt) }))
	}

	public async getExecutedMigration(version: string): Promise<ExecutedMigration> {
		const query = `query($version: String!) {
	executedMigrations(version: $version) {
		name
		version
		formatVersion
		checksum
		executedAt
		modifications
	}
}`
		return (
			(
				await this.apiClient.execute<{
					executedMigrations: ExecutedMigration[]
				}>(query, { variables: { version } })
			).executedMigrations.map(it => ({ ...it, executedAt: new Date(it.executedAt) }))[0] || null
		)
	}
}

const createSystemUrl = (baseUrl: string, projectName: string) => {
	if (baseUrl.endsWith('/')) {
		baseUrl = baseUrl.substring(0, baseUrl.length - 1)
	}
	return baseUrl + '/system/' + projectName
}
