import { DatabaseQuery, DatabaseQueryable, SelectBuilder } from '@contember/database'

/** Whether ACL, validation, actions and settings of the stored schema come from a schema state, not only from migrations. */
export class HasSchemaStateQuery extends DatabaseQuery<boolean> {
	async fetch(queryable: DatabaseQueryable): Promise<boolean> {
		const query = SelectBuilder.create<{ has_state: boolean }>()
			.from('schema')
			.select('has_state')
			.where({
				id: 'single',
			})

		const row = this.fetchOneOrNull(await query.getResult(queryable.db))
		return row?.has_state ?? false
	}
}
