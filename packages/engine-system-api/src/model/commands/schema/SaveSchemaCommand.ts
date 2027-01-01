import { ConflictActionType, InsertBuilder } from '@contember/database'
import { Command } from '../Command.js'
import { SchemaWithMeta } from '../../migrations/index.js'

export class SaveSchemaCommand implements Command<void> {
	/**
	 * `hasState`: the schema contains a schema state (`true`) or was built only from migrations (`false`). Without it the stored
	 * value stays, because migrations saved on top of a state do not remove it.
	 */
	constructor(private readonly input: SchemaWithMeta, private readonly hasState?: boolean) {}

	public async execute({ db }: Command.Args): Promise<void> {
		if (!this.input.meta.updatedAt) {
			throw new Error('Cannot persist empty schema')
		}

		await InsertBuilder.create()
			.into('schema')
			.values({
				schema: this.input.schema,
				updated_at: this.input.meta.updatedAt.toISOString(),
				checksum: this.input.meta.checksum,
				version: this.input.meta.version,
				migration_id: this.input.meta.id,
				has_state: this.hasState ?? false,
			})
			.onConflict(ConflictActionType.update, ['id'], {
				schema: expr => expr.select(['excluded', 'schema']),
				updated_at: expr => expr.select(['excluded', 'updated_at']),
				checksum: expr => expr.select(['excluded', 'checksum']),
				version: expr => expr.select(['excluded', 'version']),
				migration_id: expr => expr.select(['excluded', 'migration_id']),
				...(this.hasState === undefined ? {} : { has_state: expr => expr.select(['excluded', 'has_state']) }),
			})
			.execute(db)
	}
}
