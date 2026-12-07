import { Connection } from './Connection'
import { EventManager } from './EventManager'
import { wrapIdentifier } from '../utils'
import { Notification } from 'pg'
import { CannotCommitError, DatabaseError, TerminatedConnectionError } from './errors'

export class Transaction implements Connection.TransactionLike {
	public get isClosed(): boolean {
		return this.state.isClosed
	}

	public on

	constructor(
		private readonly connection: Connection.AcquiredConnectionLike,
		private readonly savepointManager = new SavepointState(),
		private readonly state = new TransactionLikeState(),
	) {
		this.on = this.connection.on.bind(this.connection)
	}

	get eventManager() {
		return this.connection.eventManager
	}

	async scope<Result>(
		callback: (connection: Connection.TransactionLike) => Promise<Result> | Result,
		{ eventManager = this.eventManager }: { eventManager?: EventManager } = {},
	): Promise<Result> {
		return await this.connection.scope(async connection => {
			return await callback(new Transaction(connection, this.savepointManager, this.state))
		}, { eventManager })
	}

	async transaction<Result>(
		callback: (connection: Connection.TransactionLike) => Promise<Result> | Result,
		options?: { eventManager?: EventManager },
	): Promise<Result> {
		return await this.scope(async connection => {
			return await this.savepointManager.execute(connection, callback)
		}, options)
	}

	async query<Row extends Record<string, any>>(
		sql: string,
		parameters: any[] = [],
		meta: Record<string, any> = {},
	): Promise<Connection.Result<Row>> {
		if (this.isClosed) {
			throw new Error('Transaction is already closed')
		}
		return await this.connection.scope(async connection => {
			return connection.query(sql, parameters, meta)
		}, { eventManager: this.eventManager })
	}

	async rollback(): Promise<void> {
		await this.close('ROLLBACK', new EventManager(this.eventManager, null))
	}

	async commit(): Promise<void> {
		const abortable = this.eventManager
		// An abort decides only until COMMIT is sent: cancelling a COMMIT on the wire would leave its outcome unknown.
		// It is checked once the connection is ours, as COMMIT may wait behind another scope of the transaction.
		const commitResult = await this.close('COMMIT', new EventManager(this.eventManager, null), () => abortable.checkAborted())
		if (commitResult.command !== 'COMMIT') {
			throw new CannotCommitError('Unexpected commit result: ' + commitResult.command)
		}
	}

	private async close(command: string, eventManager: EventManager, beforeSend: () => void = () => {}) {
		if (this.isClosed) {
			throw new Error('Transaction is already closed')
		}
		const result = await this.connection.scope(connection => {
			beforeSend()
			return connection.query(command)
		}, { eventManager })
		this.state.close()
		return result
	}
}

class SavePoint implements Connection.TransactionLike {

	public on

	constructor(
		public readonly savepointName: string,
		public readonly savepointManager: SavepointState,
		private readonly connection: Connection.AcquiredConnectionLike,
		private readonly state = new TransactionLikeState(),
	) {
		this.on = this.connection.on.bind(this.connection)
	}

	get isClosed() {
		return this.state.isClosed
	}

	get eventManager() {
		return this.connection.eventManager
	}

	async scope<Result>(
		callback: (connection: Connection.TransactionLike) => Promise<Result> | Result,
		{ eventManager = this.eventManager }: { eventManager?: EventManager } = {},
	): Promise<Result> {
		return this.connection.scope(async connection => {
			return await callback(new SavePoint(this.savepointName, this.savepointManager, connection, this.state))
		}, { eventManager })
	}


	async transaction<Result>(
		callback: (connection: Connection.TransactionLike) => Promise<Result> | Result,
		options: { eventManager?: EventManager } = {},
	): Promise<Result> {
		return await this.scope(async connection => {
			return await this.savepointManager.execute(connection, callback)
		}, options)
	}

	async query<Row extends Record<string, any>>(
		sql: string,
		parameters: any[] = [],
		meta: Record<string, any> = {},
	): Promise<Connection.Result<Row>> {
		if (this.isClosed) {
			throw new Error(`Savepoint ${this.savepointName} is already closed.`)
		}
		return await this.connection.scope(connection => {
			return connection.query(sql, parameters, meta)
		}, { eventManager: this.eventManager })
	}

	async rollback(): Promise<void> {
		await this.close(`ROLLBACK TO SAVEPOINT ${wrapIdentifier(this.savepointName)}`, new EventManager(this.eventManager, null))
	}

	async commit(): Promise<void> {
		await this.close(`RELEASE SAVEPOINT ${wrapIdentifier(this.savepointName)}`, this.eventManager)
	}

	private async close(sql: string, eventManager: EventManager) {
		if (this.isClosed) {
			throw new Error(`Savepoint ${this.savepointName} is already closed.`)
		}
		await this.connection.scope(connection => connection.query(sql), { eventManager })
		this.state.close()
	}
}

class TransactionLikeState {
	private _isClosed = false

	public get isClosed(): boolean {
		return this._isClosed
	}

	public close(): void {
		this._isClosed = true
	}
}

class SavepointState {
	public counter = 1

	public async execute<Result>(
		connection: Connection.AcquiredConnectionLike,
		callback: (connection: Connection.TransactionLike) => Promise<Result> | Result,
	) {
		const savepointName = `savepoint_${this.counter++}`

		await connection.query(`SAVEPOINT ${wrapIdentifier(savepointName)}`)
		const savepoint = new SavePoint(savepointName, this, connection)
		return await executeTransaction(savepoint, callback)
	}
}

export const executeTransaction =  async <Result>(
	transaction: Connection.TransactionLike,
	callback: (connection: Connection.TransactionLike) => Promise<Result> | Result,
)  => {
	try {
		const result = await callback(transaction)
		if (!transaction.isClosed) {
			await transaction.commit()
		}
		return result
	} catch (e) {
		if (!transaction.isClosed) {
			try {
				await transaction.rollback()
			} catch (rollbackError) {
				// PostgreSQL already rolled back the transaction of a terminated connection.
				if (!(rollbackError instanceof TerminatedConnectionError)) {
					throw rollbackError
				}
			}
		}
		throw e
	}
}
