import { Acl, Model, ProjectRole, Schema, Writable } from '@contember/schema'
import { isSchemaStateModification, Migration, SchemaMigrator } from '@contember/schema-migrations'
import { emptySchema, normalizeSchema, restrictSchemaToModel } from '@contember/schema-utils'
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
		// An older engine could store a state of a newer model than the one it had.
		this.schema = restrictSchemaToModel(serverSchema)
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
			if (removesName(previous.model, next.model)) {
				// At once, so that a right to a removed field does not return with a new field of the same name.
				this.schema = restrictSchemaToModel(this.schema)
			}
		}
	}

	public getState(target: SchemaState, remaining: readonly SchemaMigration[]): SchemaState {
		const state = SchemaStateManager.schemaStateFromSchema(this.schema)
		if (!state.acl.roles[ProjectRole.ADMIN]) {
			// Without a definition, `admin` may do everything.
			return state
		}
		return { ...state, acl: addAdminRights(state.acl, target.acl, this.resolveLastingModel(remaining)) }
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

	/** The model without entities and fields that `remaining` remove or replace. */
	private resolveLastingModel(remaining: readonly SchemaMigration[]): Model.Schema {
		let lasting = this.schema.model
		let model = this.schema.model
		for (const { modifications, formatVersion } of remaining) {
			for (const modification of modifications) {
				if (!isSchemaStateModification(modification)) {
					model = this.schemaMigrator.applyModifications({ ...emptySchema, model }, [modification], formatVersion).model
					lasting = intersectModel(lasting, model)
				}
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
	const targetRoles = resolveInheritedRoles(normalizeSchema({ ...emptySchema, model: lastingModel, acl: target }).acl.roles, ProjectRole.ADMIN)
	const [targetAdmin] = targetRoles
	const currentRoles = resolveInheritedRoles(current.roles, ProjectRole.ADMIN)

	const reachesFurther = (currentAdmin.implicit === true && targetAdmin.implicit !== true)
		|| (targetAdmin.stages !== '*' && JSON.stringify(targetAdmin.stages) !== JSON.stringify(currentAdmin.stages))
		|| Object.values(current.roles).some(role => role.inherits?.includes(ProjectRole.ADMIN))
	if (reachesFurther) {
		// The grants would also apply to an identity or a stage for which the target does not give them.
		return current
	}

	const entities: Writable<Acl.Permissions> = { ...currentAdmin.entities }
	for (const entity of Object.values(lastingModel.entities)) {
		const targetOperations = targetRoles.flatMap(role => role.entities[entity.name]?.operations ?? [])
		const currentOperations = currentRoles.flatMap(role => role.entities[entity.name]?.operations ?? [])
		const customPrimary = isCustomPrimaryAllowed(targetOperations, target)
		// It applies to every create of the entity, so grants of two states with a different value cannot be combined.
		const mayAddCreate = customPrimary === isCustomPrimaryAllowed(currentOperations, current)
			|| currentOperations.every(it => it.create === undefined && it.customPrimary === undefined)
		const isGranted = (operation: `${Acl.Operation}`, isTrue: (operations: Acl.EntityOperations) => boolean) =>
			targetOperations.some(it => !it.noRoot?.includes(operation) && isTrue(it))

		const { predicates, operations }: Acl.EntityPermissions = entities[entity.name] ?? { predicates: {}, operations: {} }
		const result: Writable<Acl.EntityOperations> = { ...operations }
		for (const operation of mayAddCreate ? ['read', 'create', 'update'] as const : ['read', 'update'] as const) {
			const added = Object.keys(entity.fields).filter(field =>
				operations[operation]?.[field] !== true && isGranted(operation, it => it[operation]?.[field] === true)
			)
			if (added.length > 0) {
				result[operation] = { ...operations[operation], ...Object.fromEntries(added.map(field => [field, true])) }
			}
		}
		if (isGranted('delete', it => it.delete === true)) {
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

const isCustomPrimaryAllowed = (operations: Acl.EntityOperations[], acl: Acl.Schema): boolean => {
	const stated = operations.flatMap(it => it.customPrimary ?? [])
	return stated.length > 0 ? stated.includes(true) : acl.customPrimary ?? false
}

/** The role first, then all that it inherits. */
const resolveInheritedRoles = (roles: Acl.Roles, name: string, visited: Set<string> = new Set()): Acl.RolePermissions[] => {
	const role = roles[name]
	if (!role || visited.has(name)) {
		return []
	}
	visited.add(name)
	return [role, ...(role.inherits ?? []).flatMap(inherited => resolveInheritedRoles(roles, inherited, visited))]
}
