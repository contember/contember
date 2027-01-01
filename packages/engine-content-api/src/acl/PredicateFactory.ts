import { isDeepStrictEqual } from 'node:util'
import { Acl, Input, Model } from '@contember/schema'
import { getEntity, isRelation } from '@contember/schema-utils'
import { VariableInjector } from './VariableInjector'
import { EvaluatedPredicateReplacer } from './EvaluatedPredicateReplacer'
import { hasEmptyPart } from '../mapper/select/optimizer/WhereReplacer'
import { isWhere } from './PredicatesInjector'

const getRowLevelPredicatePseudoField = (entity: Model.Entity) => entity.primary

const isToMany = (relation: Model.AnyRelation) => relation.type === Model.RelationType.OneHasMany || relation.type === Model.RelationType.ManyHasMany

export interface FieldRequiredPredicate {
	predicate: Acl.Predicate
	isSameAsPrimary: boolean
}

export class PredicateFactory {
	constructor(
		private readonly permissions: Acl.Permissions,
		private readonly model: Model.Schema,
		private readonly variableInjector: VariableInjector,
		private readonly allPermissions?: Acl.Permissions,
		private readonly useExistsInHasManyFilter = false,
	) {}

	/**
	 * Selects the appropriate permission set based on query context:
	 * - `isRoot === false` (nested/relation context): uses allPermissions (includes through-only permissions)
	 * - `isRoot === true` or `isRoot === undefined` (root or unknown context): uses root-only permissions
	 *
	 * The `undefined` vs `true` distinction matters: `undefined` is the default for callers
	 * that don't track root context, and must fall through to root permissions for safety.
	 */
	private getPermissionsForContext(isRoot?: boolean): Acl.Permissions {
		if (isRoot === false && this.allPermissions) {
			return this.allPermissions
		}
		return this.permissions
	}

	public getFieldPredicate(
		entity: Model.Entity,
		operation: Acl.Operation.update | Acl.Operation.read | Acl.Operation.create,
		fieldName: string,
		isRoot?: boolean,
	): FieldRequiredPredicate {
		const perms = this.getPermissionsForContext(isRoot)
		const permissions = perms[entity.name]?.operations?.[operation]
		const predicate = permissions?.[fieldName] ?? false
		const rowLevelField = getRowLevelPredicatePseudoField(entity)

		const primaryPredicate = permissions?.[rowLevelField] ?? false
		const isSameAsPrimary = predicate === primaryPredicate

		return {
			isSameAsPrimary,
			predicate,
		}
	}

	public shouldApplyCellLevelPredicate(
		entity: Model.Entity,
		operation: Acl.Operation.read,
		fieldName: string,
		isRoot?: boolean,
	): boolean {
		const perms = this.getPermissionsForContext(isRoot)
		const rowLevelField = getRowLevelPredicatePseudoField(entity)
		const permissions = perms[entity.name]?.operations?.[operation]
		return permissions?.[fieldName] !== permissions?.[rowLevelField]
	}

	/** Whether the role has any read rule on the entity, also one that applies only behind relations or never holds. */
	public hasReadRule(entity: Model.Entity): boolean {
		return Object.values(this.getPermissionsForContext(false)[entity.name]?.operations.read ?? {}).some(it => it !== false)
	}

	/** Whether the role may read the field of every row in a query of its own. */
	public isReadableOnEveryRow(entity: Model.Entity, fieldName: string): boolean {
		return Object.keys(this.create(entity, Acl.Operation.read, [entity.primary, fieldName], undefined, true)).length === 0
	}

	/** Whether the role may run the operation in a mutation of its own, not only over a relation. */
	public isAllowedAtRoot(entity: Model.Entity, operation: Acl.Operation): boolean {
		return !this.permissions[entity.name]?.operations.noRoot?.includes(operation)
	}

	/** Whether the fields have the same permission in a mutation of its own as over a relation. */
	public isSameAtRoot(entity: Model.Entity, operation: Acl.Operation.update | Acl.Operation.create, fields: string[]): boolean {
		return isDeepStrictEqual(
			this.create(entity, operation, fields, undefined, true),
			this.create(entity, operation, fields, undefined, false),
		)
	}

	/** Delete predicates are not context-aware — through-permission support is scoped to read operations only. */
	public createDeletePredicate(entity: Model.Entity) {
		const neverCondition: Input.Where = { [entity.primary]: { never: true } }
		const entityPermissions = this.permissions[entity.name]
		if (!entityPermissions) {
			return neverCondition
		}
		const deletePredicate = entityPermissions.operations.delete
		if (deletePredicate === undefined || deletePredicate === false) {
			return neverCondition
		}
		if (deletePredicate === true) {
			return {}
		}
		return this.buildPredicates(entity, [deletePredicate])
	}

	/** `isSourceRoot` tells the context of the row the relation leads from, when it differs from the one of its target. */
	public create(
		entity: Model.Entity,
		operation: Acl.Operation.update | Acl.Operation.read | Acl.Operation.create,
		fieldNames: string[] = [getRowLevelPredicatePseudoField(entity)],
		relationContext?: Model.AnyRelationContext,
		isRoot?: boolean,
		isSourceRoot: boolean | undefined = isRoot,
	): Input.OptionalWhere {
		const perms = this.getPermissionsForContext(isRoot)
		const entityPermissions: Acl.EntityPermissions = perms[entity.name]
		const neverCondition: Input.Where = { [entity.primary]: { never: true } }

		if (!entityPermissions) {
			return neverCondition
		}

		if (fieldNames === undefined) {
			fieldNames = [getRowLevelPredicatePseudoField(entity)]
		}
		const fieldPermissions = entityPermissions.operations[operation]
		if (fieldPermissions === undefined) {
			return neverCondition
		}
		const operationPredicates = this.getRequiredPredicates(fieldNames, fieldPermissions)
		if (operationPredicates === false) {
			return neverCondition
		}

		return this.buildPredicates(entity, operationPredicates, relationContext, isRoot, isSourceRoot)
	}

	public buildPredicates(
		entity: Model.Entity,
		predicates: Acl.PredicateReference[],
		relationContext?: Model.AnyRelationContext,
		isRoot?: boolean,
		isSourceRoot: boolean | undefined = isRoot,
	): Input.OptionalWhere {
		const perms = this.getPermissionsForContext(isRoot)
		const entityPermissions: Acl.EntityPermissions = perms[entity.name] ?? {}

		const predicatesWhere: Input.Where[] = predicates.reduce(
			(result: Input.Where[], name: Acl.PredicateReference): Input.Where[] => {
				if (!entityPermissions.predicates[name]) {
					throw new Error(`${entity.name}: Undefined predicate ${name}`)
				}
				const predicateWhere: Input.Where = this.variableInjector.inject(entity, entityPermissions.predicates[name])
				return [...result, predicateWhere]
			},
			[],
		)
		if (predicatesWhere.length === 0) {
			return {}
		}
		const where: Input.Where = predicatesWhere.length === 1 ? predicatesWhere[0] : { and: predicatesWhere }
		return this.optimizePredicates(where, relationContext, isSourceRoot)
	}

	private getRequiredPredicates(
		fieldNames: string[],
		fieldPermissions: Acl.FieldPermissions,
	): Acl.PredicateReference[] | false {
		const predicates: Acl.PredicateReference[] = []
		for (let name of fieldNames) {
			const fieldPredicate = fieldPermissions[name]
			if (fieldPredicate === undefined || fieldPredicate === false) {
				return false
			}
			if (fieldPredicate === true) {
				continue
			}
			if (!predicates.includes(fieldPredicate)) {
				predicates.push(fieldPredicate)
			}
		}
		return predicates
	}

	public optimizePredicates(where: Input.OptionalWhere, relationContext?: Model.AnyRelationContext, isSourceRoot?: boolean) {
		if (!relationContext || !relationContext.targetRelation) {
			return where
		}
		const sourcePredicate = this.create(relationContext.entity, Acl.Operation.read, [relationContext.relation.name], undefined, isSourceRoot)
		// An empty part compiles to no SQL, so as an operand of an `or` it is left out, not true.
		if (hasEmptyPart(sourcePredicate)) {
			return where
		}
		// A joined to-many filter tests several nested to-many conditions, or a negated one, on one joined row, so it may
		// reject what holds for the source row.
		if (
			!this.useExistsInHasManyFilter && isToMany(relationContext.targetRelation)
			&& this.countToManyConditions(relationContext.entity, sourcePredicate) > 1
		) {
			return where
		}

		const replacer = new EvaluatedPredicateReplacer(
			sourcePredicate,
			relationContext.entity,
			relationContext.targetRelation,
			relationContext.targetEntity,
		)
		return replacer.replace(where)
	}

	/** A negated condition counts twice. */
	private countToManyConditions(entity: Model.Entity, where: Input.OptionalWhere): number {
		return Object.entries(where).reduce((count, [key, value]) => {
			if (Array.isArray(value)) {
				return value.reduce((sum, it) => sum + this.countToManyConditions(entity, it), count)
			}
			if (!isWhere(value)) {
				return count
			}
			if (key === 'not') {
				return count + 2 * this.countToManyConditions(entity, value)
			}
			const field = entity.fields[key]
			return isRelation(field)
				? count + (isToMany(field) ? 1 : 0) + this.countToManyConditions(getEntity(this.model, field.target), value)
				: count
		}, 0)
	}
}
