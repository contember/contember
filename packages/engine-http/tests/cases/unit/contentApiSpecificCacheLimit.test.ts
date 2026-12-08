import { expect, test } from 'bun:test'
import { ContentApiSpecificCache } from '../../../src/content/ContentApiSpecificCache.js'

const notCalled = (): never => {
	throw new Error('value should be cached')
}

test('maxEntries evicts the least recently used entry', () => {
	const objectKey = {}
	const cache = new ContentApiSpecificCache<object, string>({ maxEntries: 2 })
	cache.fetch(objectKey, 'a', () => 'a1')
	cache.fetch(objectKey, 'b', () => 'b1')
	expect(cache.fetch(objectKey, 'a', notCalled)).toBe('a1')

	cache.fetch(objectKey, 'c', () => 'c1')

	expect(cache.fetch(objectKey, 'a', notCalled)).toBe('a1')
	expect(cache.fetch(objectKey, 'c', notCalled)).toBe('c1')
	expect(cache.fetch(objectKey, 'b', () => 'b2')).toBe('b2')
})

test('maxEntries counts entries of all object keys together', () => {
	const first = {}
	const second = {}
	const cache = new ContentApiSpecificCache<object, string>({ maxEntries: 1 })
	cache.fetch(first, 'a', () => 'first')
	cache.fetch(second, 'a', () => 'second')

	expect(cache.fetch(second, 'a', notCalled)).toBe('second')
	expect(cache.fetch(first, 'a', () => 'first again')).toBe('first again')
})

test('without maxEntries nothing is evicted', () => {
	const objectKey = {}
	const cache = new ContentApiSpecificCache<object, number>({})
	for (let i = 0; i < 1000; i++) {
		cache.fetch(objectKey, String(i), () => i)
	}

	expect(cache.fetch(objectKey, '0', notCalled)).toBe(0)
})

test('without maxEntries the recency order stays empty, so entries of collected object keys leave nothing behind', () => {
	const cache = new ContentApiSpecificCache<object, number>({ ttlSeconds: 60 })
	for (let i = 0; i < 100; i++) {
		cache.fetch({}, 'a', () => i)
	}

	expect(cache['recency'].size).toBe(0)
})

test('an entry expired by ttl frees its slot', async () => {
	const objectKey = {}
	const cache = new ContentApiSpecificCache<object, string>({ maxEntries: 2, ttlSeconds: 0.05 })
	cache.fetch(objectKey, 'a', () => 'a1')
	await new Promise(resolve => setTimeout(resolve, 100))
	cache.fetch(objectKey, 'b', () => 'b1')
	cache.fetch(objectKey, 'c', () => 'c1')

	expect(cache.fetch(objectKey, 'b', notCalled)).toBe('b1')
	expect(cache.fetch(objectKey, 'c', notCalled)).toBe('c1')
	expect(cache.fetch(objectKey, 'a', () => 'a2')).toBe('a2')
})

const sized = (options: { maxSize: number; maxEntries?: number; ttlSeconds?: number }) =>
	new ContentApiSpecificCache<object, { size: number }>({ ...options, sizeOf: value => value.size })

test('maxSize evicts the least recently used entries until the total size fits', () => {
	const objectKey = {}
	const cache = sized({ maxSize: 10 })
	const a = cache.fetch(objectKey, 'a', () => ({ size: 4 }))
	cache.fetch(objectKey, 'b', () => ({ size: 4 }))
	expect(cache.fetch(objectKey, 'a', notCalled)).toBe(a)

	const c = cache.fetch(objectKey, 'c', () => ({ size: 4 }))

	expect(cache.fetch(objectKey, 'a', notCalled)).toBe(a)
	expect(cache.fetch(objectKey, 'c', notCalled)).toBe(c)
	expect(cache.fetch(objectKey, 'b', () => ({ size: 1 })).size).toBe(1)
	expect(cache['totalSize']).toBe(9)
})

test('maxSize keeps the newest entry even when it alone is over the limit', () => {
	const objectKey = {}
	const cache = sized({ maxSize: 10 })
	cache.fetch(objectKey, 'a', () => ({ size: 4 }))
	const big = cache.fetch(objectKey, 'big', () => ({ size: 50 }))

	expect(cache.fetch(objectKey, 'big', notCalled)).toBe(big)
	expect(cache.fetch(objectKey, 'a', () => ({ size: 4 })).size).toBe(4)
	expect(cache.fetch(objectKey, 'big', () => ({ size: 50 }))).not.toBe(big)
})

test('maxSize and maxEntries combine: whichever is exceeded evicts', () => {
	const objectKey = {}
	const cache = sized({ maxSize: 10, maxEntries: 2 })
	cache.fetch(objectKey, 'a', () => ({ size: 1 }))
	cache.fetch(objectKey, 'b', () => ({ size: 1 }))
	cache.fetch(objectKey, 'c', () => ({ size: 1 }))
	// the entry count evicted a; d evicts b by the count and c by the size
	const d = cache.fetch(objectKey, 'd', () => ({ size: 10 }))

	expect(cache.fetch(objectKey, 'd', notCalled)).toBe(d)
	expect([...cache['recency']].map(it => it.scalarKey)).toEqual(['d'])
	expect(cache['totalSize']).toBe(10)
})

test('replacing an entry subtracts the size of the replaced one', () => {
	const objectKey = {}
	const cache = sized({ maxSize: 10 })
	cache.set(objectKey, 'kept', { size: 1 })
	cache.set(objectKey, 'a', { size: 4 })
	cache.set(objectKey, 'a', { size: 6 })

	expect(cache['totalSize']).toBe(7)
})

test('an entry expired by ttl frees its size', async () => {
	const objectKey = {}
	const cache = sized({ maxSize: 10, ttlSeconds: 0.1 })
	cache.fetch(objectKey, 'a', () => ({ size: 4 }))
	await new Promise(resolve => setTimeout(resolve, 60))
	cache.fetch(objectKey, 'b', () => ({ size: 2 }))
	await new Promise(resolve => setTimeout(resolve, 60))

	// a expired, b has not yet
	expect(cache['totalSize']).toBe(2)
	const c = cache.fetch(objectKey, 'c', () => ({ size: 8 }))
	expect(cache.fetch(objectKey, 'c', notCalled)).toBe(c)
	expect(cache['totalSize']).toBe(10)
})

test('without sizeOf, maxSize counts every entry as 0 and evicts nothing', () => {
	const objectKey = {}
	const cache = new ContentApiSpecificCache<object, number>({ maxSize: 1 })
	for (let i = 0; i < 10; i++) {
		cache.fetch(objectKey, String(i), () => i)
	}

	expect(cache.fetch(objectKey, '0', notCalled)).toBe(0)
})
