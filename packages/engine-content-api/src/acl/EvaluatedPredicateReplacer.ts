import { Input, Model, Writable } from '@contember/schema'
import { isReplaceable, replaceWhere } from '../mapper/select/optimizer/WhereReplacer.js'
import { deepEqual } from '@contember/utilities'

export class EvaluatedPredicateReplacer {
	constructor(
		private readonly evaluatedPredicate: Input.OptionalWhere,
		private readonly sourceEntity: Model.Entity,
		private readonly relation: Model.AnyRelation,
	) {
	}

	public replace(where: Input.OptionalWhere): Input.OptionalWhere {
		const result: Writable<Input.OptionalWhere> = {}
		for (const [key, value] of Object.entries(where)) {
			if (!isReplaceable(key, value)) {
				result[key] = value
			} else if (key === 'not') {
				result['not'] = this.replace(value as Input.OptionalWhere)
			} else if (key === 'and' || key === 'or') {
				result[key] = (value as Input.Where[]).map(it => this.replace(it))
			} else if (key === this.relation.name && this.isOptionalWhere(value)) {
				result[key] = this.replaceSourceWhere(value)
			} else {
				result[key] = value
			}
		}
		return result
	}

	private isOptionalWhere(value: unknown): value is Input.OptionalWhere {
		return value !== null && value !== undefined && typeof value === 'object' && !Array.isArray(value)
	}

	/**
	 * The predicate is known to hold on the source row only. A to-one relation leads back to that very row, a to-many
	 * relation also to its siblings, so there the source row has to satisfy the whole condition by itself.
	 */
	private replaceSourceWhere(where: Input.OptionalWhere): Input.OptionalWhere {
		const always = { [this.sourceEntity.primary]: { always: true } }
		if (this.relation.type === Model.RelationType.OneHasMany || this.relation.type === Model.RelationType.ManyHasMany) {
			return this.isSatisfiedBySource(where) ? always : where
		}
		return replaceWhere(where, this.evaluatedPredicate, always)
	}

	private isSatisfiedBySource(where: Input.OptionalWhere): boolean {
		if (deepEqual(where, this.evaluatedPredicate)) {
			return true
		}
		const entries = Object.entries(where)
		return entries.length > 0 && entries.every(([key, value]) => {
			if (!Array.isArray(value)) {
				return false
			}
			const satisfied = (operand: Input.OptionalWhere) => this.isSatisfiedBySource(operand)
			return key === 'or' ? value.some(satisfied) : key === 'and' && value.length > 0 && value.every(satisfied)
		})
	}
}
