import { Acl, Input, Model, Writable } from '@contember/schema'
import { acceptFieldVisitor, isColumn } from '@contember/schema-utils'
import { isDeepStrictEqual } from 'node:util'
import { PredicateFactory } from './PredicateFactory'

/**
 * Internal where key carrying the row-level read predicate of a relation target. The injector attaches it
 * to every user-authored relation hop; the WhereBuilder compiles it into the hop's table source (a guarded
 * join / subquery), so no condition holds on an unreadable related row, also not `isNull`. `$` cannot appear in a GraphQL name, so the key can never arrive from user input.
 */
export const READ_GUARD_KEY = '$readGuard'

/**
 * Internal where key on a relation hop carrying the read predicate of the relation FIELD when it is stricter than
 * the source row's (a cell-level relation). It is a where over the SOURCE entity. Where it does not hold, the
 * WhereBuilder lets no related row match, and no column condition or its negation holds, also not `isNull`.
 */
export const FIELD_GUARD_KEY = '$fieldGuard'

/**
 * Internal where key next to a read guard, carrying in a list a where over the SOURCE entity. Where that holds, the guard holds
 * on every related row, so none is hidden and a test of a missing row may hold as well.
 */
export const NOTHING_HIDDEN_KEY = '$nothingHidden'

/**
 * Internal where key carrying, for each cell-level column of a where level, its condition (`where`, a single-field
 * where) together with the column's read predicate (`guard`). The WhereBuilder compiles each so that neither the
 * condition nor its negation holds on a masked cell, also not `isNull`. The cells sit next to the other keys of the level, so the level keeps the shape the user wrote.
 */
export const MASKED_CELL_KEY = '$maskedCell'

export const isWhere = (value: Input.OptionalWhere[string]): value is Input.OptionalWhere =>
	value !== null && value !== undefined && typeof value === 'object' && !Array.isArray(value)

export type MaskedCell = { guard: Input.OptionalWhere; where: Input.OptionalWhere }

export const parseMaskedCells = (value: Input.OptionalWhere[string]): MaskedCell[] => {
	if (!Array.isArray(value)) {
		throw new Error(`${MASKED_CELL_KEY} expects a list of masked cells`)
	}
	return value.map(cell => {
		if (!isWhere(cell) || !isWhere(cell.guard) || !isWhere(cell.where)) {
			throw new Error(`${MASKED_CELL_KEY} expects a guard and a where`)
		}
		return { guard: cell.guard, where: cell.where }
	})
}

/** Separates the field guard of a relation hop; undefined when the relation field is not cell-level. */
export const splitFieldGuard = (where: Input.OptionalWhere): { fieldGuard: Input.OptionalWhere | undefined; where: Input.OptionalWhere } => {
	const { [FIELD_GUARD_KEY]: fieldGuard, ...rest } = where
	return { fieldGuard: isWhere(fieldGuard) ? fieldGuard : undefined, where: rest }
}

export type HopGuards = {
	guard: Input.OptionalWhere
	fieldGuard: Input.OptionalWhere
	nothingHidden: Input.OptionalWhere | undefined
	where: Input.OptionalWhere
}

/** Separates the hop's read guards from the user-authored remainder; a guard is empty when absent. */
export const splitReadGuard = (where: Input.OptionalWhere): HopGuards => {
	const { [READ_GUARD_KEY]: guard, [FIELD_GUARD_KEY]: fieldGuard, [NOTHING_HIDDEN_KEY]: nothingHidden, ...rest } = where
	return {
		guard: isWhere(guard) ? guard : {},
		fieldGuard: isWhere(fieldGuard) ? fieldGuard : {},
		nothingHidden: Array.isArray(nothingHidden) ? nothingHidden.find(isWhere) : undefined,
		where: rest,
	}
}

/** Whether nothing of a rule is left to ask. The way back over `backRelation` leads to a row that is there. */
const holdsAlways = (rule: Input.OptionalWhere, entity: Model.Entity, backRelation?: { name: string | undefined; entity: Model.Entity }): boolean =>
	Object.keys(rule).length > 0 && Object.entries(rule).every(([key, value]) => {
		if ((key === 'and' || key === 'or') && Array.isArray(value)) {
			const parts = value.map(it => isWhere(it) && holdsAlways(it, entity, backRelation))
			return key === 'and' ? parts.every(it => it) : parts.some(it => it)
		}
		if (backRelation !== undefined && key === backRelation.name && isWhere(value)) {
			return holdsAlways(value, backRelation.entity)
		}
		return key === entity.primary && isDeepStrictEqual(value, { always: true })
	})

export class PredicatesInjector {
	/**
	 * Back-reference simplification is only sound for to-one back-hops. A to-one round-trip
	 * re-reaches the exact ancestor row (already verified readable), so its predicate can be dropped.
	 * A to-many back-hop reaches the ancestor's SIBLINGS, which are NOT guaranteed readable — dropping
	 * their row predicate would leak a value/presence oracle over unreadable rows. Fail-closed: only the
	 * types listed here simplify; anything else keeps the full predicate.
	 */
	private static readonly toOneBackReferenceTypes = new Set<Model.AnyRelationContext['type']>([
		'manyHasOne',
		'oneHasOneOwning',
		'oneHasOneInverse',
	])

	constructor(private readonly schema: Model.Schema, private readonly predicateFactory: PredicateFactory) {}

	/** The entry entity is a query root unless a relation leads to it. Relations traversed by `where` are always nested. */
	public inject(
		entity: Model.Entity,
		where: Input.OptionalWhere,
		relationContext?: Model.AnyRelationContext,
		ancestorPath: readonly Model.AnyRelationContext[] = relationContext === undefined ? [] : [relationContext],
	): Input.OptionalWhere {
		const isRoot = relationContext === undefined && ancestorPath.length === 0
		const restrictedWhere = this.injectToWhere(where, entity, isRoot, relationContext, ancestorPath)
		return this.createWhere(entity, restrictedWhere, relationContext, isRoot)
	}

	/**
	 * Row-level read predicate guarding a relation hop's target. Empty when the target is freely readable, or when the hop is a to-one
	 * back-reference to an ancestor row that is already verified readable. Shared by the filter injection
	 * and the order-by join so both guard the same hop identically (they share the join alias).
	 */
	public createReadGuard(relationContext: Model.AnyRelationContext, ancestorPath: readonly Model.AnyRelationContext[]): Input.OptionalWhere {
		if (this.canSimplifyBackReference(ancestorPath, relationContext)) {
			return {}
		}
		// The first hop leads from a query root, which is verified under the root permissions.
		const isSourceRoot = ancestorPath.length === 0
		return this.createTargetRule(undefined, relationContext, isSourceRoot)
	}

	/**
	 * The rule of a related row or of its fields, without what the source row proves. The own rule of a query root counts only where
	 * it proves the whole of it: of a rule that also asks for something else, the rest alone may hold on a missing row.
	 */
	private createTargetRule(fields: string[] | undefined, relationContext: Model.AnyRelationContext, isSourceRoot: boolean): Input.OptionalWhere {
		const { targetEntity, targetRelation, entity } = relationContext
		const rootRule = this.predicateFactory.create(targetEntity, Acl.Operation.read, fields, relationContext, false, isSourceRoot)
		return !isSourceRoot || holdsAlways(rootRule, targetEntity, { name: targetRelation?.name, entity })
			? rootRule
			: this.predicateFactory.create(targetEntity, Acl.Operation.read, fields, relationContext, false)
	}

	/**
	 * The rule of the source rows of a query root, where the `guard` of a hop behind a relation still asks for what that rule proves.
	 * It proves only a target whose rule over this relation is the very same rule: nothing is derived from a part of a rule.
	 */
	private getNothingHiddenRule(context: Model.AnyRelationContext, guard: Input.OptionalWhere): Input.OptionalWhere | undefined {
		const { entity, relation, targetEntity, targetRelation } = context
		if (Object.keys(guard).length === 0 || !targetRelation || targetEntity.view) {
			return undefined
		}
		const sourceRule = this.predicateFactory.create(entity, Acl.Operation.read, [entity.primary, relation.name], undefined, true)
		const targetRule = this.predicateFactory.create(targetEntity, Acl.Operation.read, undefined, undefined, false)
		const rootGuard = this.predicateFactory.create(targetEntity, Acl.Operation.read, undefined, context, false, true)
		// The guard keeps the whole rule where its SQL might reject what holds for the source row, so there is no proof then.
		const isProven = isDeepStrictEqual(targetRule, { [targetRelation.name]: sourceRule }) && !isDeepStrictEqual(rootGuard, targetRule)
		return isProven && !isDeepStrictEqual(guard, rootGuard) ? sourceRule : undefined
	}

	/**
	 * A hop is a back-reference when it is the inverse of the hop that reached its source entity. Only the
	 * immediate parent counts: an earlier ancestor of the same entity is generally a different row.
	 */
	private canSimplifyBackReference(
		ancestorPath: readonly Model.AnyRelationContext[],
		relationContext: Model.AnyRelationContext,
	): boolean {
		const parent = ancestorPath[ancestorPath.length - 1]
		const isBackReference = parent !== undefined
			&& parent.targetRelation?.name === relationContext.relation.name
			&& parent.targetEntity.name === relationContext.entity.name
		return isBackReference && PredicatesInjector.toOneBackReferenceTypes.has(relationContext.type)
	}

	/**
	 * ANDs the row-level read predicate of the injection root onto `where` — the only place the row predicate
	 * lands in the WHERE; relation targets carry theirs in `READ_GUARD_KEY` instead.
	 */
	private createWhere(
		entity: Model.Entity,
		where: Input.OptionalWhere,
		relationContext: Model.AnyRelationContext | undefined,
		isRoot: boolean,
	): Input.OptionalWhere {
		const predicatesWhere = this.predicateFactory.create(entity, Acl.Operation.read, undefined, relationContext, isRoot)

		const and = [where, predicatesWhere].filter(it => Object.keys(it).length > 0)
		if (and.length === 0) {
			return {}
		}
		if (and.length === 1) {
			return and[0]
		}
		return { and: and }
	}

	private injectToWhere(
		where: Input.OptionalWhere,
		entity: Model.Entity,
		isRoot: boolean,
		relationContext: Model.AnyRelationContext | undefined,
		ancestorPath: readonly Model.AnyRelationContext[],
		isSourceRoot: boolean = isRoot,
	): Input.OptionalWhere {
		const resultWhere: Writable<Input.OptionalWhere> = {}
		if (where.and) {
			resultWhere.and = where.and.filter((it): it is Input.Where => !!it).map(it =>
				this.injectToWhere(it, entity, isRoot, relationContext, ancestorPath, isSourceRoot)
			)
		}
		if (where.or) {
			resultWhere.or = where.or.filter((it): it is Input.Where => !!it).map(it =>
				this.injectToWhere(it, entity, isRoot, relationContext, ancestorPath, isSourceRoot)
			)
		}
		if (where.not) {
			resultWhere.not = this.injectToWhere(where.not, entity, isRoot, relationContext, ancestorPath, isSourceRoot)
		}

		const fields = Object.keys(where).filter(it => !['and', 'or', 'not'].includes(it))

		if (fields.length === 0) {
			return resultWhere
		}
		// Only cell-level fields (a read predicate stricter than the row-level one) need a guard of their own; the
		// row-level predicate is enforced once — in the WHERE of the injection root, or in the guarded source of a
		// relation hop. An empty condition (`{}`) holds where the role reads the field, so it keeps the guard as well.
		const isCellLevel = (field: string) => this.predicateFactory.shouldApplyCellLevelPredicate(entity, Acl.Operation.read, field, isRoot)
		const fieldGuard = (field: string) =>
			relationContext === undefined
				? this.predicateFactory.create(entity, Acl.Operation.read, [field], undefined, isRoot)
				: this.createTargetRule([field], relationContext, isSourceRoot)
		for (let field of fields) {
			resultWhere[field] = acceptFieldVisitor(this.schema, entity, field, {
				visitColumn: () => where[field] ?? {},
				visitRelation: context => {
					const relationWhere = where[field] as Input.OptionalWhere | null
					if (relationWhere === null) {
						return null
					}
					const nestedAncestorPath: Model.AnyRelationContext[] = [...ancestorPath, context]
					const nestedWhere = this.injectToWhere(relationWhere, context.targetEntity, false, context, nestedAncestorPath, isRoot)
					const guard = this.createReadGuard(context, ancestorPath)
					const nothingHidden = isRoot ? undefined : this.getNothingHiddenRule(context, guard)
					return {
						...nestedWhere,
						...(Object.keys(guard).length > 0 ? { [READ_GUARD_KEY]: guard } : {}),
						...(isCellLevel(field) ? { [FIELD_GUARD_KEY]: fieldGuard(field) } : {}),
						// In a list, so that code which walks the nested conditions of a where passes it by.
						...(nothingHidden ? { [NOTHING_HIDDEN_KEY]: [nothingHidden] } : {}),
					}
				},
			})
		}
		const maskedColumns = fields.filter(it => isColumn(entity.fields[it]) && isCellLevel(it))
		if (maskedColumns.length === 0) {
			return resultWhere
		}
		resultWhere[MASKED_CELL_KEY] = maskedColumns.map(field => ({ guard: fieldGuard(field), where: { [field]: resultWhere[field] } }))
		for (const field of maskedColumns) {
			delete resultWhere[field]
		}
		return resultWhere
	}
}
