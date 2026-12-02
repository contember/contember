import { EventManager } from './EventManager.js'
import { Client } from './Client.js'
import { Pool, PoolConfig, PoolStatus } from './Pool.js'
import { createPgClientFactory } from '../utils/index.js'
import { DatabaseConfig } from '../types.js'
import { AcquiredConnection } from './AcquiredConnection.js'
import { ScopeLimitedConnection } from './ScopeLimitedConnection.js'
import { Notification } from 'pg'
import { DatabaseError } from './errors.js'
import { ClientErrorCodes } from './errorCodes.js'

class Connection implements Connection.ConnectionLike, Connection.ClientFactory, Connection.PoolStatusProvider {
	constructor(
		private readonly pool: Pool,
		public readonly eventManager: EventManager = new EventManager(null),
		private readonly options: Connection.Options = {},
	) {
	}

	public static create(
		{ pool = {}, ...config }: DatabaseConfig & { pool?: Omit<PoolConfig, 'logError'> },
		logError: (error: Error) => void,
		options: Connection.Options = {},
	): Connection {
		return new Connection(new Pool(createPgClientFactory(config), { ...pool, logError }), new EventManager(null), options)
	}

	public static createSingle(
		config: DatabaseConfig,
		logError: (error: Error) => void,
	): Connection {
		return new Connection(new Pool(createPgClientFactory(config), { maxConnections: 1, maxIdle: 0, logError }))
	}

	public createClient(schema: string, queryMeta: Record<string, any>): Client {
		return new Client(this, schema, queryMeta, new EventManager(this.eventManager))
	}

	/**
	 * Returns a view of this connection that limits how many pool connections may be
	 * acquired concurrently through it. Intended to be created per HTTP request so that
	 * a single request cannot starve the shared pool. The returned view shares the same
	 * underlying pool; only top-level scopes are counted (nested scopes reuse the already
	 * acquired connection), so the limit must be at least 1.
	 */
	public withMaxConnections(maxConnections: number): Connection.ConnectionType {
		return new ScopeLimitedConnection(this, maxConnections)
	}

	async scope<Result>(
		callback: (connection: Connection.AcquiredConnectionLike) => Promise<Result> | Result,
		options: { eventManager?: EventManager } = {},
	): Promise<Result> {
		const eventManager = new EventManager(options.eventManager ?? this.eventManager)
		eventManager.checkInterrupted()
		// Each retry disposes the stale connection it got, so the loop ends once the idle connections are used up.
		while (true) {
			const attempt = await this.scopeOnce(callback, eventManager)
			if (!attempt.stale) {
				return attempt.result
			}
		}
	}

	private async scopeOnce<Result>(
		callback: (connection: Connection.AcquiredConnectionLike) => Promise<Result> | Result,
		eventManager: EventManager,
	): Promise<{ stale: false; result: Result } | { stale: true }> {
		const acquired = await this.pool.acquire()
		// A budget exhausted or a request aborted while waiting for the pool must not cost a healthy connection.
		try {
			eventManager.checkInterrupted()
		} catch (e) {
			this.pool.release(acquired)
			throw e
		}
		const reused = acquired.uses > 1
		// pg emits `error` only for a connection lost unexpectedly, not for its own end(), e.g. after an exhausted budget.
		let lost = false
		let answered = false
		const onError = () => {
			lost = true
		}
		const onAnswer = () => {
			answered = true
		}
		acquired.client.on('error', onError)
		eventManager.on(EventManager.Event.queryEnd, onAnswer)
		try {
			const connection = new AcquiredConnection(acquired.client, eventManager)
			const result = await callback(connection)
			this.pool.release(acquired)

			return { stale: false, result }
		} catch (e) {
			this.pool.dispose(acquired)
			// The server closed a pooled connection before answering anything, e.g. a pooler or replica restart.
			if (this.options.retryStaleConnection && reused && !answered && (lost || isConnectionLoss(e))) {
				return { stale: true }
			}
			throw e
		} finally {
			acquired.client.off('error', onError)
			eventManager.removeListener(EventManager.Event.queryEnd, onAnswer)
		}
	}

	async transaction<Result>(
		callback: (connection: Connection.TransactionLike) => Promise<Result> | Result,
		options: { eventManager?: EventManager } = {},
	): Promise<Result> {
		return await this.scope(async connection => {
			return await connection.transaction(callback)
		}, options)
	}

	async query<Row extends Record<string, any>>(
		sql: string,
		parameters: any[] = [],
		meta: Record<string, any> = {},
	): Promise<Connection.Result<Row>> {
		return await this.scope(async connection => {
			return await connection.query(sql, parameters, meta)
		})
	}

	async end(): Promise<void> {
		await this.pool.end()
	}

	public async clearPool(): Promise<void> {
		await this.pool.closeIdle()
	}

	getPoolStatus(): PoolStatus {
		return this.pool.getPoolStatus()
	}
}

const connectionLossCodes = new Set<string>([
	ClientErrorCodes.CONNECTION_EXCEPTION,
	ClientErrorCodes.CONNECTION_DOES_NOT_EXIST,
	ClientErrorCodes.CONNECTION_FAILURE,
	ClientErrorCodes.ADMIN_SHUTDOWN,
	ClientErrorCodes.CRASH_SHUTDOWN,
])

const isConnectionLoss = (error: unknown): boolean =>
	error instanceof DatabaseError && error.code !== undefined && connectionLossCodes.has(error.code)

namespace Connection {
	export interface Options {
		/**
		 * Runs a scope again on another connection when a connection taken from the pool turns out to be closed by
		 * the server before it answered anything. Only for connections whose scopes may run twice, such as a read replica.
		 */
		retryStaleConnection?: boolean
	}

	export interface Queryable {
		readonly eventManager: EventManager

		query<Row extends Record<string, any>>(
			sql: string,
			parameters?: readonly any[],
			meta?: Record<string, any>,
		): Promise<Connection.Result<Row>>
	}

	export interface Transactional {
		transaction<Result>(
			trx: (connection: TransactionLike) => Promise<Result> | Result,
			options?: { eventManager?: EventManager },
		): Promise<Result>
	}

	export type ConnectionType =
		& Connection.ConnectionLike
		& Connection.ClientFactory
		& Connection.PoolStatusProvider

	export interface ConnectionLike<T = {}> extends Transactional, Queryable {
		scope<Result>(
			callback: (connection: T & AcquiredConnectionLike) => Promise<Result> | Result,
			options?: { eventManager?: EventManager },
		): Promise<Result>
	}

	export interface AcquiredConnectionLike<T = {}> extends ConnectionLike<T> {
		on(event: 'notification', listener: (message: Notification) => void): () => void
		on(event: 'end', listener: () => void): () => void
		on(event: 'error', listener: (error: any) => void): () => void
	}

	export interface ClientFactory {
		createClient(schema: string, queryMeta: Record<string, any>): Client
	}

	export interface PoolStatusProvider {
		getPoolStatus(): PoolStatus | undefined
	}

	export interface TransactionLike extends AcquiredConnectionLike<TransactionLike> {
		readonly isClosed: boolean

		rollback(): Promise<void>

		commit(): Promise<void>
	}

	export interface Query {
		readonly sql: string
		readonly parameters: any[]
		readonly meta: Record<string, any>
	}

	export interface Result<Row extends Record<string, any> = Record<string, any>> {
		readonly command?: string
		readonly rowCount: number | null
		readonly rows: Row[]
		readonly timing?: {
			selfDuration: number
			/** @deprecated both selfDuration and totalDuration now contains same number */
			totalDuration: number
		}
	}

	export const REPEATABLE_READ = 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ'
}

export { Connection }
