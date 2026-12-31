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

	constructor(
		private readonly schemaMigrator: SchemaMigrator,
		private readonly serverSchema: Schema,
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
			this.schema = { ...this.schema, acl: denyRefreshOfNewViews(this.schema.acl, previous.model, next.model) }
		}
	}

	/** What the server has now, restricted to the model that the applied migrations lead to. */
	public getCurrentState(): SchemaState {
		return SchemaStateManager.schemaStateFromSchema(restrictSchemaToModel(this.schema))
	}

	/** What an explicit `admin` may not use yet: entities and fields of this run, and those to which only the target gives it a right. */
	public getLateRights(target: SchemaState): string[] {
		const { model } = this.schema
		return findLateRights({ model, serverModel: this.serverSchema.model, acl: this.getCurrentState().acl, targetAcl: target.acl })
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
