import { DatabaseContext } from '../database/index.js'

/**
 * Optional `statement_timeout` for the statements of the System API `events` query and its `oldValues`.
 * Unset, they run as long as the database lets them.
 */
export class EventsStatementTimeout {
	constructor(private readonly timeoutMs: number | undefined) {}

	/** Applies the timeout to the rest of the current transaction. */
	async apply(trx: DatabaseContext): Promise<void> {
		if (this.timeoutMs !== undefined) {
			await trx.client.query(`SELECT set_config('statement_timeout', ?, true)`, [`${this.timeoutMs}ms`])
		}
	}

	/** Runs the callback in its own transaction with the timeout applied, or directly when no timeout is set. */
	async run<T>(db: DatabaseContext, cb: (db: DatabaseContext) => Promise<T>): Promise<T> {
		if (this.timeoutMs === undefined) {
			return await cb(db)
		}
		return await db.transaction(async trx => {
			await this.apply(trx)
			return await cb(trx)
		})
	}
}
