import { DatabaseQuery, DatabaseQueryable, SelectBuilder } from '@contember/database'
import { SchemaMeta } from '../../migrations/index.js'

/** The stored schema's identity without the schema itself, so a caller can tell whether its copy is current cheaply. */
export class SchemaMetaQuery extends DatabaseQuery<SchemaMeta | null> {
	async fetch(queryable: DatabaseQueryable): Promise<SchemaMeta | null> {
		const query = SelectBuilder.create<{
			checksum: string
			version: string
			updated_at: Date
			migration_id: number
		}>()
			.from('schema')
			.select('checksum')
			.select('version')
			.select('updated_at')
			.select('migration_id')
			.where({
				id: 'single',
			})

		const row = this.fetchOneOrNull(await query.getResult(queryable.db))
		if (!row) {
			return null
		}
		return {
			checksum: row.checksum,
			version: row.version,
			updatedAt: row.updated_at,
			id: row.migration_id,
		}
	}
}
