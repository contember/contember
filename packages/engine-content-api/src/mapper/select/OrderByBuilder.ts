import { Acl, Input, Model } from '@contember/schema'
import { hopPathSegment, Path } from './Path'
import { JoinBuilder } from './JoinBuilder'
import { CaseStatement, Literal, QueryBuilder, SelectBuilder, wrapIdentifier } from '@contember/database'
import { acceptFieldVisitor, getColumnName, getTargetEntity } from '@contember/schema-utils'
import { UserError } from '../../exception'
import { PredicateFactory, PredicatesInjector } from '../../acl'
import { WhereBuilder } from './WhereBuilder'
import { WhereOptimizer } from './optimizer/WhereOptimizer'
import { OrderByHelper } from './OrderByHelper'

const orderByMapping = {
	asc: 'asc',
	desc: 'desc',
	ascNullsFirst: 'asc nulls first',
	descNullsLast: 'desc nulls last',
} as const

// A read predicate collected while traversing an order-by relation hop (e.g. `Post.author` in
// `orderBy: {author: {name: asc}}`), to be ANDed into the order-key guard.
interface OrderByHopGuard {
	entity: Model.Entity
	path: Path
	predicate: Acl.PredicateReference
	relationPath: Model.AnyRelationContext[]
}

export class OrderByBuilder {
	constructor(
		private readonly schema: Model.Schema,
		private readonly joinBuilder: JoinBuilder,
		private readonly predicateFactory: PredicateFactory,
		private readonly predicatesInjector: PredicatesInjector,
		private readonly whereBuilder: WhereBuilder,
		private readonly whereOptimizer: WhereOptimizer,
	) {}

	public build<Orderable extends QueryBuilder.Orderable<any> | null>(
		qb: SelectBuilder<SelectBuilder.Result>,
		orderable: Orderable,
		entity: Model.Entity,
		path: Path,
		orderBy: Input.OrderBy[],
		relationPath: Model.AnyRelationContext[] = [],
	): [SelectBuilder<SelectBuilder.Result>, Orderable] {
		// The WHERE keeps only rows satisfying the entity's read predicate.
		const facts = [
			this.predicateFactory.create(entity, Acl.Operation.read, undefined, relationPath[relationPath.length - 1], relationPath.length === 0),
		]
		return orderBy.reduce<[SelectBuilder<SelectBuilder.Result>, Orderable]>(
			([qb, orderable], fieldOrderBy) => this.buildOne(qb, orderable, entity, path, fieldOrderBy, relationPath, [], facts),
			[qb, orderable],
		)
	}

	private buildOne<Orderable extends QueryBuilder.Orderable<any> | null>(
		qb: SelectBuilder<SelectBuilder.Result>,
		orderable: Orderable,
		entity: Model.Entity,
		path: Path,
		orderBy: Input.OrderBy,
		relationPath: Model.AnyRelationContext[],
		hopGuards: OrderByHopGuard[],
		facts: readonly Input.OptionalWhere[],
	): [SelectBuilder<SelectBuilder.Result>, Orderable] {
		const entries = Object.entries(orderBy)
		if (entries.length !== 1) {
			const fields = entries.map(it => it[0]).join(', ')
			throw new UserError('Order by: only one field is expected in each item of order by clause, got: ' + fields)
		}
		if (OrderByHelper.isRandomOrder(orderBy)) {
			if (orderBy._randomSeeded !== undefined) {
				const seed = orderBy._randomSeeded / Math.pow(2, 31)
				if (seed < -1 || seed > 1) {
					throw new UserError(`Order by: random seed must be in range of 32bit signed integer`)
				}
				qb = qb
					.with('rand_seed', qb => qb.select(expr => expr.raw('setseed(?)', seed)))
					.join('rand_seed', undefined, expr => expr.raw('true'))
			}

			qb = qb.orderBy(new Literal('random()'))
			if (orderable !== null) {
				orderable = orderable.orderBy(new Literal('random()'))
			}
			return [qb, orderable]
		}

		const [fieldName, value]: [string, Input.FieldOrderBy] = entries[0]

		if (typeof value === 'string') {
			const columnName = getColumnName(this.schema, entity, fieldName)
			return this.buildColumnOrder(qb, orderable, entity, path, fieldName, columnName, orderByMapping[value], relationPath, hopGuards)
		} else {
			const targetEntity = getTargetEntity(this.schema, entity, fieldName)
			if (!targetEntity) {
				throw new Error(`OrderByBuilder: target entity for relation ${entity.name}::${fieldName} not found`)
			}
			const relationContext = acceptFieldVisitor<Model.AnyRelationContext>(this.schema, entity, fieldName, {
				visitColumn: () => {
					throw new Error(`OrderByBuilder: ${entity.name}::${fieldName} is not a relation`)
				},
				visitRelation: context => context,
			})
			// The relation field itself has a read predicate: a row where the relation is cell-masked must not
			// order by the hidden target's value (projection masks the nested object via the same predicate).
			const hopPredicate = this.predicateFactory.getFieldPredicate(entity, Acl.Operation.read, fieldName, relationPath.length === 0)
			const hopGuard = hopPredicate.isSameAsPrimary ? true : hopPredicate.predicate
			if (hopGuard === false) {
				return this.skipUnreadableKey(qb, orderable)
			}
			const nextHopGuards = hopGuard === true
				? hopGuards
				: [...hopGuards, { entity, path, predicate: hopGuard, relationPath }]

			// The hop joins the target's read-guarded source (same guard and alias as a filter through this
			// relation), so every joined target row is readable and only cell-level predicates remain to guard.
			// A guard implied by the facts about the joined row is left out, so the hop shares the plain join of an
			// ACL predicate through the same relation.
			const readGuard = this.predicatesInjector.createReadGuard(relationContext, relationPath)
			const targetFacts = this.whereOptimizer.factsThroughRelation(facts, entity, fieldName)
			const guarded = Object.keys(readGuard).length > 0 && !this.whereOptimizer.isImpliedByFacts(readGuard, targetEntity, targetFacts)
			const newPath = path.for(hopPathSegment(fieldName, { row: guarded, field: false }))
			const targetSource = guarded ? this.whereBuilder.buildGuardedSource(targetEntity, newPath, readGuard) : undefined
			const joined = this.joinBuilder.join(qb, newPath, entity, fieldName, targetSource)

			return this.buildOne(joined, orderable, targetEntity, newPath, value, [...relationPath, relationContext], nextHopGuards, targetFacts)
		}
	}

	/**
	 * Orders by a column, guarding the order key with the field's cell-level read predicate — ANDed with the
	 * cell-level predicates of every relation field traversed to reach it — so that ordering can never leak a
	 * value the role cannot read. A row failing any of the predicates sorts as NULL (`CASE WHEN <predicates>
	 * THEN <column> END`), mirroring how projection masks the same value / relation to NULL. Row-level
	 * readability needs no guard: the query entity is filtered in the WHERE and every hop joins a guarded source.
	 */
	private buildColumnOrder<Orderable extends QueryBuilder.Orderable<any> | null>(
		qb: SelectBuilder<SelectBuilder.Result>,
		orderable: Orderable,
		entity: Model.Entity,
		path: Path,
		fieldName: string,
		columnName: string,
		direction: typeof orderByMapping[keyof typeof orderByMapping],
		relationPath: Model.AnyRelationContext[],
		hopGuards: OrderByHopGuard[],
	): [SelectBuilder<SelectBuilder.Result>, Orderable] {
		const orderColumn: QueryBuilder.ColumnIdentifier = [path.alias, columnName]
		const applyPlain = <O extends QueryBuilder.Orderable<any>>(o: O) => o.orderBy(orderColumn, direction)

		const fieldPredicate = this.predicateFactory.getFieldPredicate(entity, Acl.Operation.read, fieldName, relationPath.length === 0)

		const guardPredicate = fieldPredicate.isSameAsPrimary ? true : fieldPredicate.predicate
		if (guardPredicate === false) {
			return this.skipUnreadableKey(qb, orderable)
		}

		const guards: OrderByHopGuard[] = guardPredicate === true
			? hopGuards
			: [...hopGuards, { entity, path, predicate: guardPredicate, relationPath }]

		if (guards.length === 0) {
			qb = applyPlain(qb)
			if (orderable !== null) {
				orderable = applyPlain(orderable as QueryBuilder.Orderable<any>)
			}
			return [qb, orderable]
		}

		const columnLiteral = new Literal(`${wrapIdentifier(path.alias)}.${wrapIdentifier(columnName)}`)
		const conditions: Literal[] = []
		for (const guard of guards) {
			const relationContext = guard.relationPath[guard.relationPath.length - 1]
			const isRoot = guard.relationPath.length === 0
			const predicateWhere = this.predicateFactory.buildPredicates(guard.entity, [guard.predicate], relationContext, isRoot)
			// The row-level predicate already holds for every row (WHERE / guarded source), so let the optimizer
			// simplify it out of the cell-level predicate (mirrors SelectBuilder's predicate column).
			const evaluatedPredicates = [this.predicateFactory.create(guard.entity, Acl.Operation.read, undefined, relationContext, isRoot)]
			const { qb: guardedQb, condition } = this.whereBuilder.buildConditionLiteral(
				qb,
				guard.entity,
				guard.path,
				predicateWhere,
				{ relationPath: guard.relationPath, evaluatedPredicates },
			)
			qb = guardedQb
			conditions.push(condition)
		}
		const condition = conditions.length === 1
			? conditions[0]
			: new Literal(conditions.map(it => `(${it.sql})`).join(' and '), conditions.flatMap(it => it.parameters))
		const orderLiteral = CaseStatement.createEmpty().when(condition, columnLiteral).compile()
		qb = qb.orderBy(orderLiteral, direction)
		if (orderable !== null) {
			orderable = orderable.orderBy(orderLiteral, direction)
		}
		return [qb, orderable]
	}

	// A field (or a hop to it) the role can never read: the key would be NULL on every row, and PostgreSQL
	// rejects a bare constant in ORDER BY, so it is left out. Same order, no join, no leak.
	private skipUnreadableKey<Orderable extends QueryBuilder.Orderable<any> | null>(
		qb: SelectBuilder<SelectBuilder.Result>,
		orderable: Orderable,
	): [SelectBuilder<SelectBuilder.Result>, Orderable] {
		return [qb, orderable]
	}
}
