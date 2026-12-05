import { EventsStatementTimeout, OldValuesQuery } from '../../model/index.js'
import { createBatchLoader } from '../../utils/batchQuery.js'
import { LoaderFactory } from '../SystemResolverContext.js'

export const createOldValuesLoaderFactory = (statementTimeout: EventsStatementTimeout): LoaderFactory<string, object> => db =>
	createBatchLoader<string, Record<string, object>, object>(
		async ids => {
			return statementTimeout.run(db, db => db.queryHandler.fetch(new OldValuesQuery(ids)))
		},
		(id, items) => items[id] ?? {},
	)
