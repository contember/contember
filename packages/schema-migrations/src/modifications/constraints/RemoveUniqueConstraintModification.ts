import { MigrationBuilder } from '@contember/database-migrations'
import { Model, Schema } from '@contember/schema'
import { SchemaUpdater, updateEntity, updateModel } from '../utils/schemaUpdateUtils.js'
import { createModificationType, Differ, ModificationHandler, ModificationHandlerCreateSqlOptions } from '../ModificationHandler.js'
import { deepEqual } from '@contember/utilities'
import { getUniqueConstraintColumns } from './utils.js'
import { wrapIdentifier } from '../../utils/dbHelpers.js'
import { SchemaUpdateError } from '../exceptions.js'

export class RemoveUniqueConstraintModificationHandler implements ModificationHandler<RemoveUniqueConstraintModificationData> {
	constructor(private readonly data: RemoveUniqueConstraintModificationData, private readonly schema: Schema) {
	}

	public createSql(builder: MigrationBuilder, { databaseMetadata, invalidateDatabaseMetadata }: ModificationHandlerCreateSqlOptions): void {
		const entity = this.schema.model.entities[this.data.entityName]
		const unique = this.getUnique()

		const shouldExecuteSql = !entity.view
			|| (unique.index && entity.view.materialized)

		if (!shouldExecuteSql) {
			return
		}

		const columns = getUniqueConstraintColumns({
			entity,
			fields: unique.fields,
			model: this.schema.model,
		})

		if (unique.index) {
			const indexNames = databaseMetadata.indexes.filter({
				tableName: entity.tableName,
				columnNames: columns,
				unique: true,
			}).getNames()

			for (const name of indexNames) {
				builder.sql(`DROP INDEX ${wrapIdentifier(name)}`)
			}
		} else {
			const constraintNames = databaseMetadata.uniqueConstraints.filter({
				tableName: entity.tableName,
				columnNames: columns,
			}).getNames()

			for (const name of constraintNames) {
				builder.sql(`ALTER TABLE ${wrapIdentifier(entity.tableName)} DROP CONSTRAINT ${wrapIdentifier(name)}`)
			}
		}

		invalidateDatabaseMetadata()
	}

	public getSchemaUpdater(): SchemaUpdater {
		const thisUnique = this.getUnique()
		return updateModel(
			updateEntity(this.data.entityName, ({ entity }) => {
				const unique = entity.unique.filter(it => !deepEqual(it, thisUnique))
				return {
					...entity,
					unique,
				}
			}),
		)
	}

	describe() {
		const unique = this.getUnique()
		return { message: `Remove unique ${unique.index ? 'index' : 'constraint'} (${unique.fields.join(', ')}) on entity ${this.data.entityName}` }
	}

	getUnique(): Model.Unique {
		if ('unique' in this.data) {
			return this.data.unique
		}
		const { entityName } = this.data
		const entity = this.schema.model.entities[entityName]
		if (!entity) {
			throw new SchemaUpdateError(`Entity ${entityName} not found`)
		}
		if ('constraintName' in this.data && this.data.constraintName !== undefined) {
			const { constraintName } = this.data
			const unique = entity.unique.find(it => 'name' in it && it.name === constraintName)
			if (!unique) {
				throw new SchemaUpdateError(`Unique constraint named "${constraintName}" not found on entity ${entityName}`)
			}
			return unique
		}
		const { fields } = this.data
		const unique = entity.unique.find(it => deepEqual(it.fields, fields))
		if (!unique) {
			throw new SchemaUpdateError(`Unique constraint on fields (${fields.join(', ')}) not found on entity ${entityName}`)
		}
		return unique
	}
}

export const removeUniqueConstraintModification = createModificationType({
	id: 'removeUniqueConstraint',
	handler: RemoveUniqueConstraintModificationHandler,
})

export type RemoveUniqueConstraintModificationData =
	| {
		entityName: string
		fields?: never
		constraintName?: never
		unique: Model.Unique
	}
	// deprecated
	| {
		entityName: string
		constraintName: string
		fields?: never
	}
	| {
		entityName: string
		fields: readonly string[]
		constraintName?: never
	}

export class RemoveUniqueConstraintDiffer implements Differ {
	createDiff(originalSchema: Schema, updatedSchema: Schema) {
		return Object.values(originalSchema.model.entities).flatMap(entity =>
			entity.unique
				.filter(it => {
					const updatedEntity = updatedSchema.model.entities[entity.name]
					if (!updatedEntity) {
						return false
					}
					return !updatedEntity.unique.find(uniq => deepEqual(uniq, it))
				})
				.map(unique =>
					removeUniqueConstraintModification.createModification({
						entityName: entity.name,
						unique: unique,
					})
				)
		)
	}
}
