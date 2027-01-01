import { isDeepStrictEqual } from 'node:util'
import { Acl, Input, Model } from '@contember/schema'
import { getEntity, isRelation } from '@contember/schema-utils'
import { VariableInjector } from './VariableInjector.js'
import { EvaluatedPredicateReplacer } from './EvaluatedPredicateReplacer.js'
import { hasEmptyPart } from '../mapper/select/optimizer/WhereReplacer.js'
import { AclScope, aclScopeFromPath } from './AclScope.js'
import { isWhere } from './PredicatesInjector.js'

const getRowLevelPredicatePseudoField = (entity: Model.Entity) => entity.primary

const isToMany = (relation: Model.AnyRelation) => relation.type === Model.RelationType.OneHasMany || relation.type === Model.RelationType.ManyHasMany

export interface FieldRequiredPredicate {
	predicate: Acl.Predicate
	isSameAsPrimary: boolean
}

export class PredicateFactory {
	// Request-scoped memoization: a PredicateFactory lives for one ExecutionContainer (one request), where
	// permissions/nestedPermissions/variables are fixed, so a `create`/`buildPredicates` result depends only on
	// its arguments. During one query these are called repeatedly with identical arguments (every projected
	// field, every order-by key, the injector). The results are treated as immutable by consumers — the same
	// contract VariableInjector already relies on — so returning a shared instance is safe. The key encodes
	// EVERY input (entity, operation/predicate set, field list, the relation context, and which permission set
	// the context resolves to) via JSON so no two distinct inputs can collide onto one entry.
	private readonly createCache = new Map<string, Input.OptionalWhere>()
	private readonly buildCache = new Map<string, Input.OptionalWhere>()
	constructor(
		private readonly permissions: Acl.Permissions,
		private readonly model: Model.Schema,
		private readonly variableInjector: VariableInjector,
		private readonly nestedPermissions?: Acl.Permissions,
		private readonly useExistsInHasManyFilter = false,
	) {}

	/** Which permission set `permissionsFor` resolves to — part of every cache key. */
	private permissionSetKey(scope: AclScope): 'nested' | 'root' {
		return scope === 'nested' && this.nestedPermissions ? 'nested' : 'root'
	}

	/** Complete, collision-free key for a relation context (entity + relation fully determine type/targets). */
	private relationContextKey(relationContext?: Model.AnyRelationContext): string {
		return relationContext ? `${relationContext.entity.name}.${relationContext.relation.name}` : ''
	}

	/**
	 * `nested` uses the permission set that includes `through` grants; `root` uses the root grants
	 * only. The scope is a required argument on every entry point - see {@link AclScope}.
	 *
	 * `nestedPermissions` is optional so that callers with a single flat permission set (tests, the
	 * system API's internal executor) keep working; they simply get the same set for both scopes.
	 */
	private permissionsFor(scope: AclScope): Acl.Permissions {
		if (scope === 'nested' && this.nestedPermissions) {
			return this.nestedPermissions
		}
		return this.permissions
	}

	public getFieldPredicate(
		entity: Model.Entity,
		operation: Acl.Operation.update | Acl.Operation.read | Acl.Operation.create,
		fieldName: string,
		scope: AclScope,
	): FieldRequiredPredicate {
		const perms = this.permissionsFor(scope)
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

	/**
	 * The field's read predicate for a given query path. An entity is treated as a query root (root-only
	 * permissions) only when `relationPath` is empty; anything reached through a relation consults the
	 * through-inclusive nested set. This is the single place that maps a `relationPath` to the read context,
	 * shared by projection (cell masking) and ordering (order-key guarding) so they always agree.
	 */
	public getFieldReadPredicate(
		entity: Model.Entity,
		fieldName: string,
		relationPath: readonly Model.AnyRelationContext[],
	): FieldRequiredPredicate {
		return this.getFieldPredicate(entity, Acl.Operation.read, fieldName, aclScopeFromPath(relationPath))
	}

	public createReadPredicate(
		entity: Model.Entity,
		fieldNames: readonly string[] | undefined,
		relationPath: readonly Model.AnyRelationContext[],
	): Input.OptionalWhere {
		return this.create(
			entity,
			Acl.Operation.read,
			aclScopeFromPath(relationPath),
			fieldNames,
			relationPath[relationPath.length - 1],
		)
	}

	public buildReadPredicates(
		entity: Model.Entity,
		predicates: readonly Acl.PredicateReference[],
		relationPath: readonly Model.AnyRelationContext[],
	): Input.OptionalWhere {
		return this.buildPredicates(
			entity,
			predicates,
			aclScopeFromPath(relationPath),
			relationPath[relationPath.length - 1],
		)
	}

	public shouldApplyCellLevelPredicate(
		entity: Model.Entity,
		operation: Acl.Operation.read,
		fieldName: string,
		scope: AclScope,
	): boolean {
		const perms = this.permissionsFor(scope)
		const rowLevelField = getRowLevelPredicatePseudoField(entity)
		const permissions = perms[entity.name]?.operations?.[operation]
		return permissions?.[fieldName] !== permissions?.[rowLevelField]
	}

	/** Whether the role has any read rule on the entity, also one that applies only behind relations or never holds. */
	public hasReadRule(entity: Model.Entity): boolean {
		return Object.values(this.permissionsFor('nested')[entity.name]?.operations.read ?? {}).some(it => it !== false)
	}

	/** Whether the role may read the field of every row in a query of its own. */
	public isReadableOnEveryRow(entity: Model.Entity, fieldName: string): boolean {
		return Object.keys(this.create(entity, Acl.Operation.read, 'root', [entity.primary, fieldName])).length === 0
	}

	/** Whether the fields have the same permission in a mutation of its own as over a relation. */
	public isSameInBothScopes(entity: Model.Entity, operation: Acl.Operation.update | Acl.Operation.create, fields: string[]): boolean {
		const isSame = (fields: string[]) =>
			isDeepStrictEqual(this.create(entity, operation, 'root', fields), this.create(entity, operation, 'nested', fields))
		// Each on its own: a relation the role may never exchange would make the predicate of all fields the same "never".
		const restricted = operation === Acl.Operation.update
			? fields.filter(it => this.isLinkRestricted(entity, it, 'root') || this.isLinkRestricted(entity, it, 'nested'))
			: []
		return isSame(fields.filter(it => !restricted.includes(it))) && restricted.every(it =>
			isSame([it])
			&& isDeepStrictEqual(this.createUpdateExceptLink(entity, 'root', it), this.createUpdateExceptLink(entity, 'nested', it))
		)
	}

	/** Whether the role may update the relation of some row only as long as it keeps its row. */
	public isLinkRestricted(entity: Model.Entity, relation: string, scope: AclScope): boolean {
		const operations = this.permissionsFor(scope)[entity.name]?.operations
		return operations?.update?.[relation] !== true && !!operations?.updateExceptLink?.[relation]
	}

	/** Whether the role may exchange the related row of no row at all. */
	public isLinkDenied(entity: Model.Entity, relation: string, scope: AclScope): boolean {
		return !this.permissionsFor(scope)[entity.name]?.operations?.update?.[relation]
	}

	/**
	 * The rule for a write over a relation which keeps its row: the `update` of the relation, or its `updateExceptLink`.
	 * With `onlyReadable` the latter holds only where the role may read the relation.
	 */
	public createUpdateExceptLink(
		entity: Model.Entity,
		scope: AclScope,
		relation: string,
		{ onlyReadable = false }: { onlyReadable?: boolean } = {},
	): Input.OptionalWhere {
		const update = this.create(entity, Acl.Operation.update, scope, [relation])
		if (!this.isLinkRestricted(entity, relation, scope)) {
			return update
		}
		const grant = this.permissionsFor(scope)[entity.name].operations.updateExceptLink?.[relation]
		const conditions = [
			typeof grant === 'string' ? this.buildPredicates(entity, [grant], scope) : {},
			onlyReadable ? this.create(entity, Acl.Operation.read, scope, [entity.primary, relation]) : {},
		].filter(it => Object.keys(it).length > 0)
		if (conditions.length === 0) {
			return {}
		}
		return this.isLinkDenied(entity, relation, scope) ? { and: conditions } : { or: [update, { and: conditions }] }
	}

	public isDeleteSameInBothScopes(entity: Model.Entity): boolean {
		return isDeepStrictEqual(this.createDeletePredicate(entity, 'root'), this.createDeletePredicate(entity, 'nested'))
	}

	public createDeletePredicate(entity: Model.Entity, scope: AclScope) {
		const neverCondition: Input.Where = { [entity.primary]: { never: true } }
		const entityPermissions = this.permissionsFor(scope)[entity.name]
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
		return this.buildPredicates(entity, [deletePredicate], scope)
	}

	public create(
		entity: Model.Entity,
		operation: Acl.Operation.update | Acl.Operation.read | Acl.Operation.create,
		scope: AclScope,
		fieldNames: readonly string[] = [getRowLevelPredicatePseudoField(entity)],
		relationContext?: Model.AnyRelationContext,
	): Input.OptionalWhere {
		const cacheKey = JSON.stringify([
			entity.name,
			operation,
			fieldNames,
			this.relationContextKey(relationContext),
			this.permissionSetKey(scope),
		])
		const cached = this.createCache.get(cacheKey)
		if (cached !== undefined) {
			return cached
		}
		const result = this.createInternal(entity, operation, scope, fieldNames, relationContext)
		this.createCache.set(cacheKey, result)
		return result
	}

	private createInternal(
		entity: Model.Entity,
		operation: Acl.Operation.update | Acl.Operation.read | Acl.Operation.create,
		scope: AclScope,
		fieldNames: readonly string[] = [getRowLevelPredicatePseudoField(entity)],
		relationContext?: Model.AnyRelationContext,
	): Input.OptionalWhere {
		const perms = this.permissionsFor(scope)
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

		return this.buildPredicates(entity, operationPredicates, scope, relationContext)
	}

	public buildPredicates(
		entity: Model.Entity,
		predicates: readonly Acl.PredicateReference[],
		scope: AclScope,
		relationContext?: Model.AnyRelationContext,
	): Input.OptionalWhere {
		const cacheKey = JSON.stringify([
			entity.name,
			predicates,
			this.relationContextKey(relationContext),
			this.permissionSetKey(scope),
		])
		const cached = this.buildCache.get(cacheKey)
		if (cached !== undefined) {
			return cached
		}
		const result = this.buildPredicatesInternal(entity, predicates, scope, relationContext)
		this.buildCache.set(cacheKey, result)
		return result
	}

	private buildPredicatesInternal(
		entity: Model.Entity,
		predicates: readonly Acl.PredicateReference[],
		scope: AclScope,
		relationContext?: Model.AnyRelationContext,
	): Input.OptionalWhere {
		const perms = this.permissionsFor(scope)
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
		return this.optimizePredicates(where, scope, relationContext)
	}

	private getRequiredPredicates(
		fieldNames: readonly string[],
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

	public optimizePredicates(where: Input.OptionalWhere, scope: AclScope, relationContext?: Model.AnyRelationContext) {
		if (!relationContext || !relationContext.targetRelation) {
			return where
		}
		const sourcePredicate = this.create(relationContext.entity, Acl.Operation.read, scope, [relationContext.relation.name])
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
