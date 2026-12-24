import { PredicateFactory, PredicatesInjector } from '../acl/index.js'
import { PathFactory, SelectBuilderFactory, WhereBuilder } from './select/index.js'
import { UniqueWhereExpander } from '../inputProcessing/index.js'
import { JunctionTableManager } from './JunctionTableManager.js'
import { DeleteExecutor } from './delete/index.js'
import { Updater } from './update/index.js'
import { Inserter } from './insert/index.js'
import { Model } from '@contember/schema'
import { Client, Connection, DatabaseMetadata, RequestMemoryBudget } from '@contember/database'
import { Mapper } from './Mapper.js'
import { Providers } from '@contember/schema-utils'

export type MapperFactoryHook = (mapper: Mapper) => void

export class MapperFactory {
	public readonly hooks: MapperFactoryHook[] = []

	constructor(
		private readonly db: Client,
		private readonly identityId: string,
		private readonly schema: Model.Schema,
		private readonly schemaDatabaseMetadata: DatabaseMetadata,
		private readonly predicateFactory: PredicateFactory,
		private readonly predicatesInjector: PredicatesInjector,
		private readonly selectBuilderFactory: SelectBuilderFactory,
		private readonly uniqueWhereExpander: UniqueWhereExpander,
		private readonly whereBuilder: WhereBuilder,
		private readonly junctionTableManager: JunctionTableManager,
		private readonly deleteExecutor: DeleteExecutor,
		private readonly updater: Updater,
		private readonly inserter: Inserter,
		private readonly pathFactory: PathFactory,
		private readonly providers: Providers,
		private readonly memoryBudget?: RequestMemoryBudget,
	) {
	}

	public create() {
		return this.createInternal(this.db)
	}

	public async transaction<T>(cb: (mapper: Mapper<Connection.TransactionLike>) => Promise<T>): Promise<T> {
		// Refused here as well as by the bound `db`, so an exhausted request stops before it queues for a pool connection.
		this.memoryBudget?.check()
		return await this.db.transaction(async trx => {
			await trx.connection.query(Connection.REPEATABLE_READ)
			const mapper = this.createInternal(trx)
			return await cb(mapper)
		})
	}

	private createInternal<T extends Connection.ConnectionLike>(db: Client<T>) {
		const mapper = new Mapper<T>(
			db,
			this.identityId,
			this.providers.uuid(),
			this.schema,
			this.schemaDatabaseMetadata,
			this.predicateFactory,
			this.predicatesInjector,
			this.selectBuilderFactory,
			this.uniqueWhereExpander,
			this.whereBuilder,
			this.junctionTableManager,
			this.deleteExecutor,
			this.updater,
			this.inserter,
			this.pathFactory,
			this.memoryBudget,
		)
		this.hooks.forEach(it => it(mapper))
		return mapper
	}
}
