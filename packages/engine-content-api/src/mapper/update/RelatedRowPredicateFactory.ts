import { Acl, Input, Model } from '@contember/schema'
import { acceptFieldVisitor } from '@contember/schema-utils'
import { AclScope, PredicateFactory } from '../../acl/index.js'
import { MapperInput } from '../types.js'
import { createKeptRelationPredicate } from './createKeptRelationPredicate.js'

type FieldInput = MapperInput.UpdateDataInput[string]
type RowWrite = { operation: Acl.Operation.create | Acl.Operation.update; fields: string[] } | { operation: Acl.Operation.delete }

const isObject = (value: unknown): value is object => typeof value === 'object' && value !== null
const keysOf = (value: unknown): string[] => isObject(value) ? Object.keys(value) : []

const getUpdateData = (update: unknown): string[] => isObject(update) && 'data' in update ? keysOf(update.data) : []

const getRelationOperations = (input: FieldInput | object[]): object[] => (Array.isArray(input) ? input : [input]).filter(isObject)

/** What an operation on a has-many or an inverse has-one writes to the related row, which holds the key in the `link` field. */
const getLinkedRowWrites = (input: object, link: string, getUpdatedFields: (update: unknown) => string[]): RowWrite[] => {
	const setLink: RowWrite = { operation: Acl.Operation.update, fields: [link] }
	const create = (data: unknown): RowWrite => ({ operation: Acl.Operation.create, fields: [...keysOf(data), link] })
	const writes: RowWrite[] = []
	if (('connect' in input && input.connect) || ('disconnect' in input && input.disconnect)) {
		writes.push(setLink)
	}
	if ('create' in input && input.create) {
		writes.push(create(input.create))
	}
	if ('connectOrCreate' in input && isObject(input.connectOrCreate) && 'create' in input.connectOrCreate) {
		writes.push(setLink, create(input.connectOrCreate.create))
	}
	if ('update' in input && input.update) {
		writes.push({ operation: Acl.Operation.update, fields: getUpdatedFields(input.update) })
	}
	if ('upsert' in input && isObject(input.upsert) && 'update' in input.upsert && 'create' in input.upsert) {
		writes.push({ operation: Acl.Operation.update, fields: keysOf(input.upsert.update) }, create(input.upsert.create))
	}
	if ('delete' in input && input.delete) {
		writes.push({ operation: Acl.Operation.delete })
	}
	if ('set' in input && Array.isArray(input.set)) {
		const removesRow = 'orphanStrategy' in input && input.orphanStrategy === Input.OrphanRemovalStrategy.delete
		writes.push(removesRow ? { operation: Acl.Operation.delete } : setLink)
		writes.push(...getRelationOperations(input.set).flatMap(it => getLinkedRowWrites(it, link, getUpdatedFields)))
	}
	return writes
}

/** What an operation on a relation whose key is in the updated row writes to the related row; undefined when it sets the key. */
const getOwnedRowWrites = (input: object): RowWrite[] | undefined => {
	if ('update' in input && input.update) {
		return [{ operation: Acl.Operation.update, fields: keysOf(input.update) }]
	}
	// An upsert that creates the related row sets the key, so the row is updated directly and this is not asked.
	if ('upsert' in input && isObject(input.upsert) && 'update' in input.upsert) {
		return [{ operation: Acl.Operation.update, fields: keysOf(input.upsert.update) }]
	}
	// Clearing the key is a part of the delete, which checks the permission of the key itself.
	if ('delete' in input && input.delete) {
		return [{ operation: Acl.Operation.delete }]
	}
	return undefined
}

/** A delete is the only operation on a many-has-many that never writes the junction. */
const getJunctionRowWrites = (input: object): RowWrite[] | undefined =>
	'delete' in input && input.delete ? [{ operation: Acl.Operation.delete }] : undefined

const isRestricting = (predicate: Input.OptionalWhere): boolean => Object.keys(predicate).length > 0

/**
 * A write over a relation that changes only the related row is the same write as one sent for that row directly, so the
 * related row's own permissions decide it. The row it goes through does not change; the role has to see it.
 */
export class RelatedRowPredicateFactory {
	constructor(
		private readonly schema: Model.Schema,
		private readonly predicateFactory: PredicateFactory,
	) {}

	/** What the updated row has to satisfy when none of its columns changes; undefined when every field needs the update permission. */
	public create(entity: Model.Entity, data: MapperInput.UpdateDataInput, scope: AclScope): Input.OptionalWhere | undefined {
		const updatedFields: string[] = []
		// Nothing of this row changes, so neither does the row any of its relations points to.
		const createRowPredicate = (field: string) => createKeptRelationPredicate(this.predicateFactory, entity, scope, field, data[field])
		const conditions: Input.OptionalWhere[] = []

		for (const [field, value] of Object.entries(data)) {
			const operations = getRelationOperations(value)
			const isRelatedOnly = acceptFieldVisitor<boolean>(this.schema, entity, field, {
				visitColumn: () => false,
				visitManyHasOne: ({ targetEntity }) => this.areDirectWrites(targetEntity, operations.map(getOwnedRowWrites)),
				visitOneHasOneOwning: ({ targetEntity }) => this.areDirectWrites(targetEntity, operations.map(getOwnedRowWrites)),
				visitOneHasMany: ({ targetEntity, targetRelation }) =>
					this.areDirectWrites(targetEntity, operations.map(it => getLinkedRowWrites(it, targetRelation.name, getUpdateData))),
				visitOneHasOneInverse: ({ targetEntity, targetRelation }) =>
					this.areDirectWrites(targetEntity, operations.map(it => getLinkedRowWrites(it, targetRelation.name, keysOf))),
				visitManyHasManyOwning: ({ targetEntity }) => this.areDirectWrites(targetEntity, operations.map(getJunctionRowWrites)),
				visitManyHasManyInverse: ({ targetEntity }) => this.areDirectWrites(targetEntity, operations.map(getJunctionRowWrites)),
			})
			if (!isRelatedOnly) {
				updatedFields.push(field)
				continue
			}
			// Each relation is allowed on its own, by the permission of the row or by the related row: together they are no more than apart.
			const rowPredicate = createRowPredicate(field)
			const target = operations.length > 0 ? this.createOwnedTargetPredicate(entity, field) : undefined
			const relatedPredicate = target === undefined
				? this.predicateFactory.create(entity, Acl.Operation.read, scope, [entity.primary])
				: { and: [this.predicateFactory.create(entity, Acl.Operation.read, scope, [entity.primary, field]), target].filter(isRestricting) }
			if (isRestricting(rowPredicate) && isRestricting(relatedPredicate)) {
				conditions.push({ or: [rowPredicate, relatedPredicate] })
			}
		}
		if (updatedFields.length === Object.keys(data).length) {
			return undefined
		}
		if (updatedFields.length > 0) {
			const isRestricted = (field: string) => this.predicateFactory.isLinkRestricted(entity, field, scope)
			conditions.push(
				this.predicateFactory.create(entity, Acl.Operation.update, scope, updatedFields.filter(it => !isRestricted(it))),
				...updatedFields.filter(isRestricted).map(createRowPredicate),
			)
		}
		return { and: conditions.filter(isRestricting) }
	}

	/** The key names the related row instead of the caller, so the caller has to see that row. A hidden one is refused like a missing one. */
	private createOwnedTargetPredicate(entity: Model.Entity, field: string): Input.OptionalWhere | undefined {
		const create = ({ relation, targetEntity }: Model.ManyHasOneContext | Model.OneHasOneOwningContext): Input.OptionalWhere => ({
			[relation.name]: {
				and: [
					{ [targetEntity.primary]: { isNull: false } },
					this.predicateFactory.create(targetEntity, Acl.Operation.read, 'nested'),
				],
			},
		})
		return acceptFieldVisitor<Input.OptionalWhere | undefined>(this.schema, entity, field, {
			visitColumn: () => undefined,
			visitManyHasOne: create,
			visitOneHasOneOwning: create,
			visitOneHasMany: () => undefined,
			visitOneHasOneInverse: () => undefined,
			visitManyHasManyOwning: () => undefined,
			visitManyHasManyInverse: () => undefined,
		})
	}

	private areDirectWrites(entity: Model.Entity, writes: (RowWrite[] | undefined)[]): boolean {
		return writes.every(it => it?.every(write => this.isDirectWrite(entity, write)))
	}

	private isDirectWrite(entity: Model.Entity, write: RowWrite): boolean {
		if (write.operation === Acl.Operation.delete) {
			return this.predicateFactory.isDeleteSameInBothScopes(entity)
		}
		// A many-has-many link of a created row is written after it, and asks the update permission of the created row.
		const linkFields = write.operation === Acl.Operation.create
			? write.fields.filter(it => entity.fields[it]?.type === Model.RelationType.ManyHasMany)
			: []
		return this.predicateFactory.isSameInBothScopes(entity, write.operation, write.fields)
			&& (linkFields.length === 0 || this.predicateFactory.isSameInBothScopes(entity, Acl.Operation.update, linkFields))
	}
}
