import { describe, expect, test } from 'bun:test'
import { Connection, createDatabaseMetadata, DatabaseMetadata, DatabaseMetadataResolver, EventManager } from '@contember/database'
import { DatabaseContext, DatabaseContextFactory, SchemaMeta, SchemaProvider, SchemaWithMeta } from '@contember/engine-system-api'
import { c, createSchema } from '@contember/schema-definition'
import { ContentSchemaResolver } from '../../../src/content/ContentSchemaResolver.js'
import { ProjectDatabaseMetadataResolver } from '../../../src/project/ProjectDatabaseMetadataResolver.js'
import { createMock } from '../../utils.js'

namespace V1 {
	export class Article {
		title = c.stringColumn()
	}
}

namespace V2 {
	export class Article {
		title = c.stringColumn()
		lead = c.stringColumn()
	}
}

const createDatabaseContext = (): DatabaseContext => {
	const connection: Connection.ConnectionLike = {
		eventManager: new EventManager(),
		query: () => Promise.reject(new Error('no query is expected in this test')),
		scope: () => Promise.reject(new Error('no query is expected in this test')),
		transaction: () => Promise.reject(new Error('no query is expected in this test')),
	}
	return new DatabaseContextFactory('system', { uuid: () => crypto.randomUUID() }).create(connection)
}

const metaOf = (version: string): SchemaMeta => ({ checksum: `checksum-${version}`, version, updatedAt: new Date(0), id: 1 })

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void }
const defer = <T>(): Deferred<T> => {
	let resolve: (value: T) => void = () => {}
	let reject: (error: unknown) => void = () => {}
	const promise = new Promise<T>((res, rej) => {
		resolve = res
		reject = rej
	})
	return { promise, resolve, reject }
}

/** A stored schema the test changes, per database when a replica lags, and full loads the test answers one by one. */
const createStore = (initial: SchemaWithMeta) => {
	let stored = initial
	const storedOn = new Map<DatabaseContext, SchemaWithMeta>()
	const storedFor = (db: DatabaseContext) => storedOn.get(db) ?? stored
	const loads: (Deferred<SchemaWithMeta> & { db: DatabaseContext })[] = []
	const provider = createMock<SchemaProvider>({
		buildSchemaFromMigrations: () => Promise.reject(new Error('not used')),
		fetchMeta: async ({ db }) => {
			const schema = storedFor(db)
			return schema.meta.version === undefined ? null : schema.meta
		},
		fetch: ({ db }) => {
			const load = { ...defer<SchemaWithMeta>(), db }
			loads.push(load)
			return load.promise
		},
	})
	return {
		provider,
		loads,
		/** Stores a schema; with `db`, only that database sees it. */
		store: (schema: SchemaWithMeta, db?: DatabaseContext) => {
			if (db) {
				storedOn.set(db, schema)
			} else {
				stored = schema
				storedOn.clear()
			}
		},
		/** Answers every pending load with what its database holds now. */
		answerLoads: () => {
			for (const load of loads.splice(0)) {
				load.resolve(storedFor(load.db))
			}
		},
	}
}

const v1: SchemaWithMeta = { schema: createSchema(V1), meta: metaOf('2026-01-01-000000') }
const v2: SchemaWithMeta = { schema: createSchema(V2), meta: metaOf('2026-01-02-000000') }

/** Lets every request reach its await on the load. */
const settle = () => new Promise(resolve => setTimeout(resolve, 0))

describe('content schema after a migration', () => {
	test('requests that meet a new schema together load it once and get the same schema', async () => {
		const { provider, loads, store, answerLoads } = createStore(v1)
		const resolver = new ContentSchemaResolver(provider)
		const db = createDatabaseContext()
		const first = resolver.getSchema({ db })
		await settle()
		answerLoads()
		await first
		store(v2)

		const requests = Array.from({ length: 30 }, () => resolver.getSchema({ db, normalize: true }))
		await settle()
		expect(loads).toHaveLength(1)
		answerLoads()
		const results = await Promise.all(requests)

		expect(new Set(results.map(it => it.schema)).size).toBe(1)
		expect(results[0].meta).toEqual(v2.meta)
		expect(Object.keys(results[0].schema.model.entities.Article.fields)).toContain('lead')
	})

	test('a request that finds a newer schema than the one being loaded does not wait for the older load', async () => {
		const { provider, loads, store, answerLoads } = createStore(v1)
		const resolver = new ContentSchemaResolver(provider)
		const db = createDatabaseContext()
		const older = resolver.getSchema({ db })
		await settle()
		store(v2)

		const newer = resolver.getSchema({ db })
		await settle()
		expect(loads).toHaveLength(2)
		answerLoads()

		expect((await newer).meta).toEqual(v2.meta)
		await older
	})

	test('a failure of the request that started the load is not passed on to the requests waiting for it', async () => {
		const { provider, loads, answerLoads } = createStore(v1)
		const resolver = new ContentSchemaResolver(provider)
		const db = createDatabaseContext()
		const starting = resolver.getSchema({ db })
		const waiting = resolver.getSchema({ db })
		await settle()
		expect(loads).toHaveLength(1)

		loads.splice(0)[0].reject(new Error('The client closed the connection before the response was complete'))
		await expect(starting).rejects.toThrow('The client closed the connection')
		await settle()
		expect(loads).toHaveLength(1)
		answerLoads()

		expect((await waiting).meta).toEqual(v1.meta)
	})

	test('the requests waiting for a load that failed share a single new load', async () => {
		const { provider, loads, answerLoads } = createStore(v1)
		const resolver = new ContentSchemaResolver(provider)
		const db = createDatabaseContext()
		const starting = resolver.getSchema({ db })
		const waiting = Array.from({ length: 10 }, () => resolver.getSchema({ db }))
		await settle()
		loads.splice(0)[0].reject(new Error('canceling statement due to statement timeout'))
		await expect(starting).rejects.toThrow('statement timeout')
		await settle()

		expect(loads).toHaveLength(1)
		answerLoads()
		expect((await Promise.all(waiting)).every(it => it.meta.version === v1.meta.version)).toBe(true)
	})

	test('requests that find different versions (a lagging replica) share one load per version', async () => {
		const { provider, loads, store, answerLoads } = createStore(v2)
		const resolver = new ContentSchemaResolver(provider)
		const primary = createDatabaseContext()
		const replica = createDatabaseContext()
		store(v1, replica)

		const requests = Array.from({ length: 20 }, (_, i) => resolver.getSchema({ db: i % 2 === 0 ? primary : replica }))
		await settle()
		expect(loads).toHaveLength(2)
		answerLoads()

		const versions = (await Promise.all(requests)).map(it => it.meta.version)
		expect(versions).toEqual(Array.from({ length: 20 }, (_, i) => i % 2 === 0 ? v2.meta.version : v1.meta.version))
	})

	test('a request does not get a version its database does not have yet', async () => {
		const { provider, loads, store, answerLoads } = createStore(v1)
		const resolver = new ContentSchemaResolver(provider)
		const primary = createDatabaseContext()
		const replica = createDatabaseContext()
		const starting = resolver.getSchema({ db: primary })
		const onReplica = resolver.getSchema({ db: replica })
		const onPrimary = resolver.getSchema({ db: primary })
		await settle()
		// a migration commits on the primary while the load runs; the replica has not replayed it yet
		store(v2)
		store(v1, replica)
		answerLoads()
		expect((await starting).meta).toEqual(v2.meta)
		await settle()

		expect(loads).toHaveLength(1)
		expect(loads[0].db).toBe(replica)
		answerLoads()
		expect((await onReplica).meta).toEqual(v1.meta)
		expect((await onPrimary).meta).toEqual(v2.meta)
	})

	test('requests that meet a second version change while they retry take the cached schema their database has by then', async () => {
		const { provider, loads, store, answerLoads } = createStore(v1)
		const resolver = new ContentSchemaResolver(provider)
		const primary = createDatabaseContext()
		const replica = createDatabaseContext()
		const starting = resolver.getSchema({ db: primary })
		const onReplica = Array.from({ length: 5 }, () => resolver.getSchema({ db: replica }))
		await settle()
		store(v2)
		store(v1, replica)
		answerLoads()
		await starting
		await settle()
		expect(loads).toHaveLength(1)
		// the replica catches up while the retry runs
		store(v2)
		answerLoads()
		const results = await Promise.all(onReplica)

		expect(loads).toHaveLength(0)
		expect(results.every(it => it.meta.version === v2.meta.version)).toBe(true)
	})

	test('a load that started earlier and finishes later does not replace the newer cached schema', async () => {
		const { provider, loads, store, answerLoads } = createStore(v1)
		const resolver = new ContentSchemaResolver(provider)
		const db = createDatabaseContext()
		const older = resolver.getSchema({ db })
		await settle()
		const [olderLoad] = loads.splice(0)
		store(v2)
		const newer = resolver.getSchema({ db })
		await settle()
		answerLoads()
		await newer
		olderLoad.resolve(v1)
		await older

		expect((await resolver.getSchema({ db })).meta).toEqual(v2.meta)
		expect(loads).toHaveLength(0)
	})

	test('an unchanged schema is not loaded again', async () => {
		const { provider, loads, answerLoads } = createStore(v1)
		const resolver = new ContentSchemaResolver(provider)
		const db = createDatabaseContext()
		const first = resolver.getSchema({ db })
		await settle()
		answerLoads()
		const firstSchema = (await first).schema

		expect((await resolver.getSchema({ db })).schema).toBe(firstSchema)
		expect(loads).toHaveLength(0)
	})
})

describe('database metadata of a new schema', () => {
	const createMetadataResolver = () => {
		const reads: Deferred<DatabaseMetadata>[] = []
		const resolver = createMock<DatabaseMetadataResolver>({
			resolveMetadata: () => {
				const read = defer<DatabaseMetadata>()
				reads.push(read)
				return read.promise
			},
		})
		return { resolver: new ProjectDatabaseMetadataResolver(resolver), reads }
	}
	const metadata = createDatabaseMetadata({ uniqueConstraints: [], foreignKeys: [], indexes: [] })

	test('requests that meet a new schema together read the metadata of a stage once', async () => {
		const { resolver, reads } = createMetadataResolver()
		const db = createDatabaseContext()
		const requests = Array.from({ length: 30 }, () => resolver.resolveDatabaseMetadata(db, v2.schema, 'stage_live'))
		expect(reads).toHaveLength(1)
		reads[0].resolve(metadata)

		const results = await Promise.all(requests)
		expect(results.every(it => it === metadata)).toBe(true)
	})

	test('a failed read is neither passed on to the waiting requests nor cached', async () => {
		const { resolver, reads } = createMetadataResolver()
		const db = createDatabaseContext()
		const starting = resolver.resolveDatabaseMetadata(db, v2.schema, 'stage_live')
		const waiting = resolver.resolveDatabaseMetadata(db, v2.schema, 'stage_live')
		reads.splice(0)[0].reject(new Error('aborted'))

		await expect(starting).rejects.toThrow('aborted')
		await settle()
		expect(reads).toHaveLength(1)
		reads[0].resolve(metadata)
		expect(await waiting).toBe(metadata)
	})

	test('the requests waiting for a read that failed share a single new read', async () => {
		const { resolver, reads } = createMetadataResolver()
		const db = createDatabaseContext()
		const starting = resolver.resolveDatabaseMetadata(db, v2.schema, 'stage_live')
		const waiting = Array.from({ length: 10 }, () => resolver.resolveDatabaseMetadata(db, v2.schema, 'stage_live'))
		reads.splice(0)[0].reject(new Error('canceling statement due to statement timeout'))

		await expect(starting).rejects.toThrow('statement timeout')
		await settle()
		expect(reads).toHaveLength(1)
		reads[0].resolve(metadata)
		expect((await Promise.all(waiting)).every(it => it === metadata)).toBe(true)
	})
})
