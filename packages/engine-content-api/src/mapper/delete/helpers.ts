import { Input, Model } from '@contember/schema'
import { acceptEveryFieldVisitor } from '@contember/schema-utils'

export type OneHasOneOwningRelationTuple = [Model.Entity, Model.OneHasOneOwningRelation]

export const findRelationsWithOrphanRemoval = (schema: Model.Schema, entity: Model.Entity): OneHasOneOwningRelationTuple[] => {
	return Object.values(
		acceptEveryFieldVisitor<OneHasOneOwningRelationTuple | null>(schema, entity, {
			visitColumn: () => null,
			visitManyHasManyInverse: () => null,
			visitManyHasManyOwning: () => null,
			visitOneHasOneInverse: () => null,
			visitOneHasMany: () => null,
			visitOneHasOneOwning: ({ relation, targetEntity }) => relation.orphanRemoval ? [targetEntity, relation] : null,
			visitManyHasOne: () => null,
		}),
	).filter((it): it is OneHasOneOwningRelationTuple => it !== null)
}

export type EntityOwningRelationTuple = [Model.Entity, Model.ManyHasOneRelation | Model.OneHasOneOwningRelation]

export const findOwningRelations = (schema: Model.Schema, entity: Model.Entity): EntityOwningRelationTuple[] => {
	return Object.values(schema.entities)
		.map(entity =>
			acceptEveryFieldVisitor<null | EntityOwningRelationTuple>(schema, entity, {
				visitColumn: () => null,
				visitManyHasManyInverse: () => null,
				visitManyHasManyOwning: () => null,
				visitOneHasOneInverse: () => null,
				visitOneHasMany: () => null,
				visitOneHasOneOwning: ({ relation }): EntityOwningRelationTuple => [entity, relation],
				visitManyHasOne: ({ relation }): EntityOwningRelationTuple => [entity, relation],
			})
		)
		.reduce<EntityOwningRelationTuple[]>(
			(acc, value) => [
				...acc,
				...Object.values(value).filter<EntityOwningRelationTuple>(
					(it): it is EntityOwningRelationTuple => it !== null,
				),
			],
			[],
		)
		.filter(([{}, relation]) => relation.target === entity.name)
}

export type EntityReferenceRow = { id: Input.PrimaryValue; ref: Input.PrimaryValue }

const formatIds = (ids: Input.PrimaryValue[]): string => {
	const sample = ids.slice(0, 10)
	const remaining = ids.length - sample.length
	return sample.join(', ') + (remaining > 0 ? ` and ${remaining} more` : '')
}

/** Takes only ids the role may read. When it may read none, the message does not say how many rows there are. */
export const formatConstraintViolationMessage = (
	referencedIds: Input.PrimaryValue[],
	referencingIds: Input.PrimaryValue[],
	entity: Model.Entity,
	relation: Model.ManyHasOneRelation | Model.OneHasOneOwningRelation,
) => {
	return `Cannot delete ${referencedIds.length > 0 ? formatIds(referencedIds) : 'other'}`
		+ ` row(s) of entity ${relation.target}, `
		+ `because it is still referenced from ${referencingIds.length > 0 ? formatIds(referencingIds) : 'other'}`
		+ ` row(s) of entity ${entity.name} in relation ${relation.name}.`
}
