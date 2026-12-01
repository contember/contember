import { Connection } from './Connection.js'
import { RequestMemoryBudget } from './RequestMemoryBudget.js'
import { QueryAbort } from './QueryAbort.js'

class EventManager {
	/** Every query bound to a budget is refused once it is exhausted; only queries that also charge it account their rows. */
	public readonly memoryBudget: RequestMemoryBudget | undefined
	public readonly chargesMemoryBudget: boolean
	/** Every query bound to an abort is refused once it aborts, and an in-flight one is cancelled on the server. */
	public readonly queryAbort: QueryAbort | undefined

	private readonly listeners = {
		[EventManager.Event.queryStart]: [] as EventManager.QueryStartCallback[],
		[EventManager.Event.queryEnd]: [] as EventManager.QueryEndCallback[],
		[EventManager.Event.queryError]: [] as EventManager.QueryStartCallback[],
	}

	constructor(
		public readonly parent: EventManager | null = null,
		memoryBudget: RequestMemoryBudget | null | undefined = parent?.memoryBudget,
		chargesMemoryBudget: boolean = parent?.chargesMemoryBudget ?? false,
		queryAbort: QueryAbort | null | undefined = parent?.queryAbort,
	) {
		this.memoryBudget = memoryBudget ?? undefined
		this.chargesMemoryBudget = this.memoryBudget !== undefined && chargesMemoryBudget
		this.queryAbort = queryAbort ?? undefined
	}

	/** Refuses a query of an exhausted budget or an aborted request; the budget goes first. */
	checkInterrupted(): void {
		this.memoryBudget?.check()
		this.queryAbort?.check()
	}

	on<Event extends keyof EventManager.ListenerTypes>(event: Event, cb: EventManager.ListenerTypes[Event]): void {
		;(this.listeners[event] as EventManager.ListenerTypes[Event][]).push(cb)
	}

	fire<Event extends EventManager.Event>(event: Event, ...params: Parameters<EventManager.ListenerTypes[Event]>): void {
		;(this.listeners[event] as EventManager.ListenerTypes[Event][]).forEach((cb: EventManager.ListenerTypes[Event]) => cb(...(params as [any, any])))
		if (this.parent) {
			this.parent.fire(event, ...params)
		}
	}

	removeListener<Event extends EventManager.Event>(
		event: EventManager.Event,
		cb: EventManager.ListenerTypes[Event],
	): void {
		this.listeners[event] = (this.listeners[event] as EventManager.ListenerTypes[Event][]).filter(it => it !== cb) as any[]
	}
}

namespace EventManager {
	export enum Event {
		queryStart = 'queryStart',
		queryEnd = 'queryEnd',
		queryError = 'queryError',
	}

	export type QueryStartCallback = (query: Connection.Query) => void
	export type QueryEndCallback = (query: Connection.Query, result: Connection.Result) => void
	export type QueryErrorCallback = (query: Connection.Query, error: Error) => void

	export interface ListenerTypes {
		[EventManager.Event.queryStart]: QueryStartCallback
		[EventManager.Event.queryEnd]: QueryEndCallback
		[EventManager.Event.queryError]: QueryErrorCallback
	}

	export type ListenersList = { [T in keyof ListenerTypes]: ListenerTypes[T][] }
}

export { EventManager }
