import { Acl, Actions, JSONObject, JSONValue, Model, ProjectRole, Schema, Validation, Writable } from '@contember/schema'
import { getRoleVariables } from './acl/index.js'
import { getTargetEntity } from './model/index.js'
import { AclValidator, ActionsValidator, ValidationValidator } from './validation/index.js'

/**
 * Leaves out of ACL, validation and actions whatever names an entity or a field its model does not have.
 * Every right that remains is one the schema already gave: a permission whose predicate cannot be evaluated is denied.
 */
export const restrictSchemaToModel = (schema: Schema): Schema => ({
	...schema,
	acl: restrictAcl(schema.acl, schema.model),
	validation: restrictValidation(schema.validation, schema.model),
	actions: restrictActions(schema.actions, schema.model),
})

const filterRecord = <T>(record: { readonly [key: string]: T }, predicate: (value: T, key: string) => boolean): Record<string, T> =>
	Object.fromEntries(Object.entries(record).filter(([key, value]) => predicate(value, key)))

const restrictAcl = (acl: Acl.Schema, model: Model.Schema): Acl.Schema => ({
	...acl,
	roles: Object.fromEntries(
		Object.entries(acl.roles).map(([name, role]) => {
			const hasUndefinedVariable = Object.values(getRoleVariables(name, acl))
				.some(variable => variable.type === Acl.VariableType.entity && !model.entities[variable.entityName])
			if (hasUndefinedVariable) {
				// The variable cannot stay, and without it the role could be assumed by who does not have its value. So it may do nothing.
				// It stays implicit, because its denials hold only for who has it.
				const entities = getStatedDenials(name, acl, model)
				return [name, {
					stages: role.stages,
					variables: {},
					entities,
					...(role.implicit ? { implicit: true } : {}),
					...(rolesWithDefaults.includes(name) ? deniedDefaults : {}),
				}]
			}
			const entities = Object.entries(role.entities)
				.filter(([entityName]) => model.entities[entityName])
				.map(([entityName, permissions]) => [entityName, restrictEntityPermissions(permissions, model, model.entities[entityName], role.variables)])
			return [name, { ...role, entities: Object.fromEntries(entities) }]
		}),
	),
})

/** `normalizeSchema` allows these roles what their definition does not state. */
const rolesWithDefaults: readonly string[] = [ProjectRole.ADMIN, ProjectRole.CONTENT_ADMIN]

const deniedDefaults = {
	content: { export: false, import: false, refreshMaterializedView: false },
	system: { history: false, export: false, import: false },
	s3: {},
	debug: false,
}

/** Where the role or one it inherits states `false`, other roles of the same identity do not get the default, which may be `true`. */
const getStatedDenials = (roleName: string, acl: Acl.Schema, model: Model.Schema): Acl.Permissions => {
	const { inherits = [], entities } = acl.roles[roleName]
	const result: Writable<Acl.Permissions> = {}
	for (const permissions of [...inherits.map(it => getStatedDenials(it, acl, model)), entities]) {
		for (const [entityName, { operations }] of Object.entries(permissions)) {
			const denials = {
				...(operations.customPrimary === false ? { customPrimary: false } : {}),
				...(operations.refreshMaterializedView === false ? { refreshMaterializedView: false } : {}),
			}
			if (model.entities[entityName] && Object.keys(denials).length > 0) {
				result[entityName] = { predicates: {}, operations: { ...result[entityName]?.operations, ...denials } }
			}
		}
	}
	return result
}

const restrictEntityPermissions = (
	{ predicates, operations }: Acl.EntityPermissions,
	model: Model.Schema,
	entity: Model.Entity,
	variables: Acl.Variables,
): Acl.EntityPermissions => {
	const validator = new AclValidator(model)
	const validPredicates = filterRecord(predicates, (definition, name) => {
		const entities = { [entity.name]: { predicates: { [name]: definition }, operations: {} } }
		return validator.validate({ roles: { role: { variables, entities } } }).length === 0
	})
	// Denied, not left out: a missing `through` grant would let a legacy `noRoot` grant of the same field apply instead.
	const restrictPredicate = (predicate: Acl.Predicate): Acl.Predicate =>
		typeof predicate === 'string' && !Object.hasOwn(validPredicates, predicate) ? false : predicate

	const restrictOperations = <T extends Acl.ThroughOperations>(source: T): T => {
		const result: Writable<T> = { ...source }
		for (const operation of ['read', 'create', 'update'] as const) {
			const fields = source[operation]
			if (fields !== undefined) {
				result[operation] = Object.fromEntries(
					Object.entries(fields)
						.filter(([field]) => entity.fields[field])
						.map(([field, predicate]) => [field, restrictPredicate(predicate)]),
				)
			}
		}
		if (source.delete !== undefined) {
			result.delete = restrictPredicate(source.delete)
		}
		return result
	}

	return {
		predicates: validPredicates,
		operations: {
			...restrictOperations(operations),
			...(operations.through !== undefined ? { through: restrictOperations(operations.through) } : {}),
		},
	}
}

const restrictValidation = (validation: Validation.Schema, model: Model.Schema): Validation.Schema => {
	const validator = new ValidationValidator(model)
	return Object.fromEntries(
		Object.entries(validation)
			.filter(([entityName]) => model.entities[entityName])
			.map(([entityName, fields]) => [
				entityName,
				Object.fromEntries(
					Object.entries(fields)
						.filter(([fieldName]) => model.entities[entityName].fields[fieldName])
						.map(([fieldName, rules]) => [
							fieldName,
							rules.filter(rule => isValidRule(validator, entityName, fieldName, rule)),
						]),
				),
			]),
	)
}

const isValidRule = (validator: ValidationValidator, entityName: string, fieldName: string, rule: Validation.ValidationRule): boolean => {
	try {
		return validator.validate({ [entityName]: { [fieldName]: [rule] } }).length === 0
	} catch {
		// It throws on a path to a field that does not exist.
		return false
	}
}

const restrictActions = (actions: Actions.Schema, model: Model.Schema): Actions.Schema => ({
	...actions,
	triggers: Object.fromEntries(
		Object.entries(actions.triggers)
			.filter(([, trigger]) => model.entities[trigger.entity])
			.map(([name, trigger]) => [name, restrictTrigger(trigger, model, model.entities[trigger.entity])]),
	),
})

const restrictTrigger = (trigger: Actions.AnyTrigger, model: Model.Schema, entity: Model.Entity): Actions.AnyTrigger => {
	const selection = trigger.selection !== undefined ? { selection: restrictSelection(trigger.selection, model, entity) } : {}
	if (trigger.type === 'watch') {
		return { ...trigger, ...selection, watch: restrictSelection(trigger.watch, model, entity) }
	}
	if (typeof trigger.update === 'boolean') {
		return { ...trigger, ...selection }
	}
	const fields = trigger.update.filter(field => entity.fields[field])
	return { ...trigger, ...selection, update: fields.length > 0 ? fields : false }
}

const restrictSelection = (selection: Actions.SelectionNode, model: Model.Schema, entity: Model.Entity): Actions.SelectionNode => {
	const validator = new ActionsValidator(model)
	return selection
		.map((part): string | Actions.SelectionNodeSub => {
			if (typeof part === 'string' || !entity.fields[part[0]]) {
				return part
			}
			const [field, args, nested] = part
			const target = getTargetEntity(model, entity, field)
			return target ? [field, restrictOrderBy(args, model, target), restrictSelection(nested, model, target)] : part
		})
		.filter(part =>
			validator.validate({
				targets: { target: { type: 'webhook', name: 'target', url: '' } },
				triggers: { trigger: { type: 'watch', name: 'trigger', entity: entity.name, target: 'target', watch: [part] } },
			}).length === 0
		)
}

/** The validator lets any `orderBy` through. */
const restrictOrderBy = (args: JSONObject, model: Model.Schema, entity: Model.Entity): JSONObject =>
	Array.isArray(args.orderBy) ? { ...args, orderBy: args.orderBy.filter(it => isValidOrder(it, model, entity)) } : args

const isValidOrder = (order: JSONValue | undefined, model: Model.Schema, entity: Model.Entity): boolean =>
	typeof order === 'object' && order !== null && Object.entries(order).every(([field, value]) => {
		if (field === '_random' || field === '_randomSeeded') {
			return true
		}
		const target = entity.fields[field] && getTargetEntity(model, entity, field)
		return target ? isValidOrder(value, model, target) : Boolean(entity.fields[field])
	})
