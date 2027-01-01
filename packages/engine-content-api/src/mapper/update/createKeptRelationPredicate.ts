import { Input, Model } from '@contember/schema'
import { AclScope, PredicateFactory } from '../../acl/index.js'
import { MapperInput } from '../types.js'

/**
 * What a row has to satisfy when the input of its relation keeps the related row. Whether a `connect` or `create` does, and
 * so whether it is allowed, tells where the relation points: that is only for a role that may read it.
 */
export const createKeptRelationPredicate = (
	predicateFactory: PredicateFactory,
	entity: Model.Entity,
	scope: AclScope,
	relation: string,
	input: MapperInput.UpdateDataInput[string],
): Input.OptionalWhere => {
	const tellsRelatedRow = typeof input !== 'object' || input === null || !('update' in input || 'upsert' in input || 'delete' in input)
	return predicateFactory.createUpdateExceptLink(entity, scope, relation, { onlyReadable: tellsRelatedRow })
}
