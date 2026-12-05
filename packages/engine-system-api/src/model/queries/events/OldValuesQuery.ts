import { DatabaseQuery, DatabaseQueryable, wrapIdentifier } from '@contember/database'

/**
 * Old values of a row before each given event: per column, the value from the latest earlier event of the same row.
 */
export class OldValuesQuery extends DatabaseQuery<Record<string, object>> {
	constructor(private readonly ids: readonly string[]) {
		super()
	}

	async fetch({ db }: DatabaseQueryable): Promise<Record<string, object>> {
		if (this.ids.length === 0) {
			return {}
		}
		const eventData = `${wrapIdentifier(db.schema)}.${wrapIdentifier('event_data')}`

		// One pass over each row's history: a marker per (event, column) takes the latest change sorted strictly before it (ord 0 < 1).
		// `row_ids -> 0` is redundant but hits the existing index; JSONB_EACH is avoided as it allocates per call outside work_mem.
		const sql = `
			WITH page AS (
				SELECT id, row_ids, created_at FROM ${eventData} WHERE id = ANY(?::uuid[])
			), page_row AS (
				SELECT row_ids, MAX(created_at) AS until FROM page GROUP BY row_ids
			), change AS (
				SELECT history.row_ids, history.created_at, changed.key, detoasted.values -> changed.key AS value
				FROM page_row
				JOIN ${eventData} AS history
					ON history.row_ids -> 0 = page_row.row_ids -> 0
					AND history.row_ids = page_row.row_ids
					AND history.created_at < page_row.until
				-- Detoasts a large value once per event, not once per column: "|| '{}'" forces the detoast (a bare column passes
				-- the TOAST pointer on) and OFFSET 0 keeps the subquery from being inlined into every "->".
				CROSS JOIN LATERAL (SELECT history.values || '{}'::jsonb AS values OFFSET 0) AS detoasted
				CROSS JOIN JSONB_OBJECT_KEYS(detoasted.values) AS changed(key)
			), row_key AS (
				SELECT DISTINCT row_ids, key FROM change
			), stream AS (
				SELECT row_ids, key, created_at, 1 AS ord, value, NULL::uuid AS page_id FROM change
				UNION ALL
				SELECT page.row_ids, row_key.key, page.created_at, 0, NULL, page.id FROM page JOIN row_key USING (row_ids)
			), grouped AS (
				SELECT
					*,
					COUNT(*) FILTER (WHERE ord = 1) OVER (PARTITION BY row_ids, key ORDER BY created_at, ord ROWS UNBOUNDED PRECEDING) AS change_no
				FROM stream
			), resolved AS (
				SELECT page_id, key, change_no, FIRST_VALUE(value) OVER (PARTITION BY row_ids, key, change_no ORDER BY created_at, ord) AS value
				FROM grouped
			)
			SELECT page_id AS id, JSONB_OBJECT_AGG(key, value) AS values
			FROM resolved
			WHERE page_id IS NOT NULL AND change_no > 0
			GROUP BY page_id`

		const result = await db.query<{ id: string; values: object }>(sql, [this.ids])
		return Object.fromEntries(result.rows.map(it => [it.id, it.values]))
	}
}
