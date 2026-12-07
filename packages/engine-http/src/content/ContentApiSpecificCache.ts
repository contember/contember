import { clearTimeout } from 'node:timers'

type Entry<V> = {
	timer?: ReturnType<typeof setTimeout>
	value: V
	size: number
}

type RecencyItem<V> = {
	cacheMapRef: WeakRef<Map<string, Entry<V>>>
	scalarKey: string
}

export class ContentApiSpecificCache<ObjectKey extends object, Value> {
	private cache = new WeakMap<ObjectKey, Map<string, Entry<Value>>>()

	// Only filled when maxSize is set; Map order is recency order, least recently used first.
	private recency = new Map<Entry<Value>, RecencyItem<Value>>()
	private totalSize = 0

	constructor(
		private options: {
			ttlSeconds?: number
			/** Upper bound of the sum of sizeOf over cached values; the least recently used values are evicted above it. */
			maxSize?: number
			sizeOf?: (value: Value) => number
		},
	) {
	}

	public fetch(objectKey: ObjectKey, scalarKey: string, createValue: () => Value): Value {
		let cacheMap = this.cache.get(objectKey)

		if (!cacheMap) {
			cacheMap = new Map()
			this.cache.set(objectKey, cacheMap)
		}

		const cacheValue = cacheMap.get(scalarKey)
		if (cacheValue) {
			clearTimeout(cacheValue.timer)
			cacheValue.timer = this.createTimer(cacheMap, scalarKey, cacheValue)
			const recencyItem = this.recency.get(cacheValue)
			if (recencyItem) {
				this.recency.delete(cacheValue)
				this.recency.set(cacheValue, recencyItem)
			}
			return cacheValue.value
		}

		const value = createValue()
		const entry: Entry<Value> = {
			value,
			size: this.options.maxSize !== undefined ? (this.options.sizeOf?.(value) ?? 1) : 0,
		}
		entry.timer = this.createTimer(cacheMap, scalarKey, entry)
		cacheMap.set(scalarKey, entry)

		if (this.options.maxSize !== undefined) {
			this.recency.set(entry, { cacheMapRef: new WeakRef(cacheMap), scalarKey })
			this.totalSize += entry.size
			this.evictOverMaxSize(this.options.maxSize)
		}

		return value
	}

	private createTimer(cacheMap: Map<string, Entry<Value>>, scalarKey: string, entry: Entry<Value>): ReturnType<typeof setTimeout> | undefined {
		if (!this.options.ttlSeconds) {
			return undefined
		}
		// weak references, so neither the Map nor the value are kept alive by the timer once their ObjectKey is garbage collected
		const cacheMapRef = new WeakRef(cacheMap)
		const entryRef = new WeakRef(entry)
		return setTimeout(() => {
			const expired = entryRef.deref()
			if (!expired) {
				return
			}
			const map = cacheMapRef.deref()
			if (map?.get(scalarKey) === expired) {
				map.delete(scalarKey)
			}
			this.forget(expired)
		}, this.options.ttlSeconds * 1000)
	}

	private evictOverMaxSize(maxSize: number): void {
		// the newest value stays even when it alone is over the limit, otherwise it would be rebuilt on every request
		for (const [oldest, { cacheMapRef, scalarKey }] of this.recency) {
			if (this.totalSize <= maxSize || this.recency.size <= 1) {
				return
			}
			clearTimeout(oldest.timer)
			const map = cacheMapRef.deref()
			if (map?.get(scalarKey) === oldest) {
				map.delete(scalarKey)
			}
			this.forget(oldest)
		}
	}

	private forget(entry: Entry<Value>): void {
		if (this.recency.delete(entry)) {
			this.totalSize -= entry.size
		}
	}
}
