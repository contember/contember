import { PredicateDefinitionProcessor, splitEntityPermissions } from '../acl/index.js'
import { hasJoiningColumn } from '../model/index.js'
import { IndentDecider, Literal, printJsValue } from '../utils/printJsValue.js'
import { Acl, Model, Schema } from '@contember/schema'
import { DefinitionNamingConventions } from './DefinitionNamingConventions.js'

const indentFirstLevel: IndentDecider = (val, path) => path.length === 0

export class AclDefinitionCodeGenerator {
	constructor(
		private readonly definitionNamingConventions = new DefinitionNamingConventions(),
	) {
	}

	public generateRoles({ acl }: { acl: Acl.Schema }): string {
		return Object.entries(acl.roles).map(([name, values]) =>
			this.generateRole({
				name,
				values,
			})
		).join('')
	}

	private generateRole({ name, values }: { name: string; values: Acl.RolePermissions }): string {
		const { variables, entities, inherits, ...other } = values
		const roleVarName = this.definitionNamingConventions.roleVarName(name)
		return `\nexport const ${roleVarName} = c.createRole(${printJsValue(name)}, ${printJsValue(other)})\n`
	}

	public generateAclVariables({ acl }: { acl: Acl.Schema }): string {
		const variablesOutput: string[] = []

		Object.entries(acl.roles).map(([roleName, roleValues]) => {
			Object.entries(roleValues.variables).map(([variableName, variableValues]) => {
				let variableDefinition = `\nexport const ${this.definitionNamingConventions.variableVarName(roleName, variableName)} = c.`
				const varFormatted = printJsValue(variableName)
				const roleVarName = this.definitionNamingConventions.roleVarName(roleName)

				const fallback = variableValues.fallback === undefined ? '' : `, ${printJsValue(variableValues.fallback)}`
				if (variableValues.type === Acl.VariableType.predefined) {
					const varDefinition = printJsValue(variableValues.value)
					variableDefinition += `createPredefinedVariable(${varFormatted}, ${varDefinition}, ${roleVarName}${fallback})\n`
				} else if (variableValues.type === Acl.VariableType.entity) {
					const varDefinition = printJsValue(variableValues.entityName)
					variableDefinition += `createEntityVariable(${varFormatted}, ${varDefinition}, ${roleVarName}${fallback})\n`
				} else {
					throw new Error(`Variable type ${variableValues.type} not yet supported`)
				}

				variablesOutput.push(variableDefinition)
			})
		})

		return variablesOutput.join('')
	}

	public generateEntityAcl({ entity, schema }: { entity: Model.Entity; schema: Schema }): string {
		const aclOutput: string[] = []
		const nonPrimaryFields = Object.keys(entity.fields).filter(it => it !== entity.primary)
		for (const [roleName, roleDefinition] of Object.entries(schema.acl.roles)) {
			const entityPermission = roleDefinition.entities[entity.name]
			if (!entityPermission) {
				continue
			}
			const roleVarName = this.definitionNamingConventions.roleVarName(roleName)
			// the `through` bucket is a separate grant set, so it needs its own `@c.Allow` block - merging it into the root one would widen it to the root scope
			// splitting also folds the legacy `noRoot` flag into that bucket, so an old stored schema does not regenerate as a plain root grant
			const { root, through } = splitEntityPermissions(entityPermission)
			for (const [predicateName, predicateDefinition] of Object.entries(entityPermission.predicates)) {
				const operations = this.getMatchingOperations({
					predicate: predicateName,
					operations: root.operations,
					entity,
					nonPrimaryFields,
				})
				const throughOperations = this.getMatchingOperations({
					predicate: predicateName,
					operations: through.operations,
					entity,
					nonPrimaryFields,
				})
				if (Object.keys(operations).length === 0 && Object.keys(throughOperations).length === 0) {
					continue
				}
				const processor = new PredicateDefinitionProcessor(schema.model)
				const when = processor.process(entity, predicateDefinition, {
					handleColumn: ctx => {
						if (typeof ctx.value === 'string' && ctx.value in roleDefinition.variables) {
							return new Literal(this.definitionNamingConventions.variableVarName(roleName, ctx.value))
						}
						return ctx.value
					},
					handleRelation: ctx => {
						return ctx.value
					},
				})
				if (Object.keys(operations).length > 0) {
					aclOutput.push(`@c.Allow(${roleVarName}, ${printJsValue({ when, ...operations }, indentFirstLevel)})\n`)
				}
				if (Object.keys(throughOperations).length > 0) {
					aclOutput.push(`@c.Allow(${roleVarName}, ${printJsValue({ when, through: true, ...throughOperations }, indentFirstLevel)})\n`)
				}
			}
			const trueOperations = this.getMatchingOperations({
				predicate: true,
				operations: root.operations,
				entity,
				nonPrimaryFields,
			})
			if (Object.keys(trueOperations).length > 0) {
				aclOutput.push(`@c.Allow(${roleVarName}, ${printJsValue({ ...trueOperations }, indentFirstLevel)})\n`)
			}
			const trueThroughOperations = this.getMatchingOperations({
				predicate: true,
				operations: through.operations,
				entity,
				nonPrimaryFields,
			})
			if (Object.keys(trueThroughOperations).length > 0) {
				aclOutput.push(`@c.Allow(${roleVarName}, ${printJsValue({ through: true, ...trueThroughOperations }, indentFirstLevel)})\n`)
			}
		}

		if (!aclOutput.length) {
			return ''
		}
		return `${aclOutput.join('')}`
	}

	private getMatchingOperations({ operations, predicate, entity, nonPrimaryFields }: {
		operations: Acl.EntityOperations
		predicate: Acl.Predicate
		entity: Model.Entity
		nonPrimaryFields: string[]
	}): { read?: string[] | true; create?: string[] | boolean; update?: string[] | boolean; link?: string[]; delete?: true } {
		const result: ReturnType<AclDefinitionCodeGenerator['getMatchingOperations']> = {}
		const getFields = (permissions: Acl.FieldPermissions = {}) => Object.entries(permissions).filter(([, it]) => it === predicate).map(([it]) => it)
		const updateFields = getFields(operations.update)
		const keptRelations = getFields(operations.updateExceptLink).filter(it => !updateFields.includes(it))
		for (const op of ['read', 'create', 'update'] as const) {
			const fields = op === 'update' ? [...updateFields, ...keptRelations] : getFields(operations[op])
			if (fields.length === 0) {
			} else if (this.coversEveryNonPrimaryField(fields, entity, nonPrimaryFields)) {
				result[op] = true
			} else {
				result[op] = fields
			}
		}
		if (keptRelations.length > 0) {
			result.link = updateFields.filter(it => hasJoiningColumn(entity.fields[it]))
		}
		if (operations.delete === predicate) {
			result.delete = true
		}

		return result
	}

	/**
	 * `read: true` re-parses as every field except the primary, so it may only stand in for a grant that
	 * covers exactly that set. Comparing counts instead treated a grant naming the primary plus all but
	 * one field as complete, and regenerating it silently granted the missing field.
	 */
	private coversEveryNonPrimaryField(fields: string[], entity: Model.Entity, nonPrimaryFields: string[]): boolean {
		if (fields.includes(entity.primary)) {
			return false
		}
		const granted = new Set(fields)
		return nonPrimaryFields.every(it => granted.has(it))
	}
}
