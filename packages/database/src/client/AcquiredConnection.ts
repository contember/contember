import { Connection } from './Connection'
import { EventManager } from './EventManager'
import { Mutex } from '../utils'
import { executeTransaction, Transaction } from './Transaction'
import { ClientErrorCodes } from './errorCodes'
import {
	ForeignKeyViolationError,
	InvalidDataError,
	NotNullViolationError,
	QueryError,
	SerializationFailureError,
	TerminatedConnectionError,
	TransactionAbortedError,
	UniqueViolationError,
} from './errors'
import { PgClient } from './PgClient'
import { Notification, QueryResultRow } from 'pg'
import { cancelRunningStatement } from './cancelRunningStatement'
import { QueryAbort, QueryAbortedError } from './QueryAbort'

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
		return await this.mutex.execute(async () => {
			// A refusal before queryStart fires no event, so cleanup on a terminated connection stays out of query error metrics.
			this.refuseAbortedOrTerminated()
			try {
				this.eventManager.fire(EventManager.Event.queryStart, { sql, parameters, meta })

				let result: Connection.Result<Row>
				const startHrTime = process.hrtime.bigint()

				const queryAbort = this.eventManager.queryAbort
				result = queryAbort
					? await this.queryAbortable<Row>(prepareSql(sql), parameters, queryAbort)
					: await this.pgClient.query(prepareSql(sql), parameters)

				const endHrTime = process.hrtime.bigint()
				const durationUs = Math.floor(Number(endHrTime - startHrTime) / 1000)
				result = {
					...result,
					timing: {
						selfDuration: durationUs,
						totalDuration: durationUs,
					},
				}

				this.eventManager.fire(EventManager.Event.queryEnd, { sql, parameters, meta }, result)

				return result
			} catch (error) {
				if (!(error instanceof Error)) {
					throw error
				}
				this.eventManager.fire(EventManager.Event.queryError, { sql, parameters, meta }, error)

				// an abort is not a postgres failure, keep it untranslated
				if (error instanceof QueryAbortedError || error instanceof TerminatedConnectionError) {
					throw error
				}

				switch ((error as any).code) {
					case ClientErrorCodes.NOT_NULL_VIOLATION:
						throw new NotNullViolationError(sql, parameters, error)
					case ClientErrorCodes.FOREIGN_KEY_VIOLATION:
						throw new ForeignKeyViolationError(sql, parameters, error)
					case ClientErrorCodes.UNIQUE_VIOLATION:
						throw new UniqueViolationError(sql, parameters, error)
					// both abort the transaction and succeed on a retry, so `retryTransaction` handles them alike
					case ClientErrorCodes.T_R_SERIALIZATION_FAILURE:
					case ClientErrorCodes.T_R_DEADLOCK_DETECTED:
						throw new SerializationFailureError(sql, parameters, error)
					case ClientErrorCodes.INVALID_TEXT_REPRESENTATION:
					case ClientErrorCodes.DATETIME_FIELD_OVERFLOW:
						throw new InvalidDataError(sql, parameters, error)
					case ClientErrorCodes.IN_FAILED_SQL_TRANSACTION:
						throw new TransactionAbortedError(sql, parameters, error)
					default:
						throw new QueryError(sql, parameters, error)
				}
			}
		})
	}

	private refuseAbortedOrTerminated(): void {
		// The abort goes first: a connection it terminated reports it to every query still bound to it.
		this.eventManager.checkAborted()
		if (this.physicalConnection.terminated) {
			throw new TerminatedConnectionError()
		}
	}

	/** Runs the query and stops it once the request aborts, also while it still waits for its first row. */
	private async queryAbortable<Row extends QueryResultRow>(
		sql: string,
		parameters: unknown[],
		queryAbort: QueryAbort,
	): Promise<Connection.Result<Row>> {
		let unsubscribe = () => {}
		const aborted = new Promise<never>((resolve, reject) => {
			unsubscribe = queryAbort.onAbort(error => {
				// An abort invalidates this connection; the enclosing pool scope disposes it.
				// Closing it also keeps a late cancel request from hitting the next statement of a reused connection.
				this.physicalConnection.terminated = true
				// Ending the socket alone leaves a statement still waiting for its first row running on the server.
				// Cancelling is best effort and must not mask the abort.
				cancelRunningStatement(this.pgClient).catch(() => {})
				this.pgClient.end().catch(() => {})
				reject(error)
			})
		})
		const running = this.pgClient.query<Row>(sql, parameters)
		// Once an abort ends the connection, the query rejects too; the abort is the error reported.
		running.catch(() => {})
		try {
			return await Promise.race([running, aborted])
		} finally {
			unsubscribe()
		}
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
