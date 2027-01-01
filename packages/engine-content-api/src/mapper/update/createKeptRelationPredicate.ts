import { Input, Model } from '@contember/schema'
import { AclScope, PredicateFactory } from '../../acl/index.js'
import { MapperInput } from '../types.js'

/** The operation an input of a has-one relation runs. A nullable GraphQL variable leaves the key of another one with a null. */
export const getHasOneOperation = (input: MapperInput.UpdateDataInput[string]): string | undefined =>
	typeof input === 'object' && input !== null
		? Object.entries(input).find(([, value]) => value !== null && value !== undefined)?.[0]
		: undefined

const operationsOfAnyRow = ['update', 'upsert', 'delete']

/**
 * What a row has to satisfy when the input of its relation keeps the related row. Whether a `connect` or `create` does, and
 * so whether it is allowed, tells where the relation points: that is only for a role that may read the relation.
 */
export const createKeptRelationPredicate = (
	predicateFactory: PredicateFactory,
	entity: Model.Entity,
	scope: AclScope,
	relation: string,
	input: MapperInput.UpdateDataInput[string],
): Input.OptionalWhere => {
	const operation = getHasOneOperation(input)
	const tellsRelatedRow = operation === undefined || !operationsOfAnyRow.includes(operation)
	return predicateFactory.createUpdateExceptLink(entity, scope, relation, { onlyReadable: tellsRelatedRow })
}
