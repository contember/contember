import { Client, Connection, DatabaseConfig, EventManager } from '@contember/database'
import { expect } from 'bun:test'
import { isDeepStrictEqual } from 'node:util'

export interface ExpectedQuery {
	sql: string
	parameters?: any[]
	response: Partial<Connection.Result>
}
class CounterRef {
	public value = 0
}

export class ConnectionMock implements Connection.ConnectionType, Connection.TransactionLike {
	public config: DatabaseConfig = { database: '', host: '', password: '', user: '', port: 5432 }

	constructor(
		private readonly queries: ExpectedQuery[],
		private counter = new CounterRef(),
		public readonly eventManager = new EventManager(),
	) {
	}

	async query<Row extends Record<string, any>>(
		sql: string,
		parameters?: any[],
		meta?: any,
	): Promise<Connection.Result<Row>> {
		const expected = this.queries.shift() || { sql: '', parameters: [], response: {} }

		const actualSql = sql.replace(/\s+/g, ' ').toLowerCase()
		const expectedSql = expected.sql.replace(/\s+/g, ' ').toLowerCase()
		this.counter.value++
		// console.log({sql, parameters, response: {}})
		const expectedMsg = `Expected query #${this.counter.value} does not match SQL:
${sql}
with following parameters
${JSON.stringify(parameters, undefined, '  ')}

Expected:
${expected.sql}`
		if (actualSql !== expectedSql) {
			expect().fail(expectedMsg)
		}

		const evm = this.eventManager
		if (expected.parameters) {
			if ((parameters?.length ?? 0) !== expected.parameters.length) {
				expect().fail(expectedMsg)
			}

			for (let index in expected.parameters) {
				const expectedParameter = expected.parameters[index]
				const actualParameter = (parameters || [])[index]
				if (typeof expectedParameter === 'function') {
					if (!expectedParameter(actualParameter)) {
						expect().fail(expectedMsg)
					}
				} else {
					if (!isDeepStrictEqual(expectedParameter, actualParameter)) {
						expect().fail(expectedMsg)
					}
				}
			}
		}
		const query = { sql: expected.sql, parameters: expected.parameters ?? [], meta }
		evm.fire(EventManager.Event.queryStart, query)
		await new Promise(resolve => setTimeout(resolve, 1))
		evm.fire(EventManager.Event.queryEnd, query, {} as any)

		return expected.response as any
	}

	async scope<Result>(
		callback: (connection: Connection.TransactionLike) => Promise<Result> | Result,
		options: { eventManager?: EventManager } = {},
	): Promise<Result> {
		return await callback(new ConnectionMock(this.queries, this.counter, new EventManager(options.eventManager ?? this.eventManager)))
	}

	async transaction<Result>(
		trx: (connection: Connection.TransactionLike) => Promise<Result> | Result,
		options: { eventManager?: EventManager } = {},
	): Promise<Result> {
		await this.query('BEGIN;')
		const transaction = new ConnectionMock(this.queries, this.counter, new EventManager(options.eventManager ?? this.eventManager))
		try {
			const result = await trx(transaction)
			if (!transaction.isClosed) {
				await transaction.commit()
			}
			return result
		} catch (e) {
			if (!transaction.isClosed) {
				try {
					await transaction.rollback()
				} catch (rollbackError) {
					// a ROLLBACK the test did not expect must not hide the error that caused it
					throw new AggregateError([e, rollbackError], 'The transaction failed and its ROLLBACK did not match the expected query')
				}
			}
			throw e
		}
	}

	isClosed: boolean = false

	async commit(): Promise<void> {
		this.isClosed = true
		await this.query('COMMIT;')
	}

	async rollback(): Promise<void> {
		this.isClosed = true
		await this.query('ROLLBACK;')
	}

	public createClient(schema: string, meta: Record<string, any>): Client {
		return new Client(this, schema, meta, new EventManager(this.eventManager))
	}

	public on() {
		return () => null
	}

	getPoolStatus() {
		return undefined
	}
}

export const createConnectionMock = (
	queries: ExpectedQuery[],
): Connection.ConnectionType => {
	return new ConnectionMock(queries)
}
