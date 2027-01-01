import { Input, Model, Writable } from '@contember/schema'
import { ConditionOptimizer } from './ConditionOptimizer'
import { acceptFieldVisitor, getEntity, isColumn, isRelation } from '@contember/schema-utils'
import deepEqual from 'fast-deep-equal'
import { optimizeAnd, optimizeNot, optimizeOr } from './helpers'
import { hasEmptyPart, isReplaceable, replaceSibling, replaceWhere } from './WhereReplacer'
import {
	FIELD_GUARD_KEY,
	isWhere,
	MASKED_CELL_KEY,
	MaskedCell,
	NOTHING_HIDDEN_KEY,
	parseMaskedCells,
	READ_GUARD_KEY,
	splitFieldGuard,
	splitReadGuard,
} from '../../../acl/PredicatesInjector'

type ExtendedRelationContext = {
	context: Model.AnyRelationContext
	canEliminate: boolean
	isLast: boolean
	/** The where is a read guard of the row this relation leads to. */
	isGuard?: boolean
	/** The where is a read guard of a row found over this relation, so the row before it exists. */
	isFound?: boolean
}

export interface WhereOptimizationHints {
	relationPath?: Model.AnyRelationContext[]
	evaluatedPredicates?: Input.OptionalWhere[]
}

type OptimizedOperand = Input.OptionalWhere | undefined | boolean

export type WhereOptimizerOptions = {
	disable?: boolean
	maxCrossOptimizationInput?: number
}

export class WhereOptimizer {
	private static eliminableRelations = new Set<Model.AnyRelationContext['type']>(['oneHasMany', 'oneHasOneInverse', 'oneHasOneOwning'])

	constructor(
		private readonly model: Model.Schema,
		private readonly conditionOptimizer: ConditionOptimizer,
		private readonly options?: WhereOptimizerOptions,
	) {
	}

	public optimize(
		where: Input.OptionalWhere,
		entity: Model.Entity,
		{ relationPath = [], evaluatedPredicates = [] }: WhereOptimizationHints = {},
	): Input.OptionalWhere {
		if (this.options?.disable) {
			return where
		}
		let processedRelationPath: ExtendedRelationContext[] = []
		for (const i in relationPath) {
			const el = relationPath[i]
			if (!WhereOptimizer.eliminableRelations.has(el.type)) {
				processedRelationPath = []
			} else {
				processedRelationPath.push({ context: el, canEliminate: true, isLast: Number(i) === relationPath.length })
			}
		}
		let result = this.optimizeWhere(where, entity, processedRelationPath)

		if (typeof result === 'boolean') {
			return { [entity.primary]: { [result ? 'always' : 'never']: true } }
		}
		let changed = false
		const facts: Input.OptionalWhere[] = []
		for (const evaluated of evaluatedPredicates) {
			const evaluatedPredicate = this.optimize(evaluated, entity)
			facts.push(evaluatedPredicate)
			const newResult = replaceWhere(result, evaluatedPredicate, { [entity.primary]: { always: true } })
			if (newResult !== result) {
				result = newResult
				changed = true
			}
		}
		if (changed) {
			result = this.optimize(result, entity)
		}
		// Every caller treats a NULL result like FALSE (a WHERE, `=== true`, CASE WHEN), so the root is not negated.
		return this.simplifyFieldGuardsWithHopConditions(this.simplifyGuardsWithFacts(result, facts, entity, processedRelationPath), entity, false)
	}

	/**
	 * A to-one hop reads its target only where its field guard holds. Where the hop's own `eq` / `in` conditions hold,
	 * so does every part of the guard they imply, and where they do not, the hop is not TRUE with or without the guard.
	 * That suffices outside a negation only: under `not`, a masked relation reads FALSE where the plain one may read NULL.
	 */
	private simplifyFieldGuardsWithHopConditions(where: Input.OptionalWhere, entity: Model.Entity, negated: boolean): Input.OptionalWhere {
		let result: Writable<Input.OptionalWhere> = where
		const write = (key: string, value: Input.OptionalWhere[string]) => {
			if (result === where) {
				result = { ...where }
			}
			result[key] = value
		}
		for (const key in where) {
			const value = where[key]
			if ((key === 'and' || key === 'or') && Array.isArray(value)) {
				const operands: readonly Input.OptionalWhere[] = value
				const simplified = operands.map(it => this.simplifyFieldGuardsWithHopConditions(it, entity, negated))
				if (simplified.some((it, index) => it !== operands[index])) {
					write(key, simplified)
				}
			} else if (key === 'not' && isWhere(value)) {
				const simplified = this.simplifyFieldGuardsWithHopConditions(value, entity, !negated)
				if (simplified !== value) {
					write(key, simplified)
				}
			} else if (isWhere(value) && key in entity.fields && isRelation(entity.fields[key])) {
				const target = getEntity(this.model, entity.fields[key].target)
				const { fieldGuard, where: hopWhere } = splitFieldGuard(value)
				// A to-many relation is asked with EXISTS, which turns NULL into FALSE, so a `not` inside does not undo the one around it.
				const simplifiedHop = negated && this.getToOneTarget(entity, key) === undefined
					? hopWhere
					: this.simplifyFieldGuardsWithHopConditions(hopWhere, target, negated)
				const guard = fieldGuard === undefined || negated ? fieldGuard : this.simplifyFieldGuard(fieldGuard, entity, key, hopWhere)
				if (guard !== fieldGuard || simplifiedHop !== hopWhere) {
					write(key, guard === undefined ? simplifiedHop : { ...simplifiedHop, [FIELD_GUARD_KEY]: guard })
				}
			}
		}
		return result
	}

	/**
	 * Undefined when the facts of the hop's condition imply the whole field guard, else the guard unchanged: every hop
	 * with a field guard on one relation shares one join, so a guard simplified for this hop would apply to its siblings.
	 */
	private simplifyFieldGuard(
		fieldGuard: Input.OptionalWhere,
		entity: Model.Entity,
		relationName: string,
		hopWhere: Input.OptionalWhere,
	): Input.OptionalWhere | undefined {
		const target = this.getToOneTarget(entity, relationName)
		const facts = target === undefined ? [] : columnFacts(hopWhere, target).map(fact => ({ [relationName]: fact }))
		if (facts.length === 0) {
			return fieldGuard
		}
		const replaced = this.replaceFacts(fieldGuard, facts, entity)
		return replaced !== fieldGuard && this.optimizeWhere(replaced, entity, []) === true ? undefined : fieldGuard
	}

	/**
	 * Guards may only be simplified with facts that hold on every row the query can select: the evaluated
	 * predicates and the guard-free operands of the top-level AND. Deeper, a sibling can be NULL under a `not`, and
	 * assuming it TRUE inside a guard would unmask a cell. A guarded operand can never equal a part of a guard, so
	 * only guard-free operands serve as facts, capped like the cross optimization so that a long AND stays linear.
	 */
	private simplifyGuardsWithFacts(
		where: Input.OptionalWhere,
		evaluatedFacts: readonly Input.OptionalWhere[],
		entity: Model.Entity,
		relationPath: ExtendedRelationContext[],
	): Input.OptionalWhere {
		const facts = evaluatedFacts.filter(isUsableFact)
		const simplified = facts.length > 0 ? this.simplifyGuards(where, facts, entity, relationPath) : where
		const operands = simplified.and
		if (!Array.isArray(operands)) {
			return simplified
		}
		const topLevel: readonly Input.OptionalWhere[] = operands
		const operandFacts = topLevel.filter(isUsableFact).slice(0, this.options?.maxCrossOptimizationInput ?? 50)
		if (operandFacts.length === 0) {
			return simplified
		}
		const simplifiedOperands = topLevel.map(operand => hasGuards(operand) ? this.simplifyGuards(operand, operandFacts, entity, relationPath) : operand)
		return simplifiedOperands.some((it, index) => it !== topLevel[index]) ? { ...simplified, and: simplifiedOperands } : simplified
	}

	/**
	 * Whether `facts`, wheres TRUE on the row, imply `guard`. A guard they imply holds on every row the query
	 * can select, so the hop it protects may join the plain table instead of a guarded source.
	 */
	public isImpliedByFacts(guard: Input.OptionalWhere, entity: Model.Entity, facts: readonly Input.OptionalWhere[]): boolean {
		const usableFacts = facts.filter(isUsableFact).map(it => this.optimize(it, entity))
		return usableFacts.length > 0 && this.isImpliedByOptimizedFacts(guard, entity, usableFacts)
	}

	private isImpliedByOptimizedFacts(guard: Input.OptionalWhere, entity: Model.Entity, facts: readonly Input.OptionalWhere[]): boolean {
		const optimizedGuard = this.optimizeWhere(guard, entity, [])
		if (typeof optimizedGuard === 'boolean') {
			return optimizedGuard
		}
		return this.optimizeWhere(this.replaceFacts(optimizedGuard, facts, entity), entity, []) === true
	}

	/**
	 * Facts about the row a to-one relation joins. A fact TRUE on a row holds on the (possibly null-extended) row its
	 * to-one relation joins, so each operand of its top-level AND over that relation is a fact there. A to-many
	 * relation joins many rows, which share no fact.
	 */
	public factsThroughRelation(facts: readonly Input.OptionalWhere[], entity: Model.Entity, relationName: string): Input.OptionalWhere[] {
		if (this.getToOneTarget(entity, relationName) === undefined) {
			return []
		}
		const relationOperands = (fact: Input.OptionalWhere): Input.OptionalWhere[] => {
			const value = fact[relationName]
			const operands = Array.isArray(fact.and) ? fact.and.filter(isWhere).flatMap(relationOperands) : []
			return isWhere(value) ? [value, ...operands] : operands
		}
		return facts.flatMap(relationOperands)
	}

	private getToOneTarget(entity: Model.Entity, fieldName: string): Model.Entity | undefined {
		const field = entity.fields[fieldName]
		if (field === undefined || !isRelation(field)) {
			return undefined
		}
		const isToOne = field.type === Model.RelationType.ManyHasOne || field.type === Model.RelationType.OneHasOne
		return isToOne ? getEntity(this.model, field.target) : undefined
	}

	/** Replaces every part of `where` equal to or implied by a fact with TRUE, following the facts into to-one relations. */
	private replaceFacts(where: Input.OptionalWhere, facts: readonly Input.OptionalWhere[], entity: Model.Entity): Input.OptionalWhere {
		if (facts.some(fact => deepEqual(where, fact) || isColumnConditionImplied(where, fact, entity))) {
			return { [entity.primary]: { always: true } }
		}
		let result: Writable<Input.OptionalWhere> = where
		const write = (key: string, value: Input.OptionalWhere[string]) => {
			if (result === where) {
				result = { ...where }
			}
			result[key] = value
		}
		for (const key in where) {
			const value = where[key]
			if (!isReplaceable(key, value)) {
				continue
			}
			if ((key === 'and' || key === 'or') && Array.isArray(value)) {
				const operands: readonly Input.OptionalWhere[] = value
				const replaced = operands.map(it => this.replaceFacts(it, facts, entity))
				if (replaced.some((it, index) => it !== operands[index])) {
					write(key, replaced)
				}
			} else if (key === 'not' && isWhere(value)) {
				const replaced = this.replaceFacts(value, facts, entity)
				if (replaced !== value) {
					write(key, replaced)
				}
			} else if (isWhere(value)) {
				const target = this.getToOneTarget(entity, key)
				const targetFacts = target === undefined ? [] : this.factsThroughRelation(facts, entity, key)
				const replaced = target === undefined || targetFacts.length === 0 ? value : this.replaceFacts(value, targetFacts, target)
				if (replaced !== value) {
					write(key, replaced)
				}
			}
		}
		return result
	}

	private optimizeWhere(where: Input.OptionalWhere, entity: Model.Entity, relationPath: ExtendedRelationContext[]): Input.OptionalWhere | boolean {
		const { guard, nothingHidden, where: rest } = splitReadGuard(where ?? {})
		const optimizedRest = this.optimizeWhereOperands(rest, entity, relationPath)
		if (Object.keys(guard).length === 0 || optimizedRest === false) {
			return optimizedRest
		}
		// The guard is a where over the same target rows, but it is compiled into the hop's table source
		// rather than its condition, so it is optimized on its own and kept out of the AND above.
		const optimizedGuard = this.optimizeGuard(guard, entity, relationPath)
		if (optimizedGuard === true) {
			return optimizedRest
		}
		const guardWhere = optimizedGuard === false ? { [entity.primary]: { never: true } } : optimizedGuard
		// A condition that always holds does so on a readable row only, so it stays next to the guard.
		return {
			...(optimizedRest === true ? { [entity.primary]: { always: true } } : optimizedRest),
			[READ_GUARD_KEY]: guardWhere,
			...(nothingHidden ? { [NOTHING_HIDDEN_KEY]: [nothingHidden] } : {}),
		}
	}

	/**
	 * A guard is asked of an existing row only. Where the way back meets all of it, the row counts as readable without a condition,
	 * and a missing one then reads as empty. Of a rule with something else to ask, a way back is decided for the first relation only.
	 */
	private optimizeGuard(guard: Input.OptionalWhere, entity: Model.Entity, relationPath: ExtendedRelationContext[]): Input.OptionalWhere | boolean {
		if (this.isMetByWayBack(guard, entity, relationPath)) {
			return true
		}
		return this.optimizeWhereOperands(guard, entity, relationPath.length === 1 ? [{ ...relationPath[0], isGuard: true }] : relationPath)
	}

	/**
	 * Whether a rule holds on every row found over the path, because it only leads back to rows that are then there. A rule that also
	 * asks for something else is not met: that part alone may hold on a missing row.
	 */
	private isMetByWayBack(guard: Input.OptionalWhere, entity: Model.Entity, relationPath: ExtendedRelationContext[]): boolean {
		const path = relationPath.map((it, index) => ({ ...it, isFound: true, canEliminate: it.canEliminate || index === 0 }))
		return path.length > 0 && this.optimizeWhereOperands(guard, entity, path) === true
	}

	private optimizeWhereOperands(
		where: Input.OptionalWhere,
		entity: Model.Entity,
		relationPath: ExtendedRelationContext[],
	): Input.OptionalWhere | boolean {
		const operands: OptimizedOperand[] = []

		for (const key in where) {
			const value = where[key]
			let operand: OptimizedOperand
			if (value === undefined || value === null) {
				continue
			} else if (key === 'and') {
				const innerOperands: (Input.OptionalWhere | boolean)[] = []
				for (const innerValue of value as readonly Input.OptionalWhere[]) {
					const innerOperand = this.optimizeWhere(innerValue, entity, relationPath)
					if (innerOperand === false) {
						return false
					}
					innerOperands.push(innerOperand)
				}
				operand = this.optimizeAnd(innerOperands, entity, relationPath)
			} else if (key === 'or') {
				const innerOperands: (Input.OptionalWhere | boolean)[] = []
				for (const innerValue of value as readonly Input.OptionalWhere[]) {
					const innerOperand = this.optimizeWhere(innerValue, entity, relationPath)
					if (innerOperand === true) {
						operand = true
						break
					}
					innerOperands.push(innerOperand)
				}
				if (operand !== true) {
					operand = this.optimizeOr(innerOperands, entity, relationPath)
				}
			} else if (key === 'not') {
				operand = optimizeNot(this.optimizeWhere(value as Input.OptionalWhere, entity, relationPath))
			} else if (key === MASKED_CELL_KEY) {
				operand = this.optimizeAnd(parseMaskedCells(value).map(cell => this.optimizeMaskedCell(cell, entity, relationPath)), entity, relationPath)
			} else {
				operand = this.resolveFieldValue(entity, key, value, relationPath)
			}

			if (operand === false) {
				return false
			} else if (operand !== undefined) {
				operands.push(operand)
			}
		}
		return this.optimizeAnd(operands, entity, relationPath)
	}

	/**
	 * Replaces `facts`, known to hold on the row, inside the read guards of `where` (field guards of its relations
	 * and masked-cell guards; a guard reads the same row), and follows them into its to-one relation hops. Only the
	 * guards are re-optimized, so the user's condition keeps the shape it was optimized into.
	 */
	private simplifyGuards(
		where: Input.OptionalWhere,
		facts: readonly Input.OptionalWhere[],
		entity: Model.Entity,
		relationPath: ExtendedRelationContext[],
	): Input.OptionalWhere {
		const simplifyGuard = (guard: Input.OptionalWhere): Input.OptionalWhere | boolean | undefined => {
			const replaced = this.replaceFacts(guard, facts, entity)
			return replaced === guard ? undefined : this.optimizeWhere(replaced, entity, relationPath)
		}
		const asWhere = (guard: Input.OptionalWhere | boolean): Input.OptionalWhere =>
			typeof guard === 'boolean' ? { [entity.primary]: { [guard ? 'always' : 'never']: true } } : guard
		let result: Writable<Input.OptionalWhere> = where
		const write = (key: string, value: Input.OptionalWhere[string]) => {
			if (result === where) {
				result = { ...where }
			}
			result[key] = value
		}
		const readableCells: Input.OptionalWhere[] = []
		for (const key in where) {
			const value = where[key]
			if ((key === 'and' || key === 'or') && Array.isArray(value)) {
				const operands: readonly Input.OptionalWhere[] = value
				const simplified = operands.map(it => this.simplifyGuards(it, facts, entity, relationPath))
				if (simplified.some((it, index) => it !== operands[index])) {
					write(key, simplified)
				}
			} else if (key === 'not' && isWhere(value)) {
				const simplified = this.simplifyGuards(value, facts, entity, relationPath)
				if (simplified !== value) {
					write(key, simplified)
				}
			} else if (key === MASKED_CELL_KEY) {
				const cells = parseMaskedCells(value).map(cell => ({ cell, guard: simplifyGuard(cell.guard) }))
				if (cells.every(it => it.guard === undefined)) {
					continue
				}
				// A cell whose guard always holds reads its plain value.
				readableCells.push(...cells.filter(it => it.guard === true).map(it => it.cell.where))
				write(
					key,
					cells
						.filter(it => it.guard !== true)
						.map(({ cell, guard }) => guard === undefined ? cell : { guard: asWhere(guard), where: cell.where }),
				)
			} else if (isWhere(value)) {
				const { fieldGuard, where: relationWhere } = splitFieldGuard(value)
				const guard = fieldGuard === undefined ? undefined : simplifyGuard(fieldGuard)
				const hopWhere = this.simplifyHopGuards(relationWhere, facts, entity, key)
				if (guard === true) {
					write(key, hopWhere)
				} else if (guard !== undefined) {
					write(key, { ...hopWhere, [FIELD_GUARD_KEY]: asWhere(guard) })
				} else if (hopWhere !== relationWhere) {
					write(key, fieldGuard === undefined ? hopWhere : { ...hopWhere, [FIELD_GUARD_KEY]: fieldGuard })
				}
			}
		}
		if (readableCells.length === 0) {
			return result
		}
		const { [MASKED_CELL_KEY]: maskedCells, and, ...rest } = result
		const operands = [...(Array.isArray(and) ? and : []), ...readableCells]
		const masked = Array.isArray(maskedCells) && maskedCells.length > 0 ? { [MASKED_CELL_KEY]: maskedCells } : {}
		if (operands.length === 1 && Object.keys(rest).length === 0 && Object.keys(masked).length === 0) {
			return operands[0]
		}
		return { ...rest, and: operands, ...masked }
	}

	/**
	 * Follows the facts into a to-one relation hop. Its read guard is dropped when the facts imply it, so the hop
	 * shares the plain join of an ACL predicate through the same relation instead of joining a guarded source.
	 */
	private simplifyHopGuards(
		where: Input.OptionalWhere,
		facts: readonly Input.OptionalWhere[],
		entity: Model.Entity,
		relationName: string,
	): Input.OptionalWhere {
		const target = this.getToOneTarget(entity, relationName)
		const targetFacts = target === undefined ? [] : this.factsThroughRelation(facts, entity, relationName)
		if (target === undefined || targetFacts.length === 0) {
			return where
		}
		const { [READ_GUARD_KEY]: readGuard, ...rest } = where
		const simplified = this.simplifyGuards(rest, targetFacts, target, [])
		const keepsGuard = isWhere(readGuard) && !this.isImpliedByOptimizedFacts(readGuard, target, targetFacts)
		if (keepsGuard) {
			return simplified === rest ? where : { ...simplified, [READ_GUARD_KEY]: readGuard }
		}
		return readGuard === undefined && simplified === rest ? where : simplified
	}

	/** Guard and condition are optimized apart: the masked form depends on the condition alone. */
	private optimizeMaskedCell(masked: MaskedCell, entity: Model.Entity, relationPath: ExtendedRelationContext[]): Input.OptionalWhere | boolean {
		const where = this.optimizeWhere(masked.where, entity, relationPath)
		const guard = this.isMetByWayBack(masked.guard, entity, relationPath) || this.optimizeWhere(masked.guard, entity, relationPath)
		if (where === false || guard === true || (typeof guard !== 'boolean' && Object.keys(guard).length === 0)) {
			return where
		}
		return {
			[MASKED_CELL_KEY]: [{
				guard: guard === false ? { [entity.primary]: { never: true } } : guard,
				where: where === true ? { [entity.primary]: { always: true } } : where,
			}],
		}
	}

	private optimizeOr(
		operands: readonly OptimizedOperand[],
		entity: Model.Entity,
		relationPath: ExtendedRelationContext[],
	): Input.OptionalWhere | boolean {
		const optimized = optimizeOr(operands)
		if (typeof optimized === 'boolean' || !Array.isArray(optimized.or)) {
			return optimized
		}
		const result = this.crossOptimize(optimized.or, entity, 'or', relationPath)
		if (result === optimized.or) {
			return optimized
		}
		return optimizeOr(result)
	}

	private optimizeAnd(
		operands: readonly OptimizedOperand[],
		entity: Model.Entity,
		relationPath: ExtendedRelationContext[],
	): Input.OptionalWhere | boolean {
		const optimized = this.keepTrue(optimizeAnd(operands), operands, entity)
		if (typeof optimized === 'boolean' || !Array.isArray(optimized.and)) {
			return optimized
		}
		const result = this.crossOptimize(optimized.and, entity, 'and', relationPath)
		if (result === optimized.and) {
			return optimized
		}
		return this.keepTrue(optimizeAnd(result), result, entity)
	}

	/** `TRUE and <empty>` is TRUE. With the TRUE left out, no SQL would be left, and a `not` around it would be lost. */
	private keepTrue(
		optimized: Input.OptionalWhere | boolean,
		operands: readonly OptimizedOperand[],
		entity: Model.Entity,
	): Input.OptionalWhere | boolean {
		if (typeof optimized === 'boolean' || !operands.includes(true) || !hasEmptyPart(optimized)) {
			return optimized
		}
		const rest = Array.isArray(optimized.and) ? optimized.and : [optimized]
		return { and: [{ [entity.primary]: { always: true } }, ...rest] }
	}

	private crossOptimize(
		operands: Input.OptionalWhere[],
		entity: Model.Entity,
		parent: 'and' | 'or',
		relationPath: ExtendedRelationContext[],
	): (Input.OptionalWhere | boolean)[] {
		let result: (Input.OptionalWhere | boolean)[] = operands
		let copied = false
		const replacement: Input.OptionalWhere = { [entity.primary]: parent === 'and' ? { always: true } : { never: true } }
		const count = Math.min(result.length, this.options?.maxCrossOptimizationInput ?? 50)
		for (let i = 0; i < count; i++) {
			for (let j = 0; j < count; j++) {
				const a = result[j]
				const b = result[i]
				if (i !== j && typeof a !== 'boolean' && typeof b !== 'boolean') {
					const elResult = replaceSibling(a, b, replacement, parent)
					if (elResult !== a) {
						if (!copied) {
							result = [...result]
							copied = true
						}
						result[j] = this.optimizeWhere(elResult, entity, relationPath)
					}
				}
			}
		}
		return result
	}

	private resolveFieldValue(entity: Model.Entity, key: string, value: Input.OptionalWhere[string], relationPath: ExtendedRelationContext[]) {
		return acceptFieldVisitor<Input.OptionalWhere | boolean>(this.model, entity, key, {
			visitColumn: () => {
				const optimizedCondition = this.conditionOptimizer.optimize(value as Input.Condition)

				if (typeof optimizedCondition === 'boolean') {
					return optimizedCondition
				}

				return { [key]: optimizedCondition }
			},
			visitRelation: context => {
				// The field guard is a where over this (source) entity, so it is optimized here, not with the target.
				const { fieldGuard: rawFieldGuard, where: relationWhere } = splitFieldGuard(value as Input.OptionalWhere)
				const fieldGuard = rawFieldGuard === undefined
					|| this.isMetByWayBack(rawFieldGuard, entity, relationPath)
					|| this.optimizeWhere(rawFieldGuard, entity, relationPath)
				let where: Input.OptionalWhere = relationWhere
				const newRelationPath: ExtendedRelationContext[] = [...relationPath]
				const length = relationPath.length
				const isWayBack = length > 0 && relationPath[length - 1].context.targetRelation?.name === context.relation.name
				const leadsToSameRow = isWayBack && WhereOptimizer.eliminableRelations.has(relationPath[length - 1].context.type)
				if (isWayBack) {
					const item = newRelationPath.pop()
					if (!leadsToSameRow || (!item?.canEliminate && !item?.isFound)) {
						// Another row than the one the path came from, or none: the row turned back from may be missing.
						// So the rest of the path says nothing about it.
						newRelationPath.length = 0
					} else if (item.canEliminate && !context.targetEntity.view) {
						where = replaceWhere(where, { [context.targetEntity.primary]: { isNull: true } }, { [context.targetEntity.primary]: { never: true } })
						where = replaceWhere(where, { [context.targetEntity.primary]: { isNull: false } }, { [context.targetEntity.primary]: { always: true } })
					}
				} else {
					// first level relation - we are sure root exists; a to-one target may not, a to-many condition is asked of existing rows only
					const canEliminate = context.type === 'oneHasMany' && (length === 0 || relationPath[length - 1].isLast)
					newRelationPath.push({ context, isLast: false, canEliminate })
				}
				const optimizedTargetWhere = this.optimizeWhere(where, context.targetEntity, newRelationPath)
				const isToMany = toManyRelations.has(context.type)
				if (!isToMany && this.holdsOnEveryRow(optimizedTargetWhere, context.targetEntity) && this.holdsOnHiddenRow(where, context.targetEntity)) {
					return true
				}
				const holdsOnEveryRow = isToMany && this.holdsOnEveryRow(optimizedTargetWhere, context.targetEntity)
				const optimizedWhere = holdsOnEveryRow
					? this.optimizeRelatedRowExists(where, context.targetEntity, newRelationPath)
					: optimizedTargetWhere

				if (optimizedWhere === false) {
					return false
				}
				if (fieldGuard === true || (fieldGuard !== false && Object.keys(fieldGuard).length === 0)) {
					// The row the path came from is among the related ones, so one exists wherever this row does.
					const isMet = deepEqual(optimizedWhere, { [context.targetEntity.primary]: { isNull: false } })
						|| (holdsOnEveryRow && deepEqual(optimizedWhere, { [context.targetEntity.primary]: { always: true } }))
					if (isWayBack && !toManyRelations.has(relationPath[length - 1].context.type)) {
						const { isGuard } = relationPath[length - 1]
						// A row of a view may have no id, so whether it is there does not decide a condition on its id, or the other way round.
						const isDecided = isGuard || !entity.view
						const isSameRowDecided = isDecided && leadsToSameRow && !context.targetEntity.view
						if ((isSameRowDecided || (isDecided && holdsOnEveryRow)) && isMet) {
							return isGuard ? true : { [entity.primary]: { isNull: false } }
						}
						if (isSameRowDecided && deepEqual(optimizedWhere, { [context.targetEntity.primary]: { isNull: true } })) {
							return isGuard ? false : { [entity.primary]: { isNull: true } }
						}
					} else if (isWayBack && holdsOnEveryRow && isMet) {
						// A list has no missing row to ask about, and `isNull` would add one.
						return true
					}
					return optimizedWhere === true ? true : { [key]: optimizedWhere }
				}
				const fieldGuardWhere = fieldGuard === false ? { [entity.primary]: { never: true } } : fieldGuard
				const guardedWhere = optimizedWhere === true ? { [context.targetEntity.primary]: { always: true } } : optimizedWhere
				return { [key]: { ...guardedWhere, [FIELD_GUARD_KEY]: fieldGuardWhere } }
			},
		})
	}

	private holdsOnEveryRow(where: Input.OptionalWhere | boolean, entity: Model.Entity): boolean {
		return where === true || (where !== false && deepEqual(splitReadGuard(where).where, { [entity.primary]: { always: true } }))
	}

	/** Whether `where` holds where nothing of the row can be read: no test of a value holds there, so its negation does. */
	private holdsOnHiddenRow(where: Input.OptionalWhere, entity: Model.Entity): boolean {
		return Object.entries(where).every(([key, value]) => {
			if (value === undefined || value === null || [READ_GUARD_KEY, FIELD_GUARD_KEY, NOTHING_HIDDEN_KEY].includes(key)) {
				return true
			}
			if ((key === 'and' || key === 'or') && Array.isArray(value)) {
				const operands = value.filter(isWhere)
				return key === 'and' ? operands.every(it => this.holdsOnHiddenRow(it, entity)) : operands.some(it => this.holdsOnHiddenRow(it, entity))
			}
			if (key === 'not' && isWhere(value)) {
				return !this.holdsOnHiddenRow(value, entity)
			}
			const target = this.getToOneTarget(entity, key)
			return target !== undefined && isWhere(value) && this.holdsOnHiddenRow(value, target)
		})
	}

	/** A to-many condition that holds on every related row still needs one, and one the read guard lets through. */
	private optimizeRelatedRowExists(
		where: Input.OptionalWhere,
		targetEntity: Model.Entity,
		relationPath: ExtendedRelationContext[],
	): Input.OptionalWhere | boolean {
		const { guard } = splitReadGuard(where)
		if (!targetEntity.view) {
			return this.optimizeWhere({ [targetEntity.primary]: { isNull: false }, [READ_GUARD_KEY]: guard }, targetEntity, relationPath)
		}
		// a row of a view may have no id
		const anyRow: Input.OptionalWhere = { [targetEntity.primary]: { always: true } }
		const optimized = this.optimizeWhere({ ...anyRow, [READ_GUARD_KEY]: guard }, targetEntity, relationPath)
		return optimized === true ? anyRow : optimized
	}
}

const toManyRelations = new Set<Model.AnyRelationContext['type']>(['oneHasMany', 'manyHasManyOwning', 'manyHasManyInverse'])

const guardKeys = new Set<string>([READ_GUARD_KEY, FIELD_GUARD_KEY, NOTHING_HIDDEN_KEY, MASKED_CELL_KEY])

const hasGuards = (value: unknown): boolean => {
	if (Array.isArray(value)) {
		return value.some(hasGuards)
	}
	if (value === null || typeof value !== 'object') {
		return false
	}
	return Object.entries(value).some(([key, item]) => guardKeys.has(key) || hasGuards(item))
}

/**
 * A guarded where tells nothing about the plain rows a guard reads (an unreadable row reads as absent there), and an
 * empty condition, e.g. `{ status: {} }`, compiles to no SQL, so nothing enforces it.
 */
const isUsableFact = (fact: Input.OptionalWhere): boolean => !hasEmptyPart(fact) && !hasGuards(fact)

/** The values an `eq` / `in` column condition admits; undefined for any other condition, which may hold on NULL. */
const admittedValues = (condition: object): readonly unknown[] | undefined => {
	const operators = Object.entries(condition).filter(([, value]) => value !== undefined && value !== null)
	if (operators.length !== 1) {
		return undefined
	}
	const [operator, value] = operators[0]
	if (operator === 'eq' && isAtomicValue(value)) {
		return [value]
	}
	return operator === 'in' && Array.isArray(value) && value.length > 0 && value.every(isAtomicValue) ? value : undefined
}

const isAtomicValue = (value: unknown): boolean => typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'

/** The `eq` / `in` column conditions of the top-level AND of `where`. Each holds where `where` does and fails on NULL. */
const columnFacts = (where: Input.OptionalWhere, entity: Model.Entity): Input.OptionalWhere[] => {
	const facts: Input.OptionalWhere[] = []
	for (const key in where) {
		const value = where[key]
		if (key === 'and' && Array.isArray(value)) {
			const operands: readonly (Input.OptionalWhere | null | undefined)[] = value
			facts.push(...operands.filter(isWhere).flatMap(it => columnFacts(it, entity)))
		} else if (key in entity.fields && isColumn(entity.fields[key]) && isWhere(value) && admittedValues(value) !== undefined) {
			facts.push({ [key]: value })
		}
	}
	return facts
}

/** Whether `where`, a single `eq` / `in` column condition, admits every value the fact's condition on that column admits. */
const isColumnConditionImplied = (where: Input.OptionalWhere, fact: Input.OptionalWhere, entity: Model.Entity): boolean => {
	const keys = Object.keys(where).filter(it => where[it] !== undefined && where[it] !== null)
	if (keys.length !== 1 || !(keys[0] in entity.fields) || !isColumn(entity.fields[keys[0]])) {
		return false
	}
	const condition = where[keys[0]]
	const factCondition = fact[keys[0]]
	if (!isWhere(condition) || !isWhere(factCondition)) {
		return false
	}
	const values = admittedValues(condition)
	const factValues = admittedValues(factCondition)
	return values !== undefined && factValues !== undefined && factValues.every(it => values.includes(it))
}
