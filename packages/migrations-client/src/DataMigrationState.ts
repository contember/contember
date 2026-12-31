import { Acl, Model, Schema } from '@contember/schema'
import { isSchemaStateModification, Migration, SchemaMigrator } from '@contember/schema-migrations'
import { emptySchema, restrictSchemaToModel } from '@contember/schema-utils'
import { findLateRights } from './lateRights.js'
import { SchemaState, SchemaStateManager } from './SchemaStateManager.js'

type SchemaMigration = Pick<Migration, 'formatVersion' | 'modifications'>

/**
 * Follows the schema on the server through pending migrations, and gives the schema state for the time a data migration factory runs.
 *
 * Everything stays as it is on the server until the last migrations, without what names a removed entity or field. The target state
 * would come too early: its rights may rely on data that the factory only prepares, its validation may refuse what it writes.
 * No role gets a right in advance, not even the `admin` that factories work as; {@link getLateRights} tells what it lacks.
 */
export class DataMigrationStateResolver {
	private schema: Schema
	/**
	 * On an empty project, validation, actions and settings are those of the time of each migration. Rights come only at the end.
	 * Not after a snapshot or a failed run: what the server has then does not have to be the result of the migrations before.
	 */
	private readonly isReplay: boolean

	constructor(
		private readonly schemaMigrator: SchemaMigrator,
		private readonly serverSchema: Schema,
	) {
		this.schema = serverSchema
		this.isReplay = Object.keys(serverSchema.model.entities).length === 0 && Object.keys(serverSchema.acl.roles).length === 0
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
			if (!this.isReplay) {
				// At once, so that a right to a removed field does not return with a new field of the same name.
				// A replayed history has no rights yet, and its patches need the triggers as they were.
				const keptModel = withoutReplacedFields(previous.model, next.model)
				if (removesName(previous.model, keptModel)) {
					this.schema = { ...restrictSchemaToModel({ ...this.schema, model: keptModel }), model: next.model }
				}
			}
			this.schema = { ...this.schema, acl: denyRefreshOfNewViews(this.schema.acl, previous.model, next.model) }
		}
	}

	/** What the server has now, restricted to the model that the applied migrations lead to. */
	public getCurrentState(): SchemaState {
		const state = SchemaStateManager.schemaStateFromSchema(restrictSchemaToModel(this.schema))
		const { triggers, targets } = state.actions
		// In a history with branches from before schema state mode, a trigger can come after its target was removed.
		const knownTriggers = Object.fromEntries(Object.entries(triggers).filter(([, it]) => targets[it.target]))
		return { ...state, actions: { ...state.actions, triggers: knownTriggers } }
	}

	/** See {@link findLateRights}. Without `finalModel`, when the migrations do not lead to any. */
	public getLateRights(target: SchemaState, finalModel: Model.Schema | undefined): string[] {
		return findLateRights({
			server: this.serverSchema,
			current: { ...this.schema, acl: this.getCurrentState().acl },
			target: { ...emptySchema, model: finalModel ?? this.schema.model, acl: target.acl },
		})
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
}

const removesName = (previous: Model.Schema, next: Model.Schema): boolean =>
	Object.entries(previous.entities).some(([name, entity]) => {
		const nextEntity = next.entities[name]
		return nextEntity !== entity && (!nextEntity || Object.keys(entity.fields).some(field => !nextEntity.fields[field]))
	})

/** Leaves out relations that lead to another entity than before under the same name, as after a conversion to a joining entity. */
const withoutReplacedFields = (previous: Model.Schema, next: Model.Schema): Model.Schema => {
	const isRenamed = (from: string, to: string) => !next.entities[from] && !previous.entities[to]
	return {
		...next,
		entities: Object.fromEntries(
			Object.entries(next.entities).map(([name, entity]) => {
				if (entity === previous.entities[name]) {
					return [name, entity]
				}
				const previousFields = previous.entities[name]?.fields ?? {}
				const fields = Object.entries(entity.fields).filter(([field, definition]) => {
					const from = getTarget(previousFields[field])
					const to = getTarget(definition)
					return from === to || !previousFields[field] || (from !== undefined && to !== undefined && isRenamed(from, to))
				})
				return [name, { ...entity, fields: Object.fromEntries(fields) }]
			}),
		),
	}
}

const getTarget = (field: Model.AnyField | undefined): string | undefined => field && 'target' in field ? field.target : undefined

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
