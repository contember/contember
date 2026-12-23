import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import http from 'node:http'
import net from 'node:net'
import { createLogger, TestLoggerHandler, withLogger } from '@contember/logger'
import { EGRESS_REFUSAL_MESSAGE, EgressError, EgressGuard, EgressPolicy } from '../../../src'

const startServer = async (handler: (req: http.IncomingMessage, res: http.ServerResponse) => void) => {
	const server = http.createServer((req, res) => {
		req.resume()
		handler(req, res)
	})
	// All interfaces: `localhost` may resolve to ::1 first.
	await new Promise<void>(resolve => server.listen(0, resolve))
	const address = server.address()
	if (address === null || typeof address === 'string') {
		throw new Error('expected a TCP address')
	}
	return { server, port: address.port }
}

/** Raw responses, since the http server of Bun 1.2 does not send a status above 599. */
const startOddServer = async () => {
	const server = net.createServer(socket => {
		socket.once('data', data => {
			const head = data.toString().startsWith('GET /bad-location') ? '302 Found\r\nLocation: http://[bad' : '700 Odd'
			socket.end(`HTTP/1.1 ${head}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`)
		})
	})
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
	const address = server.address()
	if (address === null || typeof address === 'string') {
		throw new Error('expected a TCP address')
	}
	return { server, port: address.port }
}

describe('egress refusal log', () => {
	let target: Awaited<ReturnType<typeof startServer>>
	let redirector: Awaited<ReturnType<typeof startServer>>
	let oddStatus: Awaited<ReturnType<typeof startOddServer>>

	beforeAll(async () => {
		target = await startServer((req, res) => res.writeHead(200).end())
		redirector = await startServer((req, res) => res.writeHead(307, { location: `http://127.0.0.1:${target.port}/hook?token=secret-token` }).end())
		oddStatus = await startOddServer()
	})

	afterAll(() => {
		target.server.close()
		redirector.server.close()
		oddStatus.server.close()
	})

	const setup = (allowlist: string[] = [], allowHttp = true) => {
		const fallback = new TestLoggerHandler()
		const guard = new EgressGuard(new EgressPolicy({ allowHttp, allowlist }), createLogger(fallback))
		return { guard, fallback }
	}

	test('a host resolving to a non-public address logs one warning on the current logger, with its attributes', async () => {
		const { guard, fallback } = setup()
		const scoped = new TestLoggerHandler()
		const requestLogger = createLogger(scoped).child({ project: 'blog' })

		const promise = withLogger(requestLogger, () => guard.fetchFor('webhook')(`http://localhost:${target.port}/hook?token=secret-token`, {}))

		await expect(promise).rejects.toBeInstanceOf(EgressError)
		expect(fallback.messages).toEqual([])
		expect(scoped.messages).toHaveLength(1)
		const [entry] = scoped.messages
		expect(entry.level.name).toBe('warn')
		expect(entry.message).toBe(EGRESS_REFUSAL_MESSAGE)
		expect(entry.message).toBe('Egress guard refused a request')
		expect(entry.loggerAttributes.project).toBe('blog')
		const { address, ...attributes } = entry.ownAttributes
		expect(['127.0.0.1', '::1']).toContain(address)
		expect(attributes).toEqual({
			purpose: 'webhook',
			reason: 'private-address',
			host: 'localhost',
			addressClass: 'loopback',
			errorMessage: `localhost resolves to the non-public address ${address}`,
		})
		guard.dispose()
	})

	test('without a current logger, the refusal goes to the guard logger', async () => {
		const { guard, fallback } = setup()

		await expect(guard.fetchFor('mailer')('http://169.254.169.254/latest/meta-data', {})).rejects.toBeInstanceOf(EgressError)

		expect(fallback.messages.map(it => [it.level.name, it.message, it.ownAttributes])).toEqual([[
			'warn',
			EGRESS_REFUSAL_MESSAGE,
			{
				purpose: 'mailer',
				reason: 'metadata-address',
				host: '169.254.169.254',
				address: '169.254.169.254',
				addressClass: 'link-local',
				errorMessage: '169.254.169.254 resolves to the non-public address 169.254.169.254',
			},
		]])
		guard.dispose()
	})

	test('a refused redirect hop names the hop host, never its path or query', async () => {
		const { guard, fallback } = setup(['localhost'])

		await expect(guard.fetchFor('oidc')(`http://localhost:${redirector.port}/start`, {})).rejects.toBeInstanceOf(EgressError)

		expect(fallback.messages).toHaveLength(1)
		expect(fallback.messages[0].ownAttributes).toMatchObject({
			purpose: 'oidc',
			reason: 'private-address',
			host: '127.0.0.1',
			addressClass: 'loopback',
		})
		expect(JSON.stringify(fallback.messages)).not.toContain('secret-token')
		expect(JSON.stringify(fallback.messages)).not.toContain('/hook')
		guard.dispose()
	})

	test('a refused scheme and a refused redirect carry their reasons', async () => {
		const strict = setup([], false)
		await expect(strict.guard.fetchFor('webhook')('http://example.com/hook', {})).rejects.toBeInstanceOf(EgressError)
		expect(strict.fallback.messages[0].ownAttributes).toEqual({
			purpose: 'webhook',
			reason: 'scheme',
			host: 'example.com',
			address: undefined,
			addressClass: undefined,
			errorMessage: 'Only https:// URLs are allowed, got http://example.com',
		})
		strict.guard.dispose()

		const { guard, fallback } = setup(['localhost'])
		await expect(guard.fetchFor('webhook')(`http://LocalHost.:${redirector.port}/`, { redirect: 'error' })).rejects.toBeInstanceOf(EgressError)
		expect(fallback.messages[0].ownAttributes).toMatchObject({ reason: 'redirect', host: 'localhost' })
		guard.dispose()
	})

	test('an unparsable redirect names the host that sent it', async () => {
		const { guard, fallback } = setup(['localhost'])

		await expect(guard.fetchFor('webhook')(`http://localhost:${oddStatus.port}/bad-location`, {})).rejects.toBeInstanceOf(EgressError)

		expect(fallback.messages.map(it => it.ownAttributes)).toEqual([{
			purpose: 'webhook',
			reason: 'invalid-url',
			host: 'localhost',
			address: undefined,
			addressClass: undefined,
			errorMessage: 'Invalid URL',
		}])
		guard.dispose()
	})

	test('an unexpected status names the host', async () => {
		const { guard, fallback } = setup(['localhost'])

		await expect(guard.fetchFor('webhook')(`http://localhost:${oddStatus.port}/hook?token=secret-token`, {})).rejects.toBeInstanceOf(EgressError)

		expect(fallback.messages.map(it => it.ownAttributes)).toEqual([{
			purpose: 'webhook',
			reason: 'unexpected-status',
			host: 'localhost',
			address: undefined,
			addressClass: undefined,
			errorMessage: 'Unexpected HTTP status 700',
		}])
		guard.dispose()
	})

	test('an allowed request and a failure that is not a refusal log nothing', async () => {
		const { guard, fallback } = setup(['localhost', '127.0.0.1'])

		const response = await guard.fetchFor('webhook')(`http://localhost:${target.port}/hook`, {})
		expect(response.status).toBe(200)

		// Port 1 (tcpmux) is privileged and never served here, so the connection is refused.
		await expect(guard.fetchFor('webhook')('http://127.0.0.1:1/hook', {})).rejects.not.toBeInstanceOf(EgressError)

		expect(fallback.messages).toEqual([])
		guard.dispose()
	})
})
