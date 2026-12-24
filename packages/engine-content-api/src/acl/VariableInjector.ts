import { Acl, Input, Model } from '@contember/schema'
import { PredicateDefinitionProcessor } from '@contember/schema-utils'

export class VariableInjector {
	private injectorCache = new WeakMap<Acl.PredicateDefinition, Map<string, Input.Where>>()

	constructor(private readonly schema: Model.Schema, private readonly variables: Acl.VariablesMap) {}

	public inject(entity: Model.Entity, where: Acl.PredicateDefinition): Input.Where {
		const entityCache = this.injectorCache.get(where)
		const cacheEntry = entityCache?.get(entity.name)
		if (cacheEntry !== undefined) {
			return cacheEntry
		}
		const predicateDefinitionProcessor = new PredicateDefinitionProcessor(this.schema)

		const resultWhere = predicateDefinitionProcessor.process(entity, where, {
			handleColumn: ({ value, path }) => {
				if (typeof value === 'string') {
					return this.resolveVariable(value, path)
				}
				return value as Input.Condition
			},
			handleRelation: ({ value, targetEntity, path }) => {
				if (typeof value === 'string') {
					return { [targetEntity.primary]: this.resolveVariable(value, path) }
				}
				return value
			},
		})
		if (entityCache) {
			entityCache.set(entity.name, resultWhere)
		} else {
			this.injectorCache.set(where, new Map([[entity.name, resultWhere]]))
		}
		return resultWhere
	}

	/** A variable without a valid value admits as little as it can, so under an odd number of `not`s its condition holds. */
	private resolveVariable(name: string, path: readonly string[]): Input.Condition {
		const isNegated = path.filter(it => it === 'not').length % 2 === 1
		return this.variables[name] ?? (isNegated ? { always: true } : { never: true })
	}
}
