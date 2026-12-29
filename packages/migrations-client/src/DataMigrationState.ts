import { Acl, Model, ProjectRole, Schema, Writable } from '@contember/schema'
import { isSchemaStateModification, Migration, SchemaMigrator } from '@contember/schema-migrations'
import { deepCompare, emptySchema, normalizeSchema, restrictSchemaToModel } from '@contember/schema-utils'
import { SchemaState, SchemaStateManager } from './SchemaStateManager.js'

type SchemaMigration = Pick<Migration, 'formatVersion' | 'modifications'>

/** The run would give `admin` rights before their time, and changes also something that decides who has them. */
export class SplitDeployRequiredError extends Error {
	constructor(public readonly settings: readonly string[]) {
		const listed = settings.slice(0, 5).join(', ') + (settings.length > 5 ? ` and ${settings.length - 5} more` : '')
		super(
			'A data migration of this run needs rights that the new schema state gives to "admin", but the run also changes other settings of the ACL: '
				+ `${listed}. Nothing was executed. Split the deploy in two: first the model and the state/ files, then the data migration.`,
		)
	}
}

/**
 * Follows the schema on the server through pending migrations, and gives the schema state for the time a data migration factory runs.
 *
 * Everything stays as it is on the server until the last migrations, without what names a removed entity or field. The target state
 * would come too early: its rights may rely on data that the factory only prepares, its validation may refuse what it writes.
 * Factories work as `admin`, so only that role also gets what it needs for them. When that would not be safe, the run is refused.
 */
export class DataMigrationStateResolver {
	private schema: Schema
	private readonly serverAcl: Acl.Schema

	constructor(
		private readonly schemaMigrator: SchemaMigrator,
		serverSchema: Schema,
		/** On a replay of the whole history, validation, actions and settings are those of its time. Rights come only at the end. */
		private readonly isReplay: boolean,
	) {
		this.schema = serverSchema
		this.serverAcl = serverSchema.acl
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
			this.schema = { ...this.schema, acl: denyRefreshOfNewViews(this.schema.acl, previous.model, next.model) }
		}
	}

	/** What the server has now, restricted to the model that the applied migrations lead to. */
	public getCurrentState(): SchemaState {
		return SchemaStateManager.schemaStateFromSchema(restrictSchemaToModel(this.schema))
	}

	/** The current state with the rights that a factory followed by `remaining` needs. Throws {@link SplitDeployRequiredError}. */
	public getFactoryState(target: SchemaState, remaining: readonly SchemaMigration[]): SchemaState {
		const state = this.getCurrentState()
		// Without a definition, `admin` may do everything.
		const lastingModel = state.acl.roles[ProjectRole.ADMIN] ? this.resolveLastingModel(remaining) : null
		return lastingModel ? { ...state, acl: addAdminRights({ server: this.serverAcl, current: state.acl, target: target.acl, lastingModel }) } : state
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

/** `content.refreshMaterializedView` of a role holds for every view that no role of the identity denies, so also for a new one. */
const denyRefreshOfNewViews = (acl: Acl.Schema, previous: Model.Schema, next: Model.Schema): Acl.Schema => {
	const newViews = Object.values(next.entities).filter(it => it.view?.materialized && !previous.entities[it.name]?.view?.materialized)
	if (newViews.length === 0) {
		return acl
	}
	const denyIn = ({ predicates, operations }: Acl.EntityPermissions = { predicates: {}, operations: {} }): Acl.EntityPermissions => ({
		predicates,
		operations: { ...operations, refreshMaterializedView: false },
	})
	return {
		...acl,
		roles: Object.fromEntries(
			Object.entries(acl.roles).map(([name, role]) => [
				name,
				{ ...role, entities: { ...role.entities, ...Object.fromEntries(newViews.map(it => [it.name, denyIn(role.entities[it.name])])) } },
			]),
		),
	}
}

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
 * Adds to the current `admin` its own unconditional grants of the target on what the model has and keeps. Any other grant could mean
 * something else in the current state.
 *
 * The grants apply to whoever acts as `admin`. So everything that decides who that is, on which stages and with which primary keys has
 * to be the same in both states; it is compared, not evaluated.
 */
const addAdminRights = ({ server, current, target, lastingModel }: {
	server: Acl.Schema
	current: Acl.Schema
	target: Acl.Schema
	lastingModel: Model.Schema
}): Acl.Schema => {
	const currentAdmin = current.roles[ProjectRole.ADMIN]
	// Normalized, because an `admin` that the target does not define may do everything.
	const targetAdmin = normalizeSchema({ ...emptySchema, model: lastingModel, acl: target }).acl.roles[ProjectRole.ADMIN]

	const entities: Writable<Acl.Permissions> = { ...currentAdmin.entities }
	const customPrimaryConflicts: string[] = []
	let isExtended = false
	for (const entity of Object.values(lastingModel.entities)) {
		const granted = targetAdmin.entities[entity.name]?.operations ?? {}
		const { predicates, operations }: Acl.EntityPermissions = entities[entity.name] ?? { predicates: {}, operations: {} }
		const added: Writable<Acl.EntityOperations> = {}
		for (const operation of ['read', 'create', 'update'] as const) {
			const fields = Object.keys(entity.fields).filter(field => granted[operation]?.[field] === true && operations[operation]?.[field] !== true)
			if (fields.length > 0 && !granted.noRoot?.includes(operation)) {
				added[operation] = { ...operations[operation], ...Object.fromEntries(fields.map(field => [field, true])) }
			}
		}
		if (granted.delete === true && operations.delete !== true && !granted.noRoot?.includes('delete')) {
			added.delete = true
		}
		if (Object.keys(added).length === 0) {
			continue
		}
		if (added.create) {
			customPrimaryConflicts.push(...findCustomPrimaryConflicts(entity.name, current, target))
			if (granted.customPrimary !== undefined) {
				added.customPrimary = granted.customPrimary
			}
		}
		isExtended = true
		entities[entity.name] = { predicates, operations: { ...operations, ...added } }
	}
	if (!isExtended) {
		return current
	}
	// The current ACL can differ from the one on the server: a role loses its settings with the entity of its variable.
	const settings = [...new Set([...findChangedSettings(server, target), ...findChangedSettings(server, current)]), ...customPrimaryConflicts]
	if (settings.length > 0) {
		throw new SplitDeployRequiredError(settings)
	}
	return { ...current, roles: { ...current.roles, [ProjectRole.ADMIN]: { ...currentAdmin, entities } } }
}

/** Everything in the ACL that differs, except the rights to entities. */
const findChangedSettings = (current: Acl.Schema, target: Acl.Schema): string[] => {
	const { roles: currentRoles, ...currentSettings } = current
	const { roles: targetRoles, ...targetSettings } = target
	return [
		...findChangedKeys(currentSettings, targetSettings),
		...[...new Set([...Object.keys(currentRoles), ...Object.keys(targetRoles)])].flatMap(name => {
			const currentRole = currentRoles[name]
			const targetRole = targetRoles[name]
			if (!currentRole || !targetRole) {
				return [`roles.${name}`]
			}
			const { entities: _current, ...currentRest } = currentRole
			const { entities: _target, ...targetRest } = targetRole
			return findChangedKeys(currentRest, targetRest).map(key => `roles.${name}.${key}`)
		}),
	]
}

const findChangedKeys = (current: Record<string, unknown>, target: Record<string, unknown>): string[] =>
	[...new Set([...Object.keys(current), ...Object.keys(target)])].filter(key => deepCompare(current[key], target[key]).length > 0)

/**
 * Custom primary keys apply to every create of the entity and are merged over all roles of an identity. A create right may come early
 * only when `admin` alone decides on them, with the same value in both states or for an entity that no current role names.
 */
const findCustomPrimaryConflicts = (entity: string, current: Acl.Schema, target: Acl.Schema): string[] => {
	const getSettingName = (role: string) => `roles.${role}.entities.${entity}.operations.customPrimary`
	const isAllowedToAdmin = (acl: Acl.Schema) => acl.roles[ProjectRole.ADMIN]?.entities[entity]?.operations.customPrimary ?? acl.customPrimary ?? false
	const isNamed = Object.values(current.roles).some(role => role.entities[entity])
	return [
		...new Set([
			...isNamed && isAllowedToAdmin(current) !== isAllowedToAdmin(target) ? [getSettingName(ProjectRole.ADMIN)] : [],
			...[current, target].flatMap(acl =>
				Object.entries(acl.roles)
					.filter(([name, role]) => name !== ProjectRole.ADMIN && role.entities[entity]?.operations.customPrimary !== undefined)
					.map(([name]) => getSettingName(name))
			),
		]),
	]
}
