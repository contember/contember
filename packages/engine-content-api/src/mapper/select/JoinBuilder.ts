import { Path } from './Path'
import { acceptRelationTypeVisitor, getTargetEntity } from '@contember/schema-utils'
import { Model } from '@contember/schema'
import { JoinVisitor } from './JoinVisitor'
import { Literal, Operator, SelectBuilder } from '@contember/database'

export class JoinBuilder {
	constructor(private readonly schema: Model.Schema) {}

	join<R extends SelectBuilder.Result>(
		qb: SelectBuilder<R>,
		path: Path,
		entity: Model.Entity,
		relationName: string,
		/** Only for a to-one relation: across a junction it would replace the junction table. */
		targetSource?: Literal,
		joinCondition?: Literal,
	): SelectBuilder<R> {
		const targetEntity = getTargetEntity(this.schema, entity, relationName)
		if (!targetEntity) {
			throw new Error(`JoinBuilder: target entity for relation ${entity.name}::${relationName} not found`)
		}

		const joins = acceptRelationTypeVisitor(this.schema, entity, relationName, new JoinVisitor(path))

		return joins.reduce<SelectBuilder<R>>((qb, join, index) => {
			const targetAlias = join.targetAlias || path.alias
			if (qb.options.join.find(it => it.alias === targetAlias)) {
				return qb
			}
			const sourceAlias = join.sourceAlias || path.back().alias

			// An extra condition (a masked relation field) restricts the first join, so the whole relation reads empty.
			return qb.leftJoin(
				(index === 0 ? targetSource : undefined) ?? join.tableName,
				targetAlias,
				clause =>
					clause.compareColumns([sourceAlias, join.sourceColumn], Operator.eq, [targetAlias, join.targetColumn]).with(
						index === 0 ? joinCondition : undefined,
					),
			)
		}, qb)
	}
}
