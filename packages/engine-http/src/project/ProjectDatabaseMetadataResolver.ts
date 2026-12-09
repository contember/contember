import { DatabaseMetadata, DatabaseMetadataResolver } from '@contember/database'
import { DatabaseContext } from '@contember/engine-system-api'
import { Schema } from '@contember/schema'

export class ProjectDatabaseMetadataResolver {
	/** Promises, so the requests that meet a new schema together share one metadata read per stage. */
	private cache: WeakMap<Schema, Map<string, Promise<DatabaseMetadata>>> = new WeakMap()

	constructor(
		private resolver: DatabaseMetadataResolver,
	) {
	}

	async resolveDatabaseMetadata(db: DatabaseContext, schema: Schema, stageSchema: string): Promise<DatabaseMetadata> {
		let schemaCache = this.cache.get(schema)
		if (!schemaCache) {
			schemaCache = new Map()
			this.cache.set(schema, schemaCache)
		}
		const cached = schemaCache.get(stageSchema)
		if (!cached) {
			return await this.read(db, schemaCache, stageSchema)
		}
		try {
			return await cached
		} catch {
			// The read ran on the request that started it, whose failure need not be this one's: the waiting requests share one more read.
			return await (schemaCache.get(stageSchema) ?? this.read(db, schemaCache, stageSchema))
		}
	}

	private read(db: DatabaseContext, schemaCache: Map<string, Promise<DatabaseMetadata>>, stageSchema: string): Promise<DatabaseMetadata> {
		const metadata = this.resolver.resolveMetadata(db.client, stageSchema)
		schemaCache.set(stageSchema, metadata)
		// A failed read is not cached: the next request reads again.
		metadata.catch(() => {
			if (schemaCache.get(stageSchema) === metadata) {
				schemaCache.delete(stageSchema)
			}
		})
		return metadata
	}
}
