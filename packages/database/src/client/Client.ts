import { DeleteBuilder, InsertBuilder, SelectBuilder, UpdateBuilder } from '../builders/index.js'
import { DatabaseQueryable } from '../queryable/index.js'
import { Connection } from './Connection.js'
import { EventManager } from './EventManager.js'
import { QueryHandler } from '@contember/queryable'
import { withDatabaseAdvisoryLock, wrapIdentifier } from '../utils/index.js'
import { RequestMemoryBudget } from './RequestMemoryBudget.js'
import { QueryAbort } from './QueryAbort.js'

class Client<ConnectionType extends Connection.ConnectionLike = Connection.ConnectionLike> implements Connection.Queryable {
	constructor(
		public readonly connection: ConnectionType,
		public readonly schema: string,
		public readonly queryMeta: Record<string, any>,
		public readonly eventManager: EventManager = new EventManager(connection.eventManager),
	) {
	}

	public forSchema(schema: string): Client<ConnectionType> {
		const eventManager = new EventManager(
			this.eventManager.parent,
			this.eventManager.memoryBudget,
			this.eventManager.chargesMemoryBudget,
			this.eventManager.queryAbort,
		)
		return new Client<ConnectionType>(this.connection, schema, this.queryMeta, eventManager)
	}

	/**
	 * Binds the request memory budget: every query of the returned client is refused once the budget is exhausted.
	 * With `chargeRows`, the rows the client fetches are also accounted against the budget.
	 */
	public withMemoryBudget(memoryBudget: RequestMemoryBudget, { chargeRows = true }: { chargeRows?: boolean } = {}): Client<ConnectionType> {
		return new Client(this.connection, this.schema, this.queryMeta, new EventManager(this.eventManager, memoryBudget, chargeRows))
	}

	/**
	 * Binds an abort signal: once it aborts, every query of the returned client is refused, and a running one is cancelled
	 * on the server and its connection closed, so the enclosing transaction rolls back.
	 */
	public withAbortSignal(signal: AbortSignal): Client<ConnectionType> {
		return new Client(this.connection, this.schema, this.queryMeta, new EventManager(this.eventManager, undefined, undefined, new QueryAbort(signal)))
	}

	async scope<T>(callback: (wrapper: Client<ConnectionType & Connection.AcquiredConnectionLike>) => Promise<T> | T): Promise<T> {
		return await this.connection.scope(
			connection =>
				callback(
					new Client(
						connection as ConnectionType & Connection.AcquiredConnectionLike,
						this.schema,
						this.queryMeta,
						new EventManager(connection.eventManager),
					),
				),
			{ eventManager: this.eventManager },
		)
	}

	async transaction<T>(transactionScope: (wrapper: Client<Connection.TransactionLike>) => Promise<T> | T): Promise<T> {
		return await this.connection.transaction(
			transaction =>
				transactionScope(
					new Client<Connection.TransactionLike>(
						transaction,
						this.schema,
						this.queryMeta,
						new EventManager(transaction.eventManager),
					),
				),
			{ eventManager: this.eventManager },
		)
	}

	async locked<T>(lock: number, callback: (wrapper: Client<Connection.ConnectionLike>) => Promise<T> | T): Promise<T> {
		return await this.scope(client => withDatabaseAdvisoryLock(client.connection, lock, () => callback(client)))
	}

	selectBuilder<Result = SelectBuilder.Result>(): SelectBuilder<Result> {
		return SelectBuilder.create<Result>()
	}

	insertBuilder(): InsertBuilder<InsertBuilder.AffectedRows> {
		return InsertBuilder.create()
	}

	updateBuilder(): UpdateBuilder<UpdateBuilder.AffectedRows> {
		return UpdateBuilder.create()
	}

	deleteBuilder(): DeleteBuilder<DeleteBuilder.AffectedRows> {
		return DeleteBuilder.create()
	}

	async query<Row extends Record<string, any>>(
		sql: string,
		parameters: readonly any[] = [],
		meta: Record<string, any> = {},
	): Promise<Connection.Result<Row>> {
		this.eventManager.checkInterrupted()
		return this.connection.scope(
			connection => connection.query(sql, parameters, { ...this.queryMeta, ...meta }),
			{ eventManager: this.eventManager },
		)
	}

	createQueryHandler(): QueryHandler<DatabaseQueryable> {
		const handler = new QueryHandler(
			new DatabaseQueryable(this, {
				get(): QueryHandler<DatabaseQueryable> {
					return handler
				},
			}),
		)
		return handler
	}
}

export { Client }
