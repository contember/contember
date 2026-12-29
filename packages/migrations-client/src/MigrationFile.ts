import { isSchemaStateModification, Migration } from '@contember/schema-migrations'
import { JSONObject } from './utils/json.js'
import { SchemaVersionBuilder } from './SchemaVersionBuilder.js'

export interface MigrationFile {
	path: string
	version: string
	name: string

	getContent: () => Promise<MigrationContent>
}

export const isSchemaMigration = (content: MigrationContent): content is SchemaMigration =>
	typeof content !== 'function' && 'modifications' in content

/** Whether the migration changes ACL, validation, actions or settings, which the state files override in schema state mode. */
export const changesSchemaState = (content: MigrationContent): boolean =>
	isSchemaMigration(content) && content.modifications.some(isSchemaStateModification)

export type ResolvedMigrationContent =
	| SchemaMigration
	| ContentMigration

export type MigrationContent =
	| ResolvedMigrationContent
	| ContentMigrationFactory

export type SchemaMigration =
	& {
		type: 'schema'
	}
	& Migration

export type ContentMigration = {
	type: 'content'
	version: string
	name: string
	queries: ContentMigrationQuery[]
}

export type ContentMigrationFactoryArgs = {
	apiBaseUrl: string
	projectName: string
	apiToken: string
	migration: MigrationFile
	schemaVersionBuilder: SchemaVersionBuilder
}

export type ContentMigrationFactory = {
	type: 'factory'
	factory: (args: ContentMigrationFactoryArgs) => Promise<ContentMigration>
}

export type ContentMigrationQuery = {
	query: string
	variables?: JSONObject
	stage?: string
	checkMutationResult?: boolean
}
