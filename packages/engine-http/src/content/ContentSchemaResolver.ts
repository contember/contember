import { DatabaseContext, SchemaMeta, SchemaProvider, SchemaWithMeta } from '@contember/engine-system-api'
import { calculateSchemaChecksum, emptySchema, filterSchemaByStage, normalizeSchema } from '@contember/schema-utils'
import { Schema } from '@contember/schema'
import { ContentApiSpecificCache } from './ContentApiSpecificCache.js'
import { createMemoizer } from '../utils/memoizeObject.js'

const memoizedSchema = createMemoizer(calculateSchemaChecksum)

export class ContentSchemaResolver {
	private baseSchemaCache: SchemaWithMeta | null = null
	/** Loads in progress by the stored version they started for, shared by every request that finds that version, so a change is loaded once. */
	private loads = new Map<string, Promise<SchemaWithMeta>>()
	/** Loads are numbered as they start; one started before the cached schema was loaded (or the cache cleared) does not replace it. */
	private startedLoads = 0
	private cachedLoad = 0

	constructor(private readonly schemaProvider: SchemaProvider) {
	}

	public clearCache() {
		this.baseSchemaCache = null
		this.loads.clear()
		this.cachedLoad = this.startedLoads
	}

	public async getSchema({ db, stage, normalize }: {
		db: DatabaseContext
		normalize?: boolean
		stage?: string
	}): Promise<SchemaWithMeta> {
		const base = await this.getBaseSchema(db, false)
		return {
			schema: getSchema(base.schema, { stage, normalize }),
			meta: base.meta,
		}
	}

	/** `retried`: this request already waited for a shared load that failed or returned another version; it does not retry again. */
	private async getBaseSchema(db: DatabaseContext, retried: boolean): Promise<SchemaWithMeta> {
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
		const pending = this.loads.get(key)
		if (!pending) {
			// The request that starts the load takes what its own database holds, even if it changed since the read above.
			return await this.startLoad(key, db)
		}
		let loaded: SchemaWithMeta
		try {
			loaded = await pending
		} catch (error) {
			if (retried) {
				throw error
			}
			// The load ran on the request that started it, whose failure need not be this one's: the waiting requests share one more load.
			return await this.getBaseSchema(db, true)
		}
		if (isSameVersion(loaded.meta, stored)) {
			return loaded
		}
		if (!retried) {
			// The stored version changed during the load, and this request's database (a lagging replica) may not have it yet.
			return await this.getBaseSchema(db, true)
		}
		// It changed again: take the cache if this database has that version by now, otherwise load on this request alone.
		const current = await this.schemaProvider.fetchMeta({ db })
		const latest = this.baseSchemaCache
		return current && latest && isSameVersion(latest.meta, current) ? latest : await this.load(db, ++this.startedLoads)
	}

	private startLoad(key: string, db: DatabaseContext): Promise<SchemaWithMeta> {
		const promise = this.load(db, ++this.startedLoads)
		this.loads.set(key, promise)
		const clear = () => {
			if (this.loads.get(key) === promise) {
				this.loads.delete(key)
			}
		}
		promise.then(clear, clear)
		return promise
	}

	private async load(db: DatabaseContext, loadNumber: number): Promise<SchemaWithMeta> {
		const { schema, meta } = await this.schemaProvider.fetch({ db, currentSchema: this.baseSchemaCache })
		const loaded = { schema: memoizedSchema(schema), meta }
		if (loadNumber > this.cachedLoad) {
			this.baseSchemaCache = loaded
			this.cachedLoad = loadNumber
		}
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
