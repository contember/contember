import { DatabaseContext, SchemaMeta, SchemaProvider, SchemaWithMeta } from '@contember/engine-system-api'
import { calculateSchemaChecksum, emptySchema, filterSchemaByStage, normalizeSchema } from '@contember/schema-utils'
import { Schema } from '@contember/schema'
import { ContentApiSpecificCache } from './ContentApiSpecificCache.js'
import { createMemoizer } from '../utils/memoizeObject.js'

const memoizedSchema = createMemoizer(calculateSchemaChecksum)

type SchemaLoad = { key: string; promise: Promise<SchemaWithMeta> }

export class ContentSchemaResolver {
	private baseSchemaCache: SchemaWithMeta | null = null
	/** The schema being loaded, shared by every request that finds the same stored version, so a change is loaded once. */
	private loading: SchemaLoad | null = null

	constructor(private readonly schemaProvider: SchemaProvider) {
	}

	public clearCache() {
		this.baseSchemaCache = null
		this.loading = null
	}

	public async getSchema({ db, stage, normalize }: {
		db: DatabaseContext
		normalize?: boolean
		stage?: string
	}): Promise<SchemaWithMeta> {
		const base = await this.getBaseSchema(db)
		return {
			schema: getSchema(base.schema, { stage, normalize }),
			meta: base.meta,
		}
	}

	private async getBaseSchema(db: DatabaseContext): Promise<SchemaWithMeta> {
		// Read per request, so a request never gets a schema older than the one stored when it arrived.
		const stored = await this.schemaProvider.fetchMeta({ db })
		const cached = this.baseSchemaCache
		if (!stored) {
			return cached ?? { schema: emptySchema, meta: {} }
		}
		if (cached && isSameVersion(cached.meta, stored)) {
			return cached
		}
		const key = `${stored.checksum}\xff${stored.version}`
		const loading = this.loading
		if (loading && loading.key === key) {
			try {
				return await loading.promise
			} catch {
				// The load ran on the request that started it; that request failing (e.g. its client went away) is not this one's failure.
			}
		}
		return await this.startLoading(key, db)
	}

	private startLoading(key: string, db: DatabaseContext): Promise<SchemaWithMeta> {
		const promise = this.load(db)
		const load = { key, promise }
		this.loading = load
		const clear = () => {
			if (this.loading === load) {
				this.loading = null
			}
		}
		promise.then(clear, clear)
		return promise
	}

	private async load(db: DatabaseContext): Promise<SchemaWithMeta> {
		const { schema, meta } = await this.schemaProvider.fetch({ db, currentSchema: this.baseSchemaCache })
		const loaded = { schema: memoizedSchema(schema), meta }
		this.baseSchemaCache = loaded
		return loaded
	}
}

const isSameVersion = (meta: SchemaWithMeta['meta'], stored: SchemaMeta): boolean =>
	meta.checksum === stored.checksum && meta.version === stored.version

const cache = new ContentApiSpecificCache<Schema, Schema>({})
const getSchema = (schema: Schema, options: { stage?: string; normalize?: boolean }) => {
	const cacheKey = [options.stage, options.normalize].join('\xff')
	return cache.fetch(schema, cacheKey, () => {
		let result = schema
		if (options.normalize) {
			result = normalizeSchema(result)
		}
		if (options.stage) {
			result = filterSchemaByStage(result, options.stage)
		}
		return result
	})
}
