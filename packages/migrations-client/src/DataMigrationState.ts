import { Acl, Model, ProjectRole, Schema, Writable } from '@contember/schema'
import { isSchemaStateModification, Migration, SchemaMigrator } from '@contember/schema-migrations'
import { deepCompare, emptySchema, normalizeSchema, restrictSchemaToModel } from '@contember/schema-utils'
import { SchemaState, SchemaStateManager } from './SchemaStateManager.js'

type SchemaMigration = Pick<Migration, 'formatVersion' | 'modifications'>

/**
 * Follows the schema on the server through pending migrations, and gives the schema state for the time a data migration factory runs.
 *
 * Everything stays as it is on the server until the last migrations, without what names a removed entity or field. The target state
 * would come too early: its rights may rely on data that the factory only prepares, its validation may refuse what it writes.
 * Factories work as `admin`, so only that role also gets what it needs for them.
 */
export class DataMigrationStateResolver {
	private schema: Schema

	constructor(
		private readonly schemaMigrator: SchemaMigrator,
		serverSchema: Schema,
		/** On a replay of the whole history, validation, actions and settings are those of its time. Rights come only at the end. */
		private readonly isReplay: boolean,
	) {
		this.schema = serverSchema
	}

	public apply(migration: SchemaMigration): void {
		for (const modification of migration.modifications) {
			if (isSchemaStateModification(modification)) {
				this.applyOverridden(modification, migration.formatVersion)
				continue
			}
			const previous = this.schema
			// Without the rights: a removed field is dropped out of their predicates, which would widen them.
			const next = this.schemaMigrator.applyModifications({ ...previous, acl: emptySchema.acl }, [modification], migration.formatVersion)
			this.schema = { ...next, acl: previous.acl }
			if (!this.isReplay && removesName(previous.model, next.model)) {
				// At once, so that a right to a removed field does not return with a new field of the same name.
				// A replayed history has no rights yet, and its patches need the triggers as they were.
				this.schema = restrictSchemaToModel(this.schema)
			}
		}
	}

	public getState(target: SchemaState, remaining: readonly SchemaMigration[]): SchemaState {
		const state = SchemaStateManager.schemaStateFromSchema(restrictSchemaToModel(this.schema))
		// Without a definition, `admin` may do everything.
		const lastingModel = state.acl.roles[ProjectRole.ADMIN] ? this.resolveLastingModel(remaining) : null
		return lastingModel ? { ...state, acl: addAdminRights(state.acl, target.acl, lastingModel) } : state
	}

	private applyOverridden(modification: Migration.Modification, formatVersion: number): void {
		if (!this.isReplay) {
			return
		}
		try {
			this.schema = { ...this.schemaMigrator.applyModifications(this.schema, [modification], formatVersion), acl: this.schema.acl }
		} catch {
			// The server records a modification that does not fit without applying it, so it is left out here too.
		}
	}

	/** The model without entities and fields that `remaining` remove or replace. Null when they do not fit; the server refuses them later. */
	private resolveLastingModel(remaining: readonly SchemaMigration[]): Model.Schema | null {
		let lasting = this.schema.model
		let model = this.schema.model
		for (const { modifications, formatVersion } of remaining) {
			for (const modification of modifications) {
				if (isSchemaStateModification(modification)) {
					continue
				}
				try {
					model = this.schemaMigrator.applyModifications({ ...emptySchema, model }, [modification], formatVersion).model
				} catch {
					return null
				}
				lasting = intersectModel(lasting, model)
			}
		}
		return lasting
	}
}

const removesName = (previous: Model.Schema, next: Model.Schema): boolean =>
	Object.entries(previous.entities).some(([name, entity]) => {
		const nextEntity = next.entities[name]
		return nextEntity !== entity && (!nextEntity || Object.keys(entity.fields).some(field => !nextEntity.fields[field]))
	})

const intersectModel = (model: Model.Schema, other: Model.Schema): Model.Schema => ({
	...model,
	entities: Object.fromEntries(
		Object.entries(model.entities)
			.filter(([name]) => other.entities[name])
			.map(([name, entity]) => [
				name,
				{ ...entity, fields: Object.fromEntries(Object.entries(entity.fields).filter(([field]) => other.entities[name].fields[field])) },
			]),
	),
})

/**
 * Adds to the current `admin` the unconditional grants of the target one on what the model has and keeps. A conditional grant would
 * need its variables and predicates to mean the same in both states.
 */
const addAdminRights = (current: Acl.Schema, target: Acl.Schema, lastingModel: Model.Schema): Acl.Schema => {
	const currentAdmin = current.roles[ProjectRole.ADMIN]
	// Normalized, because an `admin` that the target does not define may do everything.
	const targetAdmin = normalizeSchema({ ...emptySchema, model: lastingModel, acl: target }).acl.roles[ProjectRole.ADMIN]
	if (reachesFurther(current, target, currentAdmin, targetAdmin)) {
		return current
	}
	const inherits = [currentAdmin, targetAdmin].some(role => role.inherits && role.inherits.length > 0)

	const entities: Writable<Acl.Permissions> = { ...currentAdmin.entities }
	for (const entity of Object.values(lastingModel.entities)) {
		const granted = targetAdmin.entities[entity.name]?.operations ?? {}
		const { predicates, operations }: Acl.EntityPermissions = entities[entity.name] ?? { predicates: {}, operations: {} }

		const customPrimary = granted.customPrimary ?? target.customPrimary ?? false
		const mayAddCreate = !inherits && canCombineCreate(entity.name, customPrimary, current, target)

		const result: Writable<Acl.EntityOperations> = { ...operations }
		for (const operation of mayAddCreate ? ['read', 'create', 'update'] as const : ['read', 'update'] as const) {
			const added = Object.keys(entity.fields).filter(field => granted[operation]?.[field] === true && operations[operation]?.[field] !== true)
			if (added.length > 0 && !granted.noRoot?.includes(operation)) {
				result[operation] = { ...operations[operation], ...Object.fromEntries(added.map(field => [field, true])) }
			}
		}
		if (granted.delete === true && !granted.noRoot?.includes('delete')) {
			result.delete = true
		}
		if (result.create !== operations.create) {
			result.customPrimary = customPrimary
		}
		if (Object.keys(result).length > 0) {
			entities[entity.name] = { predicates, operations: result }
		}
	}
	return { ...current, roles: { ...current.roles, [ProjectRole.ADMIN]: { ...currentAdmin, entities } } }
}

/**
 * Custom primary keys apply to every create of the entity, and are merged over all roles of an identity: allowed when any role states
 * it, the default when none states anything. A create grant of the target must not meet a value that only the current state gives,
 * nor the other way round.
 */
const canCombineCreate = (entity: string, customPrimary: boolean, current: Acl.Schema, target: Acl.Schema): boolean => {
	const getOperations = (acl: Acl.Schema) => Object.values(acl.roles).flatMap(role => role.entities[entity]?.operations ?? [])
	if (!customPrimary) {
		return getOperations(current).every(it => it.customPrimary !== true)
	}
	const isAllowedWithAdmin = (acl: Acl.Schema) =>
		acl.roles[ProjectRole.ADMIN]?.entities[entity]?.operations.customPrimary === true
		|| (acl.customPrimary === true && getOperations(acl).every(it => it.customPrimary === undefined))
	return isAllowedWithAdmin(target)
		&& (isAllowedWithAdmin(current) || getOperations(current).every(it => !it.create && !it.through?.create))
}

/** Whether the grants would also reach an identity or a stage for which the target does not give them. */
const reachesFurther = (current: Acl.Schema, target: Acl.Schema, currentAdmin: Acl.RolePermissions, targetAdmin: Acl.RolePermissions): boolean => {
	if (currentAdmin.implicit === true && targetAdmin.implicit !== true) {
		return true
	}
	if (targetAdmin.stages !== '*' && deepCompare(currentAdmin.stages, targetAdmin.stages).length > 0) {
		return true
	}
	// Another role that can act as `admin` keeps these in the target, so there it can use the same grants.
	const getLinks = ({ inherits, implicit, stages, tenant, system, content }: Partial<Acl.RolePermissions> = {}) => ({
		inherits,
		implicit,
		stages,
		tenant,
		system,
		content,
	})
	return Object.entries(current.roles).some(([name, role]) =>
		name !== ProjectRole.ADMIN
		&& canReachAdmin(current.roles, name)
		&& deepCompare(getLinks(role), getLinks(target.roles[name])).length > 0
	)
}

/** Whether the role inherits, assumes or manages `admin`, also through other roles. */
const canReachAdmin = (roles: Acl.Roles, name: string, visited: Set<string> = new Set()): boolean => {
	if (name === ProjectRole.ADMIN) {
		return true
	}
	const role = roles[name]
	if (!role || visited.has(name)) {
		return false
	}
	visited.add(name)
	const rules = [role.content?.assumeMembership, ...Object.values(role.tenant ?? {})]
	return role.system?.assumeIdentity === true
		|| rules.includes(true)
		|| [...role.inherits ?? [], ...rules.flatMap(rule => Object.keys(rule || {}))].some(it => canReachAdmin(roles, it, visited))
}
