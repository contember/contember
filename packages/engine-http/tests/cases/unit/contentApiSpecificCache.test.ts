import { describe, expect, test } from 'bun:test'
import { ContentApiSpecificCache } from '../../../src/content/ContentApiSpecificCache'

type Value = { name: string; size: number }

const createCache = (options: { maxSize?: number; ttlSeconds?: number } = {}) => {
	const created: string[] = []
	const cache = new ContentApiSpecificCache<object, Value>({ ...options, sizeOf: it => it.size })
	const fetch = (key: object, name: string, size = 1) =>
		cache.fetch(key, name, () => {
			created.push(name)
			return { name, size }
		})
	return { fetch, created }
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

describe('content api specific cache size bound', () => {
	test('evicts the least recently used values once the sum of sizes is over maxSize', () => {
		const { fetch, created } = createCache({ maxSize: 10 })
		const schemaA = {}
		const schemaB = {}

		fetch(schemaA, 'admin', 4)
		fetch(schemaB, 'admin', 4)
		fetch(schemaA, 'admin', 4) // a hit makes schemaA's value the most recently used
		fetch(schemaB, 'editor', 4) // 12 > 10: schemaB/admin is the least recently used

		fetch(schemaA, 'admin', 4)
		fetch(schemaB, 'editor', 4)
		expect(created).toEqual(['admin', 'admin', 'editor'])

		fetch(schemaB, 'admin', 4)
		expect(created).toEqual(['admin', 'admin', 'editor', 'admin'])
	})

	test('keeps a value larger than maxSize until another value replaces it', () => {
		const { fetch, created } = createCache({ maxSize: 10 })
		const schema = {}

		fetch(schema, 'small', 2)
		fetch(schema, 'huge', 50)
		fetch(schema, 'huge', 50)
		expect(created).toEqual(['small', 'huge'])

		fetch(schema, 'small', 2)
		fetch(schema, 'huge', 50)
		expect(created).toEqual(['small', 'huge', 'small', 'huge'])
	})

	test('without maxSize nothing is evicted by size', () => {
		const { fetch, created } = createCache()
		const schema = {}
		for (let i = 0; i < 100; i++) {
			fetch(schema, `role${i}`, 1_000)
		}
		fetch(schema, 'role0', 1_000)
		expect(created).toHaveLength(100)
	})

	test('with maxSize set, the TTL still expires values', async () => {
		const { fetch, created } = createCache({ maxSize: 10, ttlSeconds: 0.02 })
		const schema = {}

		fetch(schema, 'admin', 2)
		fetch(schema, 'admin', 2)
		expect(created).toEqual(['admin'])

		await sleep(60)
		fetch(schema, 'admin', 2)
		expect(created).toEqual(['admin', 'admin'])
	})
})
