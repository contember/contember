import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import http from 'node:http'
import { createEgressGuard, EgressError, EgressFetch } from '@contember/engine-common'
import { createLogger, Logger, TestLoggerHandler } from '@contember/logger'
import { createMailer, Mailer, MailMessage, SentInfo, WebhookMailer } from '../../../src/utils/Mailer.js'

const message: MailMessage = { to: 'john@example.com', subject: 'Password reset', html: '<p>Reset</p>' }

// A refusal resolves like any failed delivery, so a caller cannot tell it from a sent mail.
const expectRefused = (result: SentInfo) => {
	expect(result.error).toBeInstanceOf(EgressError)
	expect(result.error.message).toContain('non-public address')
}

// The engine sends mail inside a request-scoped logger, which a failed delivery is logged on.
const send = (logger: Logger, mailer: Mailer): Promise<SentInfo> => logger.scope(() => mailer.send(message))

const loggedText = (handler: TestLoggerHandler): string => JSON.stringify(handler.messages.map(it => [it.message, it.ownAttributes, it.error]))

const startServer = async (handler: (req: http.IncomingMessage, res: http.ServerResponse) => void) => {
	const received: string[] = []
	const server = http.createServer((req, res) => {
		let body = ''
		req.on('data', chunk => (body += chunk))
		req.on('end', () => {
			received.push(body)
			handler(req, res)
		})
	})
	// All interfaces: `localhost` may resolve to ::1 first.
	await new Promise<void>(resolve => server.listen(0, resolve))
	const address = server.address()
	if (address === null || typeof address === 'string') {
		throw new Error('expected a TCP address')
	}
	return { server, port: address.port, received }
}

describe('webhook mailer and the egress guard', () => {
	let target: Awaited<ReturnType<typeof startServer>>
	let redirector: Awaited<ReturnType<typeof startServer>>
	// The test preload replaces the global `fetch` with a DOM one; the engine runs with the runtime's own.
	let preloadFetch: typeof fetch

	beforeAll(async () => {
		preloadFetch = globalThis.fetch
		globalThis.fetch = Bun.fetch
		target = await startServer((req, res) => res.writeHead(200).end())
		redirector = await startServer((req, res) => res.writeHead(307, { location: `http://127.0.0.1:${target.port}/send` }).end())
	})

	afterAll(() => {
		globalThis.fetch = preloadFetch
		target.server.close()
		redirector.server.close()
	})

	test('without the guard (the default), a local webhook mailer delivers', async () => {
		const before = target.received.length
		const result = await createMailer({ webhook: `http://127.0.0.1:${target.port}/send` }, null).send(message)
		expect(result).toEqual({})
		expect(target.received.length).toBe(before + 1)
	})

	const secretUrl = 'https://user:s3cret@mail.example.com/send?key=webhook-secret'
	// Runtime error shapes: Bun keeps the URL in `path`; Node puts the code on `cause` and, for a bad URL, the URL in the message.
	const runtimeFailures: [string, () => Error, Record<string, unknown>][] = [
		[
			'Bun',
			() => Object.assign(new TypeError('Unable to connect. Is the computer able to access the url?'), { code: 'ECONNREFUSED', path: secretUrl }),
			{
				name: 'TypeError',
				code: 'ECONNREFUSED',
			},
		],
		['Node', () => new TypeError('fetch failed', { cause: Object.assign(new Error(`connect ECONNREFUSED ${secretUrl}`), { code: 'ECONNREFUSED' }) }), {
			name: 'TypeError',
			causeCode: 'ECONNREFUSED',
		}],
		['Node, a URL with credentials', () => new TypeError(`Request cannot be constructed from a URL that includes credentials: ${secretUrl}`), {
			name: 'TypeError',
		}],
	]
	test.each(runtimeFailures)(
		'a network failure (%s) resolves with an error and logs no part of the webhook URL but its host',
		async (_runtime, createError, logged) => {
			const handler = new TestLoggerHandler()
			const mailer = new WebhookMailer(() => Promise.reject(createError()), 'engine@example.com', secretUrl)
			const result = await send(createLogger(handler), mailer)
			expect(result.error).toBeInstanceOf(TypeError)
			expect(handler.messages).toHaveLength(1)
			expect(handler.messages[0].message).toBe('Mail sending failed')
			expect(handler.messages[0].ownAttributes.webhookHost).toBe('mail.example.com')
			expect(handler.messages[0].error).toEqual(logged)
			expect(loggedText(handler)).not.toMatch(/webhook-secret|s3cret|\/send/)
		},
	)

	test('with the guard, a webhook mailer at a non-public address is refused before connecting', async () => {
		const before = target.received.length
		const logged = new TestLoggerHandler()
		const logger = createLogger(logged)
		const guard = createEgressGuard({ guard: true, allowHttp: true }, logger)
		expectRefused(await send(logger, createMailer({ webhook: `http://127.0.0.1:${target.port}/send` }, guard)))
		expectRefused(await send(logger, createMailer({ webhook: 'http://169.254.169.254/send' }, guard)))
		expectRefused(await send(logger, createMailer({ webhook: 'http://10.0.0.1/send?key=webhook-secret' }, guard)))
		expect(target.received.length).toBe(before)
		expect(logged.messages.filter(it => it.ownAttributes.purpose === 'mailer').map(it => [it.ownAttributes.reason, it.ownAttributes.host])).toEqual([
			['private-address', '127.0.0.1'],
			['metadata-address', '169.254.169.254'],
			['private-address', '10.0.0.1'],
		])
		expect(logged.messages.filter(it => it.message.startsWith('Mail sending failed'))).toHaveLength(3)
		expect(loggedText(logged)).not.toContain('webhook-secret')
	})

	test('with the guard, a host name resolving to a non-public address is refused before connecting', async () => {
		const before = target.received.length
		const guard = createEgressGuard({ guard: true, allowHttp: true }, createLogger(new TestLoggerHandler()))
		expectRefused(await send(createLogger(new TestLoggerHandler()), createMailer({ webhook: `http://localhost:${target.port}/send` }, guard)))
		expect(target.received.length).toBe(before)
	})

	test('with the guard, a redirect to a non-public address is refused', async () => {
		const before = target.received.length
		const guard = createEgressGuard({ guard: true, allowHttp: true, allowlist: ['localhost'] }, createLogger(new TestLoggerHandler()))
		expectRefused(await send(createLogger(new TestLoggerHandler()), createMailer({ webhook: `http://localhost:${redirector.port}/send` }, guard)))
		expect(redirector.received.length).toBeGreaterThan(0)
		expect(target.received.length).toBe(before)
	})

	test('with the guard, an allowed host receives the mail', async () => {
		const before = target.received.length
		const guard = createEgressGuard({ guard: true, allowHttp: true, allowlist: ['127.0.0.1'] }, createLogger(new TestLoggerHandler()))
		const result = await createMailer({ webhook: { url: `http://127.0.0.1:${target.port}/send` }, from: 'engine@example.com' }, guard).send(message)
		expect(result).toEqual({})
		expect(target.received.length).toBe(before + 1)
		expect(JSON.parse(target.received[target.received.length - 1])).toEqual({ ...message, from: 'engine@example.com' })
	})

	const silentFetches: [string, () => EgressFetch][] = [
		['with the guard', () => {
			const guard = createEgressGuard({ guard: true, allowHttp: true, allowlist: ['127.0.0.1'] }, createLogger(new TestLoggerHandler()))
			if (guard === null) {
				throw new Error('expected an enabled guard')
			}
			return guard.fetchFor('mailer')
		}],
		['without the guard', () => fetch],
	]
	test.each(silentFetches)('%s, a webhook that never answers times out instead of holding the request', async (_name, createFetch) => {
		const silent = await startServer(() => undefined)
		try {
			const mailer = new WebhookMailer(createFetch(), undefined, `http://127.0.0.1:${silent.port}/send`, {}, 100)
			const result = await send(createLogger(new TestLoggerHandler()), mailer)
			expect(result.error.name).toBe('TimeoutError')
		} finally {
			silent.server.closeAllConnections()
			silent.server.close()
		}
	})
})
