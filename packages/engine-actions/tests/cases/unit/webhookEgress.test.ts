import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import http from 'node:http'
import { createEgressGuard, EgressConfig } from '@contember/engine-common'
import { Client, Connection, EventManager } from '@contember/database'
import { ContentSchemaResolver } from '@contember/engine-http'
import { DatabaseContextFactory } from '@contember/engine-system-api'
import { createLogger, TestLoggerHandler } from '@contember/logger'
import { Actions } from '@contember/schema'
import { emptySchema } from '@contember/schema-utils'
import { EventDispatcher } from '../../../src/dispatch/EventDispatcher'
import { EventsRepository } from '../../../src/dispatch/EventsRepository'
import { TargetHandlerResolver } from '../../../src/dispatch/TargetHandlerResolver'
import { EventRow, HandledEvent } from '../../../src/dispatch/types'
import { createWebhookFetcher } from '../../../src/dispatch/WebhookFetcher'
import { WebhookTargetHandler } from '../../../src/dispatch/WebhookTargetHandler'
import { VariablesManager, VariablesMap } from '../../../src/model/VariablesManager'
import { testUuid } from '../../src/uuid'

const event: EventRow = {
	created_at: new Date('2024-06-20T12:00:00Z'),
	id: testUuid(1),
	trigger: 'test',
	target: 'local_target',
	last_state_change: new Date('2024-06-20T12:00:00Z'),
	log: [],
	num_retries: 0,
	resolved_at: null,
	transaction_id: testUuid(2),
	stage_id: testUuid(3),
	visible_at: new Date('2024-06-20T12:00:00Z'),
	payload: { trigger: 'test', operation: 'create', entity: 'Article', id: testUuid(4), values: {} },
	priority: 1,
	schema_id: 1,
	state: 'created',
}

class StubEventsRepository extends EventsRepository {
	public persisted: HandledEvent[] = []

	constructor(private readonly target: Actions.WebhookTarget) {
		super()
	}

	override async fetchBatch() {
		return { ok: true as const, target: this.target, events: [event] }
	}

	override async persistProcessed(db: Client, handled: HandledEvent[]): Promise<[number, number]> {
		this.persisted = handled
		return [handled.filter(it => it.result.ok).length, handled.filter(it => !it.result.ok).length]
	}
}

class NoVariablesManager extends VariablesManager {
	override async fetchVariables(): Promise<VariablesMap> {
		return {}
	}
}

type Interface<T> = { [P in keyof T]: T[P] }
const createMock = <T>(members: Interface<T>): T => members
const contentSchemaResolver = createMock<ContentSchemaResolver>({
	clearCache: () => {},
	getSchema: async () => ({ schema: emptySchema, meta: {} }),
})

const noQuery = async () => {
	throw new Error('no query is expected in this test')
}
const connection: Connection.ConnectionLike = { eventManager: new EventManager(null), query: noQuery, scope: noQuery, transaction: noQuery }

describe('webhook delivery and the egress guard', () => {
	let server: http.Server
	let port: number
	let received: string[] = []
	// The test preload replaces the global `fetch` with a DOM one; the engine runs with the runtime's own.
	let preloadFetch: typeof fetch

	beforeAll(async () => {
		preloadFetch = globalThis.fetch
		globalThis.fetch = Bun.fetch
		server = http.createServer((req, res) => {
			received.push(req.url ?? '')
			req.resume()
			if (req.url === '/redirect') {
				res.writeHead(307, { location: `http://127.0.0.1:${port}/redirected` }).end()
			} else {
				res.writeHead(200).end()
			}
		})
		// All interfaces: `localhost` may resolve to ::1 first.
		await new Promise<void>(resolve => server.listen(0, resolve))
		const address = server.address()
		if (address === null || typeof address === 'string') {
			throw new Error('expected a TCP address')
		}
		port = address.port
	})

	afterAll(() => {
		globalThis.fetch = preloadFetch
		server.close()
	})

	/** One webhook through the dispatcher, as the worker and `processBatch` send it. */
	const deliver = async (config: EgressConfig | undefined, url: string) => {
		received = []
		const guardLog = new TestLoggerHandler()
		const batchLog = new TestLoggerHandler()
		const repository = new StubEventsRepository({ name: 'local_target', type: 'webhook', url })
		const handler = new WebhookTargetHandler(createWebhookFetcher(createEgressGuard(config, createLogger(guardLog))))
		const dispatcher = new EventDispatcher(repository, new NoVariablesManager(), new TargetHandlerResolver(handler))
		await dispatcher.processBatch({
			db: new DatabaseContextFactory('system', { uuid: () => testUuid(1) }).create(connection),
			contentSchemaResolver,
			logger: createLogger(batchLog),
			project: { slug: 'blog' },
		})
		const refusals = batchLog.messages.filter(it => it.message === 'Egress guard refused a request')
		expect(guardLog.messages).toEqual([])
		return { result: repository.persisted[0].result, refusals }
	}

	test('without the guard (the default), local http webhooks and redirects are delivered', async () => {
		for (const config of [undefined, {}, { guard: false }]) {
			const { result, refusals } = await deliver(config, `http://127.0.0.1:${port}/redirect`)
			expect(result).toMatchObject({ ok: true, code: 200 })
			expect(received).toEqual(['/redirect', '/redirected'])
			expect(refusals).toEqual([])
		}
	})

	test.each([
		['a loopback address', (port: number) => `http://127.0.0.1:${port}/hook`, '127.0.0.1', 'loopback'],
		['a private address', () => 'http://10.0.0.1/hook', '10.0.0.1', 'private'],
		['a host name resolving to a non-public address', (port: number) => `http://localhost:${port}/hook`, 'localhost', 'loopback'],
	])('with the guard, a webhook to %s fails as a delivery error and is logged once', async (_, url, host, addressClass) => {
		const { result, refusals } = await deliver({ guard: true, allowHttp: true }, url(port))
		expect(result.ok).toBe(false)
		expect(result.errorMessage).toContain(`${host} resolves to the non-public address`)
		expect(received).toEqual([])
		expect(refusals).toHaveLength(1)
		expect(refusals[0].loggerAttributes.project).toBe('blog')
		expect(refusals[0].ownAttributes).toMatchObject({ purpose: 'webhook', reason: 'private-address', host, addressClass })
	})

	test('with the guard, a redirect to a non-public address is refused', async () => {
		const { result, refusals } = await deliver({ guard: true, allowHttp: true, allowlist: ['localhost'] }, `http://localhost:${port}/redirect`)
		expect(result.ok).toBe(false)
		expect(result.errorMessage).toContain('127.0.0.1 resolves to the non-public address')
		expect(received).toEqual(['/redirect'])
		expect(refusals).toHaveLength(1)
	})

	test('with the guard, an http webhook is refused unless http is allowed', async () => {
		const { result, refusals } = await deliver({ guard: true, allowlist: ['localhost'] }, `http://localhost:${port}/hook`)
		expect(result.ok).toBe(false)
		expect(result.errorMessage).toContain('Only https:// URLs are allowed')
		expect(refusals.map(it => it.ownAttributes.reason)).toEqual(['scheme'])
	})

	test('with the guard, an allow-listed internal host is delivered', async () => {
		const { result, refusals } = await deliver({ guard: true, allowHttp: true, allowlist: ['localhost'] }, `http://localhost:${port}/hook`)
		expect(result.ok).toBe(true)
		expect(received).toEqual(['/hook'])
		expect(refusals).toEqual([])
	})
})
