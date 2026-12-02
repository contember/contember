export class QueryAbortedError extends Error {
	constructor(cause: unknown) {
		super('Query aborted', { cause })
		this.name = 'QueryAbortedError'
	}
}

/**
 * Fans one AbortSignal out to every in-flight query bound to it.
 * The signal gets a single listener: a request may run more concurrent queries than Node 20 allows listeners on one signal without a warning.
 */
export class QueryAbort {
	private readonly listeners = new Set<(error: QueryAbortedError) => void>()

	constructor(private readonly signal: AbortSignal) {
		signal.addEventListener('abort', () => {
			const error = new QueryAbortedError(signal.reason)
			const listeners = [...this.listeners]
			this.listeners.clear()
			listeners.forEach(listener => listener(error))
		}, { once: true })
	}

	check(): void {
		if (this.signal.aborted) {
			throw new QueryAbortedError(this.signal.reason)
		}
	}

	/** Calls the listener once the signal aborts, immediately when it already has. Returns the unsubscribe. */
	onAbort(listener: (error: QueryAbortedError) => void): () => void {
		if (this.signal.aborted) {
			listener(new QueryAbortedError(this.signal.reason))
			return () => {}
		}
		this.listeners.add(listener)
		return () => this.listeners.delete(listener)
	}
}
