import { Acl, Model, ProjectRole, Writable } from '@contember/schema'
import { restrictSchemaToModel } from '@contember/schema-utils'
import { SchemaState } from './SchemaStateManager.js'

/**
 * The schema state for the time a data migration factory runs, when `model` is not yet the final one.
 *
 * Every role has the rights of the target state, without those that name what the model does not have yet. Validation, actions and
 * settings stay as they are until the end: the target ones may refuse data, or report changes, that an older data migration writes.
 */
export const createDataMigrationState = ({ target, current, model, targetModel }: {
	target: SchemaState
	current: SchemaState
	model: Model.Schema
	targetModel: Model.Schema
}): SchemaState => {
	const { acl, validation, actions, settings } = restrictSchemaToModel({ ...current, acl: target.acl, model })
	return { acl: keepAdminRights(acl, current.acl, model, targetModel), validation, actions, settings }
}

/**
 * Factories read the content API as `admin`, also what a later migration removes and the target state therefore cannot name.
 * On that, `admin` keeps what it has now; it never gets more.
 */
const keepAdminRights = (acl: Acl.Schema, currentAcl: Acl.Schema, model: Model.Schema, targetModel: Model.Schema): Acl.Schema => {
	const { [ProjectRole.ADMIN]: admin, ...otherRoles } = acl.roles
	if (!admin || Object.values(otherRoles).some(role => role.inherits?.includes(ProjectRole.ADMIN))) {
		return acl
	}
	const current = currentAcl.roles[ProjectRole.ADMIN]
	if (!current) {
		// Without a definition `admin` may do everything, so it stays undefined.
		return { ...acl, roles: otherRoles }
	}
	if (JSON.stringify(current.stages) !== JSON.stringify(admin.stages)) {
		return acl
	}
	const entities: Writable<Acl.Permissions> = { ...admin.entities }
	for (const entity of Object.values(model.entities)) {
		const granted = current.entities[entity.name]
		const leavingFields = Object.keys(entity.fields).filter(field => !targetModel.entities[entity.name]?.fields[field])
		if (granted && leavingFields.length > 0) {
			entities[entity.name] = keepFieldRights(entities[entity.name], granted.operations, leavingFields, !targetModel.entities[entity.name])
		}
	}
	return { ...acl, roles: { ...acl.roles, [ProjectRole.ADMIN]: { ...admin, entities } } }
}

/** Only unconditional grants: a predicate would also need its variables and fields to mean the same in both states. */
const keepFieldRights = (
	{ predicates, operations }: Acl.EntityPermissions = { predicates: {}, operations: {} },
	current: Acl.EntityOperations,
	fields: string[],
	isEntityLeaving: boolean,
): Acl.EntityPermissions => {
	const result: Writable<Acl.EntityOperations> = { ...operations }
	for (const operation of ['read', 'create', 'update'] as const) {
		const kept = fields.filter(field => current[operation]?.[field] === true && !current.noRoot?.includes(operation))
		if (kept.length > 0) {
			result[operation] = { ...result[operation], ...Object.fromEntries(kept.map(field => [field, true])) }
		}
	}
	if (isEntityLeaving && current.delete === true && !current.noRoot?.includes('delete')) {
		result.delete = true
	}
	return { predicates, operations: result }
}
