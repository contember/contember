import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import http from 'node:http'
import { createEgressGuard } from '@contember/engine-common'
import { createLogger, TestLoggerHandler } from '@contember/logger'
import { createMailer, MailMessage } from '../../../src/utils/Mailer.js'

const message: MailMessage = { to: 'john@example.com', subject: 'Password reset', html: '<p>Reset</p>' }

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

	test('with the guard, a webhook mailer at a non-public address is refused before connecting', async () => {
		const before = target.received.length
		const refusals = new TestLoggerHandler()
		const guard = createEgressGuard({ guard: true, allowHttp: true }, createLogger(refusals))
		await expect(createMailer({ webhook: `http://127.0.0.1:${target.port}/send` }, guard).send(message)).rejects.toThrow('non-public address')
		await expect(createMailer({ webhook: 'http://169.254.169.254/send' }, guard).send(message)).rejects.toThrow('non-public address')
		await expect(createMailer({ webhook: 'http://10.0.0.1/send' }, guard).send(message)).rejects.toThrow('non-public address')
		expect(target.received.length).toBe(before)
		expect(refusals.messages.map(it => [it.ownAttributes.purpose, it.ownAttributes.reason, it.ownAttributes.host])).toEqual([
			['mailer', 'private-address', '127.0.0.1'],
			['mailer', 'metadata-address', '169.254.169.254'],
			['mailer', 'private-address', '10.0.0.1'],
		])
	})

	test('with the guard, a host name resolving to a non-public address is refused before connecting', async () => {
		const before = target.received.length
		const guard = createEgressGuard({ guard: true, allowHttp: true }, createLogger(new TestLoggerHandler()))
		await expect(createMailer({ webhook: `http://localhost:${target.port}/send` }, guard).send(message)).rejects.toThrow('non-public address')
		expect(target.received.length).toBe(before)
	})

	test('with the guard, a redirect to a non-public address is refused', async () => {
		const before = target.received.length
		const guard = createEgressGuard({ guard: true, allowHttp: true, allowlist: ['localhost'] }, createLogger(new TestLoggerHandler()))
		await expect(createMailer({ webhook: `http://localhost:${redirector.port}/send` }, guard).send(message)).rejects.toThrow('non-public address')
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
})
