import { Acl, Model } from '@contember/schema'
import { PredicateFactory } from '../../acl'

/** The read predicate of a selected field; undefined when the row-level predicate already covers it. */
export const getFieldReadPredicate = (
	predicateFactory: PredicateFactory,
	entity: Model.Entity,
	fieldName: string,
): Acl.Predicate | undefined => {
	const { isSameAsPrimary, predicate } = predicateFactory.getFieldPredicate(entity, Acl.Operation.read, fieldName)
	return isSameAsPrimary ? undefined : predicate
}
