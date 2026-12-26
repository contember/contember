import { isIt } from '../../utils'
import { acceptFieldVisitor, getEntity, isColumn, isRelation } from '@contember/schema-utils'
import { Input, Model } from '@contember/schema'
import deepEqual from 'fast-deep-equal'
import { hopPathSegment, Path } from './Path'
import { JoinBuilder } from './JoinBuilder'
import { ConditionBuilder } from './ConditionBuilder'
import {
	Compiler,
	ConditionBuilder as SqlConditionBuilder,
	Literal,
	Operator,
	QueryBuilder,
	SelectBuilder,
	wrapIdentifier,
} from '@contember/database'
import { WhereOptimizationHints, WhereOptimizer } from './optimizer/WhereOptimizer'
import { FIELD_GUARD_KEY, isWhere, MASKED_CELL_KEY, MaskedCell, parseMaskedCells, READ_GUARD_KEY, splitReadGuard } from '../../acl/PredicatesInjector'

/**
 * A user-authored relation hop: the remaining condition on the target rows and the target's row-level read
 * guard (see `READ_GUARD_KEY`). The guard is compiled into the hop's table source, so an unreadable target row is
 * absent. Where that would not read the same (see `readsHiddenAsAbsent`), the guard is tested next to the conditions instead.
 */
type RelationHop = {
	where: Input.OptionalWhere
	guard: Input.OptionalWhere
	/** The guard as a restriction of the target rows, empty where it holds on every row there is. */
	rowGuard: Input.OptionalWhere
	fieldGuard: Input.OptionalWhere
	/** See `NOTHING_HIDDEN_KEY`. */
	nothingHidden: Input.OptionalWhere | undefined
	path: Path
}

type RecursiveArgs = {
	conditionBuilder: SqlConditionBuilder
	entity: Model.Entity
	path: Path
	where: Input.OptionalWhere
	joinList: WhereJoinDefinition[]
	allowManyJoin: boolean
	/** Odd number of enclosing `not`s within the current (sub)query. */
	negated: boolean
	/** Whether the role reads the row of `path`, where the hop to it does not already leave out an unreadable one. */
	readable?: Literal
}
type HopArgs = Omit<RecursiveArgs, 'conditionBuilder' | 'readable'>

export class WhereBuilder {
	constructor(
		private readonly schema: Model.Schema,
		private readonly joinBuilder: JoinBuilder,
		private readonly conditionBuilder: ConditionBuilder,
		private readonly whereOptimizer: WhereOptimizer,
		private readonly useExistsInHasManyFilter: boolean,
	) {}

	public build<R extends SelectBuilder.Result>(
		qb: SelectBuilder<R>,
		entity: Model.Entity,
		path: Path,
		where: Input.OptionalWhere,
		optimizationHints: WhereOptimizationHints = {},
	): SelectBuilder<R> {
		const optimizedWhere = this.whereOptimizer.optimize(where, entity, optimizationHints)
		return this.buildInternal({
			entity,
			path,
			where: optimizedWhere,
			callback: cb => qb.where(clause => cb(clause)),
			allowManyJoin: false,
		})
	}

	public buildAdvanced<R extends SelectBuilder.Result>(
		entity: Model.Entity,
		path: Path,
		where: Input.OptionalWhere,
		callback: (clauseCb: (clause: SqlConditionBuilder) => SqlConditionBuilder) => SelectBuilder<R>,
		optimizationHints: WhereOptimizationHints = {},
	): SelectBuilder<R> {
		const optimizedWhere = this.whereOptimizer.optimize(where, entity, optimizationHints)
		return this.buildInternal({
			entity,
			path,
			where: optimizedWhere,
			callback,
			allowManyJoin: false,
		})
	}

	/**
	 * Compiles a where into a single boolean SQL condition (a `Literal`), applying any relation joins it needs
	 * to `qb`. Shared by the read-predicate consumers that need the condition as an expression rather than a
	 * WHERE clause: the projection predicate column (selected as a boolean) and the order-by guard (wrapped in
	 * `CASE WHEN <condition> THEN <column> END`). An empty/trivially-true predicate compiles to `true`.
	 */
	public buildConditionLiteral<R extends SelectBuilder.Result>(
		qb: SelectBuilder<R>,
		entity: Model.Entity,
		path: Path,
		where: Input.OptionalWhere,
		optimizationHints: WhereOptimizationHints = {},
	): { qb: SelectBuilder<R>; condition: Literal } {
		let condition: Literal = new Literal('true')
		const resultQb = this.buildAdvanced<R>(
			entity,
			path,
			where,
			applyCondition => {
				condition = SqlConditionBuilder.process(clause => {
					const applied = applyCondition(clause)
					return applied.isEmpty() ? applied.raw('true') : applied
				}).getSql() ?? new Literal('true')
				return qb
			},
			optimizationHints,
		)
		return { qb: resultQb, condition }
	}

	/**
	 * The table source of a relation hop restricted to rows satisfying `guard` (the target's row-level read
	 * predicate): `(select <alias>.* from <table> as <alias> where <guard>)`. LEFT JOINing this source
	 * null-extends an unreadable row exactly like an absent one. The guard is compiled as-definer — its own
	 * relation hops are plain joins — and Postgres pulls the subquery up into the outer join tree.
	 */
	public buildGuardedSource(entity: Model.Entity, path: Path, guard: Input.OptionalWhere): Literal {
		const qb = SelectBuilder.create()
			.select(expr => expr.raw(`${wrapIdentifier(path.alias)}.*`))
			.from(entity.tableName, path.alias)
		const guarded = this.buildInternal({
			entity,
			path,
			where: this.whereOptimizer.optimize(guard, entity),
			callback: cb => qb.where(clause => cb(clause)),
			allowManyJoin: false,
		})
		const query = guarded.createQuery(new Compiler.Context(Compiler.SCHEMA_PLACEHOLDER, new Set()))
		return new Literal(`(${query.sql})`, query.parameters)
	}

	private buildInternal<R extends SelectBuilder.Result>({
		callback,
		where,
		guard = {},
		allowManyJoin,
		...args
	}: {
		entity: Model.Entity
		path: Path
		where: Input.OptionalWhere
		/** Read predicate of the queried entity. It is about the row, so it never tests its to-many relations per joined row. */
		guard?: Input.OptionalWhere
		callback: (clauseCb: (clause: SqlConditionBuilder) => SqlConditionBuilder) => SelectBuilder<R>
		allowManyJoin: boolean
	}): SelectBuilder<R> {
		const joinList: WhereJoinDefinition[] = []

		// Every (sub)query starts unnegated: an EXISTS yields TRUE or FALSE, so a `not` around it does not reach in.
		const buildWhere = (clause: SqlConditionBuilder) =>
			this.buildRecursive({ ...args, conditionBuilder: clause, where, joinList, allowManyJoin, negated: false })
		const buildGuard = (clause: SqlConditionBuilder) =>
			this.buildRecursive({ ...args, conditionBuilder: clause, where: guard, joinList, allowManyJoin: false, negated: false })
		const isEmpty = (where: Input.OptionalWhere) => Object.keys(where).length === 0

		const qbWithWhere = callback(clause => {
			if (isEmpty(guard)) {
				return buildWhere(clause)
			}
			return isEmpty(where) ? buildGuard(clause) : clause.and(it => buildGuard(buildWhere(it)))
		})
		return joinList.reduce<SelectBuilder<R>>(
			(qb, { path, entity, relationName, targetSource, joinCondition }) =>
				this.joinBuilder.join<R>(qb, path, entity, relationName, targetSource, joinCondition),
			qbWithWhere,
		)
	}

	private buildRecursive({
		conditionBuilder,
		entity,
		path,
		where,
		joinList,
		allowManyJoin,
		negated,
		readable,
	}: RecursiveArgs): SqlConditionBuilder {
		const tableName = path.alias

		if (where.and !== undefined && where.and !== null && where.and.length > 0) {
			const expr = where.and
			conditionBuilder = conditionBuilder.and(clause =>
				expr.reduce(
					(clause2, where) =>
						!where ? clause2 : this.buildRecursive({
							conditionBuilder: clause2,
							entity,
							path,
							where,
							joinList,
							allowManyJoin,
							negated,
							readable,
						}),
					clause,
				)
			)
		}
		if (where.or !== undefined && where.or !== null && where.or.length > 0) {
			const expr = where.or
			conditionBuilder = conditionBuilder.or(clause =>
				expr.reduce(
					(clause2, where) =>
						!where
							? clause2
							: clause2.and(clause3 =>
								this.buildRecursive({
									conditionBuilder: clause3,
									entity,
									path,
									where,
									joinList,
									allowManyJoin,
									negated,
									readable,
								})
							),
					clause,
				)
			)
		}
		if (where.not !== undefined && where.not !== null) {
			const expr = where.not
			conditionBuilder = conditionBuilder.not(clause =>
				this.buildRecursive({
					conditionBuilder: clause,
					entity,
					path,
					where: expr,
					joinList,
					allowManyJoin,
					negated: !negated,
					readable,
				})
			)
		}

		let testsRow = false
		for (const fieldName in where) {
			if (fieldName === 'and' || fieldName === 'or' || fieldName === 'not') {
				continue
			}
			const fieldWhere = where[fieldName]
			if (!fieldWhere) {
				continue
			}
			if (fieldName === MASKED_CELL_KEY) {
				testsRow = true
				conditionBuilder = parseMaskedCells(fieldWhere).reduce(
					(builder, cell) => this.buildMaskedCell(builder, entity, path, cell, joinList, allowManyJoin, negated),
					conditionBuilder,
				)
				continue
			}

			let testsThisRow = true
			const targetPath = path.for(fieldName)
			const hop = (targetEntity: Model.Entity): RelationHop => {
				if (!this.isOptionalWhere(fieldWhere)) {
					throw new Error(`WhereBuilder: ${entity.name}::${fieldName} expects a relation where`)
				}
				const { guard, fieldGuard, nothingHidden, where: relationWhere } = splitReadGuard(fieldWhere)
				const rowGuard = holdsOnEveryRow(guard, targetEntity) ? {} : guard
				const guards = { row: Object.keys(rowGuard).length > 0, field: Object.keys(fieldGuard).length > 0 }
				return {
					guard,
					rowGuard,
					fieldGuard,
					nothingHidden,
					where: relationWhere,
					path: guards.row || guards.field ? path.for(hopPathSegment(fieldName, guards)) : targetPath,
				}
			}
			// No related row is readable through a masked relation field: no condition on the hop holds where its field guard does not.
			const fieldGuardCondition = (fieldGuard: Input.OptionalWhere): Literal | undefined =>
				this.compileGuard({ entity, path, guard: fieldGuard, joinList })
			const existsIfReadable = (fieldGuard: Input.OptionalWhere, subquery: SelectBuilder<SelectBuilder.Result>): SqlConditionBuilder => {
				const readable = fieldGuardCondition(fieldGuard)
				return readable === undefined ? conditionBuilder.exists(subquery) : conditionBuilder.and(clause => clause.with(readable).exists(subquery))
			}

			// Where the role reads no row of a list, a condition on it has one answer for every parent, as if no list had a row.
			const answerOfUnreadableList = ({ guard, fieldGuard, where }: RelationHop, target: Model.Entity): SqlConditionBuilder | undefined => {
				if (!deepEqual(guard, { [target.primary]: { never: true } })) {
					return undefined
				}
				const answer = conditionBuilder.raw(this.valueOnMissingRow(where, target, false) === true ? 'true' : 'false')
				const fieldReadable = fieldGuardCondition(fieldGuard)
				return fieldReadable === undefined ? answer : answer.with(fieldReadable)
			}

			// Where the source row proves that no related row is hidden, a missing one answers as plain NULLs do, not as an unreadable row.
			const withMissingRow = (
				answer: Literal,
				{ nothingHidden, where }: RelationHop,
				target: Model.Entity,
				row: JoinedRow,
				pathReadable?: Literal,
			): Literal => {
				const holds = this.valueOnMissingRow(where, target)
				const proven = nothingHidden && typeof holds === 'boolean' ? fieldGuardCondition(this.whereOptimizer.optimize(nothingHidden, entity)) : undefined
				const isMissing = allOf(new Literal(`${row.map(wrapIdentifier).join('.')} is null`), proven, pathReadable)
				if (proven === undefined || isMissing === undefined) {
					return answer
				}
				return new Literal(`((${answer.sql}) ${holds ? 'or' : 'and not'} (${isMissing.sql}))`, [...answer.parameters, ...isMissing.parameters])
			}

			// Whether the role reads the rows on the way decides next to the tests at the end of a to-one hop, below any `not` between them.
			const testHop = (args: HopArgs, readable: Literal | undefined, builder = conditionBuilder): SqlConditionBuilder => {
				testsThisRow = false
				if (readable === undefined) {
					return this.buildRecursive({ ...args, conditionBuilder: builder })
				}
				const condition = SqlConditionBuilder.process(clause => this.buildRecursive({ ...args, conditionBuilder: clause, readable })).getSql()
				return builder.with(condition ?? readable)
			}

			const joinedWhere = (context: Model.AnyRelationContext): SqlConditionBuilder => {
				const { targetEntity, relation, entity } = context
				const related = hop(targetEntity)
				const { guard, rowGuard, fieldGuard, where: relationWhere, path: targetPath } = related
				if (Object.keys(relationWhere).length === 0) {
					const fieldReadable = fieldGuardCondition(fieldGuard)
					return fieldReadable === undefined ? conditionBuilder : conditionBuilder.with(fieldReadable)
				}
				// The FK shortcut skips the join, so it is only valid while every target row is readable. It makes one test of the
				// whole condition, so a `not` in it has to stay outside where the source row may be unreadable.
				const isOneTest = readable === undefined || !hasNegation(relationWhere)
				if (
					isOneTest && isIt<Model.JoiningColumnRelation>(relation, 'joiningColumn') && Object.keys(guard).length === 0
					&& Object.keys(fieldGuard).length === 0
				) {
					const primaryCondition = this.transformWhereToPrimaryCondition(relationWhere, targetEntity.primary)
					if (primaryCondition !== null) {
						return this.conditionBuilder.build(
							conditionBuilder,
							tableName,
							relation.joiningColumn.columnName,
							targetEntity.fields[targetEntity.primary] as Model.AnyColumn,
							primaryCondition,
						)
					}
				}

				const isToMany = context.type === 'oneHasMany' || context.type === 'manyHasManyOwning' || context.type === 'manyHasManyInverse'
				const isGuarded = Object.keys(guard).length > 0 || Object.keys(fieldGuard).length > 0
				const joinsMany = allowManyJoin && !this.useExistsInHasManyFilter
				if (!isToMany && isGuarded && (joinsMany || !this.readsHiddenAsAbsent(relationWhere, targetEntity, negated))) {
					// Where to-many relations are joined, all hops take this form, so hops of one relation share the join and test the same row.
					// The rules join the plain table under the same name, so it is joined once for both.
					const plainPath = path.for(fieldName)
					joinList.push({ path: plainPath, entity, relationName: relation.name })
					const row = { entity: targetEntity, path: plainPath, joinList }
					const rowReadable = this.compileGuard({ ...row, guard })
					const pathReadable = allOf(fieldGuardCondition(fieldGuard), readable)
					const answer = SqlConditionBuilder.process(clause =>
						testHop({ ...row, where: relationWhere, allowManyJoin, negated }, allOf(rowReadable, pathReadable), clause)
					).getSql()
					return answer === null
						? conditionBuilder
						: conditionBuilder.with(withMissingRow(answer, related, targetEntity, [plainPath.alias, targetEntity.primaryColumn], pathReadable))
				}

				const fieldReadable = fieldGuardCondition(fieldGuard)
				joinList.push({
					path: targetPath,
					entity,
					relationName: relation.name,
					targetSource: this.createGuardedSource(targetEntity, targetPath, rowGuard),
					joinCondition: fieldReadable,
				})

				const args = { entity: targetEntity, path: targetPath, where: relationWhere, joinList, allowManyJoin, negated }
				if (!isToMany) {
					return testHop(args, readable)
				}
				const targetRow: JoinedRow = [targetPath.alias, joinedColumn(context)]
				const condition = SqlConditionBuilder.process(clause => this.buildRecursive({ ...args, conditionBuilder: clause })).getSql()
				const answer = condition
					&& withMissingRow(this.answerWithoutRow(condition, targetRow, targetEntity, relationWhere, guard, negated), related, targetEntity, targetRow)
				return [answer, fieldReadable].reduce((clause, it) => it ? clause.with(it) : clause, conditionBuilder)
			}

			conditionBuilder = acceptFieldVisitor<SqlConditionBuilder>(this.schema, entity, fieldName, {
				visitColumn: ({ entity, column }) => {
					return this.conditionBuilder.build(conditionBuilder, tableName, column.columnName, column, fieldWhere as Input.Condition<Input.ColumnValue>)
				},
				visitOneHasOneInverse: joinedWhere,
				visitOneHasOneOwning: joinedWhere,
				visitManyHasOne: joinedWhere,
				visitManyHasManyInverse: context => {
					if (allowManyJoin && !this.useExistsInHasManyFilter) {
						return joinedWhere(context)
					}
					const list = hop(context.targetEntity)

					return answerOfUnreadableList(list, context.targetEntity) ?? existsIfReadable(
						list.fieldGuard,
						this.createManyHasManySubquery(
							[tableName, entity.primaryColumn],
							list.where,
							list.rowGuard,
							context.targetEntity,
							context.targetRelation.joiningTable,
							'inverse',
							list.path,
						),
					)
				},
				visitManyHasManyOwning: context => {
					if (allowManyJoin && !this.useExistsInHasManyFilter) {
						return joinedWhere(context)
					}
					const list = hop(context.targetEntity)

					return answerOfUnreadableList(list, context.targetEntity) ?? existsIfReadable(
						list.fieldGuard,
						this.createManyHasManySubquery(
							[tableName, entity.primaryColumn],
							list.where,
							list.rowGuard,
							context.targetEntity,
							context.relation.joiningTable,
							'owning',
							list.path,
						),
					)
				},
				visitOneHasMany: context => {
					if (allowManyJoin && !this.useExistsInHasManyFilter) {
						return joinedWhere(context)
					}
					const list = hop(context.targetEntity)
					const answer = answerOfUnreadableList(list, context.targetEntity)
					if (answer !== undefined) {
						return answer
					}
					const { guard, rowGuard, fieldGuard, where: relationWhere, path: targetPath } = list
					const testsNull = this.hasRootIsNull(relationWhere, context.targetEntity, false)
					if (testsNull || this.holdsOnEmptyList(relationWhere, guard, context.targetEntity)) {
						// `isNull` in the filter still tells hidden rows from none where the rule holds without a row.
						const isGuardedSource = !testsNull || this.valueOnMissingRow(guard, context.targetEntity) !== true
						// The null-extended row of the LEFT JOIN makes a parent without children match a column `isNull`.
						const qb = SelectBuilder.create()
							.select(it => it.raw('1'))
							.from(new Literal(`(select ${wrapIdentifier(tableName)}.${wrapIdentifier(entity.primaryColumn)})`), targetPath.forTable('tmp_').alias)
							.leftJoin(
								(isGuardedSource ? this.createGuardedSource(context.targetEntity, targetPath, rowGuard) : undefined) ?? context.targetEntity.tableName,
								targetPath.alias,
								it =>
									it.columnsEq([targetPath.forTable('tmp_').alias, entity.primaryColumn], [targetPath.alias, context.targetRelation.joiningColumn.columnName]),
							)
							// A parent that is missing behind a to-one hop has no list. A row of a view may have no id, so there it does not
							// say whether the parent is missing.
							.where(it =>
								testsNull || entity.view
									? it
									: it.not(it => it.isNull([targetPath.forTable('tmp_').alias, entity.primaryColumn]))
							)
						const targetRow: JoinedRow = [targetPath.alias, joinedColumn(context)]
						return existsIfReadable(
							fieldGuard,
							this.buildInternal({
								entity: context.targetEntity,
								path: targetPath,
								where: relationWhere,
								guard: isGuardedSource ? {} : guard,
								callback: cb =>
									qb.where(clause => {
										const condition = SqlConditionBuilder.process(cb).getSql()
										if (condition === null) {
											return clause
										}
										const answer = this.answerWithoutRow(condition, targetRow, context.targetEntity, relationWhere, guard, false)
										return clause.with(withMissingRow(answer, list, context.targetEntity, targetRow))
									}),
								allowManyJoin: true,
							}),
						)
					}
					const qb = SelectBuilder.create()
						.select(it => it.raw('1'))
						.from(context.targetEntity.tableName, targetPath.alias)
						.where(it => it.columnsEq([tableName, entity.primaryColumn], [targetPath.alias, context.targetRelation.joiningColumn.columnName]))

					return existsIfReadable(
						fieldGuard,
						this.buildInternal({
							entity: context.targetEntity,
							path: targetPath,
							where: relationWhere,
							guard: rowGuard,
							callback: cb => qb.where(clause => cb(clause)),
							allowManyJoin: true,
						}),
					)
				},
			})
			testsRow ||= testsThisRow
		}
		return testsRow && readable !== undefined ? conditionBuilder.with(readable) : conditionBuilder
	}

	/** Whether the guard holds on the row of `path`: TRUE or FALSE, never NULL. */
	private compileGuard({ guard, ...args }: {
		entity: Model.Entity
		path: Path
		guard: Input.OptionalWhere
		joinList: WhereJoinDefinition[]
	}): Literal | undefined {
		const condition = SqlConditionBuilder.process(clause =>
			this.buildRecursive({ ...args, conditionBuilder: clause, where: guard, allowManyJoin: false, negated: false })
		).getSql()
		if (condition === null) {
			return undefined
		}
		return new Literal(`coalesce(${condition.sql}, false)`, condition.parameters)
	}

	/**
	 * A list without a readable row gives one answer, the same whether its rows are hidden or missing: the value the condition
	 * and the read rules have on a missing row. So the condition is asked only of a row there is.
	 */
	private answerWithoutRow(
		condition: Literal,
		row: JoinedRow,
		entity: Model.Entity,
		where: Input.OptionalWhere,
		rule: Input.OptionalWhere,
		negated: boolean,
	): Literal {
		if (Object.keys(rule).length === 0 && !bringsRule(where)) {
			return condition
		}
		const exists = `${row.map(wrapIdentifier).join('.')} is not null`
		const holds = this.valueOnMissingRow(where, entity, this.valueOnMissingRow(rule, entity))
		if (negated) {
			const otherwise = typeof holds === 'boolean' ? ` else ${holds}` : ''
			return new Literal(`case when ${exists} then ${condition.sql}${otherwise} end`, condition.parameters)
		}
		// Outside a negation NULL drops the row like FALSE, so the condition stays plain and may use an index.
		if (holds === true) {
			return new Literal(`(not(${exists}) or (${condition.sql}))`, condition.parameters)
		}
		return hasNot(where) || mayDecideOnNull(where) ? new Literal(`(${exists} and (${condition.sql}))`, condition.parameters) : condition
	}

	/**
	 * Whether a one-has-many condition holds on a parent without a child: a test of a missing row is FALSE where the read rule
	 * is, so a `not` around it holds. Only a rule or a condition with `isNull` is asked of a missing row.
	 */
	private holdsOnEmptyList(where: Input.OptionalWhere, rule: Input.OptionalWhere, entity: Model.Entity): boolean {
		return (this.hasRootIsNull(where, entity) || (testsByRowRule(where) && this.hasRootIsNull(rule, entity)))
			&& this.valueOnMissingRow(where, entity, this.valueOnMissingRow(rule, entity)) === true
	}

	/**
	 * The value of a condition on the null-extended row of a LEFT JOIN, `null` where SQL says NULL and `undefined` where
	 * nothing is tested. Every relation is empty there too. `rule` is the value of the read rule of the row, which holds back each test of it.
	 */
	private valueOnMissingRow(where: Input.OptionalWhere, entity: Model.Entity, rule?: SqlValue): SqlValue {
		return allHold(
			Object.entries(where).flatMap(([key, value]) => {
				if (value === null || value === undefined) {
					return []
				}
				if ((key === 'and' || key === 'or') && Array.isArray(value)) {
					return combineOnMissingRow(key, value.map(it => it ? this.valueOnMissingRow(it, entity, rule) : undefined))
				}
				if (key === 'not' && isWhere(value)) {
					return negate(this.valueOnMissingRow(value, entity, rule))
				}
				if (key === MASKED_CELL_KEY) {
					return parseMaskedCells(value).flatMap(cell => [
						this.valueOnMissingRow(cell.where, entity, rule),
						this.valueOnMissingRow(cell.guard, entity),
					])
				}
				const field = entity.fields[key]
				if (!isRelation(field) || !isWhere(value)) {
					return [columnHoldsOnNull(value), rule]
				}
				const target = getEntity(this.schema, field.target)
				const hop = splitReadGuard(value)
				if (this.useExistsInHasManyFilter && (field.type === Model.RelationType.OneHasMany || field.type === Model.RelationType.ManyHasMany)) {
					const isHeld = field.type === Model.RelationType.OneHasMany && this.holdsOnEmptyList(hop.where, hop.guard, target)
					return isHeld ? [true, this.valueOnMissingRow(hop.fieldGuard, entity), rule] : [false]
				}
				return [
					this.valueOnMissingRow(hop.where, target, this.valueOnMissingRow(hop.guard, target)),
					this.valueOnMissingRow(hop.fieldGuard, entity),
					rule,
				]
			}),
		)
	}

	/**
	 * Whether a condition on a to-one hop selects the same rows when an unreadable target row is joined as an absent
	 * one, so its columns are NULL. It does while each test is unknown on NULL and stands outside a negation, where unknown
	 * and FALSE drop the row alike. An empty test compiles to nothing, so it would lose the guard.
	 */
	private readsHiddenAsAbsent(where: Input.OptionalWhere, entity: Model.Entity, negated: boolean): boolean {
		return Object.entries(where).every(([key, value]): boolean => {
			if (value === null || value === undefined) {
				return true
			}
			if ((key === 'and' || key === 'or') && Array.isArray(value)) {
				return value.every(it => !it || this.readsHiddenAsAbsent(it, entity, negated))
			}
			if (key === 'not' && isWhere(value)) {
				return this.readsHiddenAsAbsent(value, entity, !negated)
			}
			if (negated) {
				return false
			}
			if (key === MASKED_CELL_KEY) {
				return parseMaskedCells(value).every(cell => this.readsHiddenAsAbsent(cell.where, entity, negated))
			}
			const field = entity.fields[key]
			if (isWhere(value) && isRelation(field) && (field.type === Model.RelationType.ManyHasOne || field.type === Model.RelationType.OneHasOne)) {
				const { where: targetWhere } = splitReadGuard(value)
				return Object.keys(targetWhere).length > 0 && this.readsHiddenAsAbsent(targetWhere, getEntity(this.schema, field.target), negated)
			}
			return !mayDecideOnNull(value) && (!isColumn(field) || !isEmptyCondition(value))
		})
	}

	/** No condition holds on a masked cell, also not `isNull`, so its negation does. */
	private buildMaskedCell(
		conditionBuilder: SqlConditionBuilder,
		entity: Model.Entity,
		path: Path,
		{ guard, where }: MaskedCell,
		joinList: WhereJoinDefinition[],
		allowManyJoin: boolean,
		negated: boolean,
	): SqlConditionBuilder {
		const condition = SqlConditionBuilder.process(clause =>
			this.buildRecursive({ conditionBuilder: clause, entity, path, where, joinList, allowManyJoin, negated })
		).getSql()
		// Outside a negation NULL drops the row like FALSE, so the guard stays plain and may use an index.
		const readable = negated
			? this.compileGuard({ entity, path, guard, joinList })
			: SqlConditionBuilder.process(clause =>
				this.buildRecursive({ conditionBuilder: clause, entity, path, where: guard, joinList, allowManyJoin: false, negated: false })
			).getSql()
		return [condition, readable].reduce((clause, it) => it ? clause.with(it) : clause, conditionBuilder)
	}

	private createGuardedSource(entity: Model.Entity, path: Path, guard: Input.OptionalWhere): Literal | undefined {
		return Object.keys(guard).length === 0 ? undefined : this.buildGuardedSource(entity, path, guard)
	}

	private createManyHasManySubquery(
		outerColumn: QueryBuilder.ColumnIdentifier,
		relationWhere: Input.OptionalWhere,
		guard: Input.OptionalWhere,
		targetEntity: Model.Entity,
		joiningTable: Model.JoiningTable,
		fromSide: 'owning' | 'inverse',
		path: Path,
	) {
		const fromColumn = fromSide === 'owning' ? joiningTable.joiningColumn.columnName : joiningTable.inverseJoiningColumn.columnName
		const toColumn = fromSide === 'owning' ? joiningTable.inverseJoiningColumn.columnName : joiningTable.joiningColumn.columnName
		const junctionPath = path.forTable('junction_')
		const qb = SelectBuilder.create<SelectBuilder.Result>()
			.from(joiningTable.tableName, junctionPath.alias)
			.select(it => it.raw('1'))
			.where(it => it.columnsEq(outerColumn, [junctionPath.alias, fromColumn]))

		// The junction-only shortcut skips the target table, so it is only valid while every target row is readable.
		const primaryCondition = Object.keys(guard).length === 0 ? this.transformWhereToPrimaryCondition(relationWhere, targetEntity.primary) : null
		if (primaryCondition !== null) {
			const columnType = targetEntity.fields[targetEntity.primary] as Model.AnyColumn

			return qb.where(condition => this.conditionBuilder.build(condition, junctionPath.alias, toColumn, columnType, primaryCondition))
		}

		const qbJoined = qb.join(
			targetEntity.tableName,
			path.alias,
			clause => clause.compareColumns([junctionPath.alias, toColumn], Operator.eq, [path.alias, targetEntity.primary]),
		)
		return this.buildInternal({
			entity: targetEntity,
			path,
			where: relationWhere,
			guard,
			callback: cb => qbJoined.where(clause => cb(clause)),
			allowManyJoin: true,
		})
	}

	private isInputCondition(value: unknown): value is Input.Condition {
		return value !== null && typeof value === 'object' && !Array.isArray(value)
	}

	private isOptionalWhere(value: unknown): value is Input.OptionalWhere {
		return value !== null && value !== undefined && typeof value === 'object' && !Array.isArray(value)
	}

	private transformWhereToPrimaryCondition(where: Input.OptionalWhere, primaryField: string): Input.Condition<never> | null {
		const keys = Object.keys(where)
		if (keys.filter(it => !['and', 'or', 'not', primaryField].includes(it)).length > 0) {
			return null
		}
		let condition: {
			and?: Array<Input.Condition<never>>
			or?: Array<Input.Condition<never>>
			not?: Input.Condition<never>
		} = {}
		if (where.and) {
			const conditions = where.and
				.filter((it): it is Input.Where => !!it)
				.map(it => this.transformWhereToPrimaryCondition(it, primaryField))
			if (conditions.includes(null)) {
				return null
			}
			condition.and = conditions as Input.Condition<never>[]
		}
		if (where.or) {
			const conditions = where.or
				.filter((it): it is Input.Where => !!it)
				.map(it => this.transformWhereToPrimaryCondition(it, primaryField))
			if (conditions.includes(null)) {
				return null
			}
			condition.or = conditions as Input.Condition<never>[]
		}
		if (where.not) {
			const conditions = this.transformWhereToPrimaryCondition(where.not, primaryField)
			if (conditions === null) {
				return null
			}
			condition.not = conditions as Input.Condition<never>
		}
		if (where[primaryField]) {
			if (Object.keys(condition).length > 0) {
				return { and: [condition, where[primaryField] as Input.Condition<never>] }
			}
			return where[primaryField] as Input.Condition<never>
		}
		return condition
	}

	/** `includingRules`: also in the read rules of the fields the condition is about. */
	private hasRootIsNull(where: Input.OptionalWhere, entity: Model.Entity, includingRules = true): boolean {
		for (const key in where) {
			if (key === 'and' || key === 'or') {
				if (where[key]?.some(it => it && this.hasRootIsNull(it, entity, includingRules))) {
					return true
				}
			} else if (key === 'not') {
				if (where.not && this.hasRootIsNull(where.not, entity, includingRules)) {
					return true
				}
			} else if (key === MASKED_CELL_KEY) {
				if (
					parseMaskedCells(where[key]).some(cell =>
						this.hasRootIsNull(cell.where, entity, includingRules) || (includingRules && this.hasRootIsNull(cell.guard, entity))
					)
				) {
					return true
				}
			} else if (isColumn(entity.fields[key])) {
				const condition = where[key]
				if (this.isInputCondition(condition) && this.conditionHasIsNull(condition)) {
					return true
				}
			} else {
				const condition = where[key]
				if (includingRules && isWhere(condition) && this.hasRootIsNull(splitReadGuard(condition).fieldGuard, entity)) {
					return true
				}
			}
		}
		return false
	}

	private conditionHasIsNull(cond: Input.Condition): boolean {
		return cond.isNull !== undefined
			|| cond.and?.some(item => this.conditionHasIsNull(item)) === true
			|| cond.or?.some(item => this.conditionHasIsNull(item)) === true
			|| (cond.not !== undefined && this.conditionHasIsNull(cond.not))
	}
}

/**
 * Whether a column condition may be TRUE or FALSE, not just NULL, on the null-extended row of a LEFT JOIN. A to-many
 * relation in it is not looked for: it has no rows there, for a hidden row as for an absent one. A field that shares its
 * name with an operator only costs the other join shape.
 */
const mayDecideOnNull = (where: object): boolean =>
	Object.entries(where).some(([key, value]) => {
		if (value === null || value === undefined) {
			return false
		}
		if (['isNull', 'null', 'always', 'never'].includes(key)) {
			return true
		}
		if ((key === 'in' || key === 'notIn') && Array.isArray(value) && !value.some(it => it !== undefined)) {
			return true
		}
		return typeof value === 'object' && mayDecideOnNull(value)
	})

type SqlValue = boolean | null | undefined

const allHold = (values: SqlValue[]): SqlValue =>
	values.includes(false) ? false : values.includes(null) ? null : values.includes(true) ? true : undefined
const negate = (value: SqlValue): SqlValue => typeof value === 'boolean' ? !value : value
const combineOnMissingRow = (operator: 'and' | 'or', values: SqlValue[]): SqlValue =>
	operator === 'and' ? allHold(values) : negate(allHold(values.map(negate)))

/** The value of a column condition on NULL, `null` where SQL says NULL. */
const columnHoldsOnNull = (condition: object): SqlValue =>
	allHold(
		Object.entries(condition).flatMap(([key, value]) => {
			if (value === null || value === undefined) {
				return []
			}
			if ((key === 'and' || key === 'or') && Array.isArray(value)) {
				return combineOnMissingRow(key, value.map(columnHoldsOnNull))
			}
			if (key === 'not') {
				return negate(columnHoldsOnNull(value))
			}
			if (key === 'isNull' || key === 'null') {
				return !!value
			}
			if (key === 'always' || key === 'never') {
				return key === 'always'
			}
			return (key === 'in' || key === 'notIn') && Array.isArray(value) && !value.some(it => it !== undefined) ? key === 'notIn' : null
		}),
	)

/** Whether a column condition compiles to no SQL. */
const isEmptyCondition = (condition: object): boolean =>
	Object.entries(condition).every(([key, value]) =>
		value === null || value === undefined
		|| ((key === 'and' || key === 'or') && Array.isArray(value) && value.every(isEmptyCondition))
		|| (key === 'not' && isEmptyCondition(value))
	)

/** Whether a read rule is attached anywhere in the where. */
const bringsRule = (where: object): boolean =>
	Object.entries(where).some(([key, value]) =>
		typeof value === 'object' && value !== null && ([READ_GUARD_KEY, FIELD_GUARD_KEY, MASKED_CELL_KEY].includes(key) || bringsRule(value))
	)

const hasNot = (where: object): boolean =>
	Object.entries(where).some(([key, value]) => typeof value === 'object' && value !== null && (key === 'not' || hasNot(value)))

/** Whether a `not` stands next to the fields of the where, not inside the condition of one column. */
const hasNegation = (where: Input.OptionalWhere): boolean =>
	!!where.not || [...where.and ?? [], ...where.or ?? []].some(it => !!it && hasNegation(it))

/**
 * Whether a rule holds on every row there is: it does where it only needs one, or offers that as an alternative. A row of
 * a view may have no id.
 */
const holdsOnEveryRow = (rule: Input.OptionalWhere, entity: Model.Entity): boolean =>
	!entity.view
	&& (deepEqual(rule, { [entity.primary]: { isNull: false } })
		|| (rule.or ?? []).some(it => !!it && Object.keys(rule).length === 1 && holdsOnEveryRow(it, entity)))

export type WhereJoinDefinition = { path: Path; entity: Model.Entity; relationName: string; targetSource?: Literal; joinCondition?: Literal }

/** A column that is never null in a row that a LEFT JOIN of a to-many relation found, see `joinedColumn`. */
type JoinedRow = readonly [alias: string, column: string]

/** The column of the related row that is never null where a row was joined. A row of a view may have no id. */
const joinedColumn = (context: Model.AnyRelationContext): string =>
	context.targetEntity.view && (context.type === 'oneHasMany' || context.type === 'oneHasOneInverse')
		? context.targetRelation.joiningColumn.columnName
		: context.targetEntity.primaryColumn

const allOf = (...conditions: (Literal | undefined)[]): Literal | undefined =>
	SqlConditionBuilder.process(clause => conditions.reduce((it, condition) => condition ? it.with(condition) : it, clause)).getSql() ?? undefined

/** Whether a field of the row is tested under the read rule of the row itself. A masked field brings its own rule. */
const testsByRowRule = (where: Input.OptionalWhere): boolean =>
	Object.entries(where).some(([key, value]) => {
		if (value === null || value === undefined || key === MASKED_CELL_KEY) {
			return false
		}
		if ((key === 'and' || key === 'or') && Array.isArray(value)) {
			return value.some(it => !!it && testsByRowRule(it))
		}
		if (key === 'not' && isWhere(value)) {
			return testsByRowRule(value)
		}
		return !isWhere(value) || Object.keys(splitReadGuard(value).fieldGuard).length === 0
	})
