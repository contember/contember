import { ContentMutation, ContentOperation, ContentQuery } from '../nodes/index.js'
import { GraphQlField } from '@contember/graphql-builder'
import { ContentOperationSet } from './ContentOperationSet.js'
import { createMutationOperationSet } from './createMutationOperationSet.js'
import { createQueryOperationSet } from './createQueryOperationSet.js'

/** The queries that close the transaction share one `query` field without an alias, since the API resolves an aliased one to null. */
export const createTransactionOperationSet = (
	input:
		| Record<string, ContentMutation<any> | ContentQuery<any>>
		| ContentMutation<any>
		| ContentMutation<any>[],
): ContentOperationSet<any> => {
	if (input instanceof ContentOperation || Array.isArray(input)) {
		return createMutationOperationSet(input)
	}

	const operations = Object.entries(input)
	const closingQueriesStart = operations.map(([, operation]) => operation.type).lastIndexOf('mutation') + 1
	const closingQueries = Object.fromEntries(
		operations.slice(closingQueriesStart).flatMap(([alias, operation]) => operation.type === 'query' ? [[alias, operation]] : []),
	)
	if (Object.keys(closingQueries).length === 0) {
		return createMutationOperationSet(input)
	}

	const precedingSet = createMutationOperationSet(Object.fromEntries(operations.slice(0, closingQueriesStart)))
	const closingSet = createQueryOperationSet(closingQueries)

	return new ContentOperationSet(
		[...precedingSet.selection, new GraphQlField(null, 'query', {}, closingSet.selection)],
		({ query, ...data }) => ({ ...precedingSet.parse(data), ...closingSet.parse(query ?? {}) }),
	)
}
