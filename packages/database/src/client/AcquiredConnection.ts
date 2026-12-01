import { Connection } from './Connection.js'
import { EventManager } from './EventManager.js'
import { Mutex, MutexDeadlockError } from '../utils/index.js'
import { executeTransaction, Transaction } from './Transaction.js'
import { ClientErrorCodes } from './errorCodes.js'
import {
	CheckViolationError,
	ForeignKeyViolationError,
	InvalidDataError,
	NotNullViolationError,
	QueryError,
	SerializationFailureError,
	TerminatedConnectionError,
	TransactionAbortedError,
	UniqueViolationError,
} from './errors.js'
import { PgClient } from './PgClient.js'
import { cancelRunningStatement } from './cancelRunningStatement.js'
import { Notification, Query, QueryResult, QueryResultRow } from 'pg'
import { RequestMemoryBudget, RequestMemoryBudgetExceededError } from './RequestMemoryBudget.js'
import { QueryAbort, QueryAbortedError } from './QueryAbort.js'

export class AcquiredConnection implements Connection.AcquiredConnectionLike {
	private mutex = new Mutex()

	constructor(
		private readonly pgClient: PgClient,
		public readonly eventManager: EventManager,
		private readonly physicalConnection = { terminated: false },
	) {
	}

	async scope<Result>(
		callback: (connection: Connection.AcquiredConnectionLike) => Promise<Result> | Result,
		options: { eventManager?: EventManager } = {},
	): Promise<Result> {
		return await this.mutex.execute(async () => {
			return await callback(new AcquiredConnection(this.pgClient, options.eventManager ?? this.eventManager, this.physicalConnection))
		})
	}

	async transaction<Result>(
		callback: (connection: Connection.TransactionLike) => Promise<Result> | Result,
		options: { eventManager?: EventManager } = {},
	): Promise<Result> {
		return await this.scope(async connection => {
			await connection.query('BEGIN', [])
			const transaction = new Transaction(connection)
			return await executeTransaction(transaction, callback)
		}, options)
	}

	async query<Row extends Record<string, any>>(
		sql: string,
		parameters: any[] = [],
		meta: Record<string, any> = {},
	): Promise<Connection.Result<Row>> {
		// A refusal before queryStart fires no event, so cleanup on a terminated connection stays out of query error metrics.
		this.refuseInterruptedOrTerminated()

		const query: Connection.Query = { sql, parameters, meta }

		try {
			this.eventManager.fire(EventManager.Event.queryStart, query)

			const result = await this.mutex.execute(async (): Promise<Connection.Result<Row>> => {
				// A query queued behind the one that exhausted the budget reports the budget, not the terminated connection.
				this.refuseInterruptedOrTerminated()
				const memoryBudget = this.eventManager.chargesMemoryBudget ? this.eventManager.memoryBudget : undefined
				const queryAbort = this.eventManager.queryAbort
				const startHrTime = process.hrtime.bigint()

				const pgResult = memoryBudget || queryAbort
					? await this.queryInterruptible<Row>(prepareSql(sql), parameters, memoryBudget, queryAbort)
					: await this.pgClient.query(prepareSql(sql), parameters)

				const endHrTime = process.hrtime.bigint()
				const durationUs = Math.floor(Number(endHrTime - startHrTime) / 1000)

				return {
					...pgResult,
					timing: {
						selfDuration: durationUs,
						totalDuration: durationUs,
					},
				}
			})

			this.eventManager.fire(EventManager.Event.queryEnd, query, result)

			return result
		} catch (error) {
			if (!(error instanceof Error)) {
				throw error
			}
			this.eventManager.fire(EventManager.Event.queryError, query, error)

			// neither a mutex deadlock nor an interruption is a postgres failure, keep them untranslated
			if (
				error instanceof MutexDeadlockError
				|| error instanceof RequestMemoryBudgetExceededError
				|| error instanceof QueryAbortedError
				|| error instanceof TerminatedConnectionError
			) {
				throw error
			}

			switch ((error as any).code) {
				case ClientErrorCodes.NOT_NULL_VIOLATION:
					throw new NotNullViolationError(sql, parameters, error)
				case ClientErrorCodes.FOREIGN_KEY_VIOLATION:
					throw new ForeignKeyViolationError(sql, parameters, error)
				case ClientErrorCodes.UNIQUE_VIOLATION:
					throw new UniqueViolationError(sql, parameters, error)
				case ClientErrorCodes.CHECK_VIOLATION:
					throw new CheckViolationError(sql, parameters, error)
				// both abort the transaction and succeed on a retry, so `retryTransaction` handles them alike
				case ClientErrorCodes.T_R_SERIALIZATION_FAILURE:
				case ClientErrorCodes.T_R_DEADLOCK_DETECTED:
					throw new SerializationFailureError(sql, parameters, error)
				case ClientErrorCodes.INVALID_TEXT_REPRESENTATION:
				case ClientErrorCodes.INVALID_DATETIME_FORMAT:
				case ClientErrorCodes.DATETIME_FIELD_OVERFLOW:
					throw new InvalidDataError(sql, parameters, error)
				case ClientErrorCodes.IN_FAILED_SQL_TRANSACTION:
					throw new TransactionAbortedError(sql, parameters, error)
				default:
					throw new QueryError(sql, parameters, error)
			}
		}
	}

	private refuseInterruptedOrTerminated(): void {
		// The interruption goes first: a connection it terminated reports it to every query still bound to it.
		this.eventManager.checkInterrupted()
		if (this.physicalConnection.terminated) {
			throw new TerminatedConnectionError()
		}
	}

	/** Charges the rows to the budget, if given, and stops the query once the budget is exceeded or the request aborts. */
	private async queryInterruptible<Row extends QueryResultRow>(
		sql: string,
		parameters: unknown[],
		budget: RequestMemoryBudget | undefined,
		queryAbort: QueryAbort | undefined,
	): Promise<Connection.Result<Row>> {
		return await new Promise<Connection.Result<Row>>((resolve, reject) => {
			let rows: Row[] | undefined
			let failure: Error | undefined
			const unsubscribes: (() => void)[] = []
			const cleanup = () => unsubscribes.splice(0).forEach(unsubscribe => unsubscribe())
			const stop = (error: Error) => {
				failure = error
				if (rows) {
					rows.length = 0
				}
				cleanup()
				// An interruption invalidates this connection; the enclosing pool scope disposes it.
				// Closing it also keeps a late cancel request from hitting the next statement of a reused connection.
				this.physicalConnection.terminated = true
				// Ending the socket alone leaves a statement still waiting for its first row running on the server.
				// Cancelling is best effort and must not mask the interruption.
				void cancelRunningStatement(this.pgClient).catch(() => {})
				void this.pgClient.end().catch(reject)
				reject(error)
			}
			const settle = (error: Error | null, result?: QueryResult<Row>) => {
				cleanup()
				if (failure || error) {
					reject(failure || error)
				} else if (result) {
					resolve(result)
				} else {
					reject(new Error('PostgreSQL query completed without a result'))
				}
			}
			// A sibling query of the request may exhaust the budget or the request may abort while this one still waits for its first row.
			if (budget) {
				unsubscribes.push(budget.onExceeded(stop))
			}
			if (queryAbort && !failure) {
				unsubscribes.push(queryAbort.onAbort(stop))
			}
			if (failure) {
				return
			}
			if (!budget) {
				this.pgClient.query<Row>(sql, parameters).then(result => settle(null, result), settle)
				return
			}
			const config = { text: sql, values: parameters, callback: settle }
			const query = new Query<Row>(config)
			query.on('row', (row, result) => {
				rows = result?.rows
				if (failure) {
					if (rows) {
						rows.length = 0
					}
					return
				}
				try {
					budget.addDatabaseRow(row)
				} catch (error) {
					if (!failure) {
						stop(error instanceof Error ? error : new Error('Failed to account for database row', { cause: error }))
					}
				}
			})
			try {
				this.pgClient.query(query)
			} catch (error) {
				cleanup()
				reject(error)
			}
		})
	}

	on(event: 'end' | 'notification' | 'error', cb: (() => void) | ((notification: Notification) => void) | ((error: any) => void)) {
		this.pgClient.on(event as any, cb)
		return () => this.pgClient.off(event as any, cb)
	}
}

function prepareSql(sql: string) {
	let parameterIndex = 0
	return sql.replace(/(\\*)\?/g, ({}, numOfEscapes) => (numOfEscapes.length % 2 ? '?' : `$${++parameterIndex}`))
}
