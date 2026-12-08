import { clearTimeout } from 'node:timers'

type RecencyToken<V> = {
	// weak, so the recency order keeps neither the Map nor its ObjectKey alive
	cacheMapRef: WeakRef<Map<string, Entry<V>>>
	scalarKey: string
	// estimated by sizeOf when the entry was stored; 0 without maxSize
	size: number
}

type Entry<V> = {
	timer?: ReturnType<typeof setTimeout>
	value: V
	recency: RecencyToken<V>
}

export class ContentApiSpecificCache<ObjectKey extends object, Value> {
	private cache = new WeakMap<ObjectKey, Map<string, Entry<Value>>>()

	// Least recently used first, tracked only with maxEntries or maxSize: nothing else removes a token whose Map was
	// garbage-collected. With a limit, such a token stays counted (and its size too) until it is evicted as the oldest.
	private recency = new Set<RecencyToken<Value>>()
	private totalSize = 0

	constructor(
		private options: {
			ttlSeconds?: number
			maxEntries?: number
			// in the unit of sizeOf; without sizeOf every entry has size 0
			maxSize?: number
			sizeOf?: (value: Value) => number
		},
	) {
	}

	public fetch(objectKey: ObjectKey, scalarKey: string, createValue: () => Value): Value {
		const entry = this.cache.get(objectKey)?.get(scalarKey)
		if (entry) {
			this.markUsed(entry)
			return entry.value
		}
		return this.set(objectKey, scalarKey, createValue())
	}

	public get(objectKey: ObjectKey, scalarKey: string): Value | undefined {
		const entry = this.cache.get(objectKey)?.get(scalarKey)
		if (!entry) {
			return undefined
		}
		this.markUsed(entry)
		return entry.value
	}

	public set(objectKey: ObjectKey, scalarKey: string, value: Value): Value {
		let cacheMap = this.cache.get(objectKey)
		if (!cacheMap) {
			cacheMap = new Map()
			this.cache.set(objectKey, cacheMap)
		}
		const existing = cacheMap.get(scalarKey)
		if (existing) {
			this.remove(existing.recency)
		}

		const size = this.options.maxSize && this.options.sizeOf ? this.options.sizeOf(value) : 0
		const entry: Entry<Value> = {
			value,
			recency: { cacheMapRef: new WeakRef(cacheMap), scalarKey, size },
		}
		cacheMap.set(scalarKey, entry)
		this.markUsed(entry)
		if (this.isLimited()) {
			this.totalSize += size
		}
		this.evictOverLimit()

		return entry.value
	}

	private markUsed(entry: Entry<Value>): void {
		clearTimeout(entry.timer)
		if (this.options.ttlSeconds) {
			const token = entry.recency
			entry.timer = setTimeout(() => this.remove(token), this.options.ttlSeconds * 1000)
		}
		if (this.isLimited()) {
			this.recency.delete(entry.recency)
			this.recency.add(entry.recency)
		}
	}

	private isLimited(): boolean {
		return !!this.options.maxEntries || !!this.options.maxSize
	}

	private isWithinLimits(): boolean {
		const { maxEntries, maxSize } = this.options
		return (!maxEntries || this.recency.size <= maxEntries) && (!maxSize || this.totalSize <= maxSize)
	}

	// Evicts the least recently used entries until both limits hold, but always keeps the newest one.
	private evictOverLimit(): void {
		for (const token of this.recency) {
			if (this.recency.size <= 1 || this.isWithinLimits()) {
				return
			}
			this.remove(token)
		}
	}

	private remove(token: RecencyToken<Value>): void {
		if (this.recency.delete(token)) {
			// with no entries left, reset so that float rounding of the sizes does not accumulate
			this.totalSize = this.recency.size === 0 ? 0 : this.totalSize - token.size
		}
		const cacheMap = token.cacheMapRef.deref()
		const entry = cacheMap?.get(token.scalarKey)
		if (!cacheMap || entry?.recency !== token) {
			return
		}
		clearTimeout(entry.timer)
		cacheMap.delete(token.scalarKey)
	}
}
