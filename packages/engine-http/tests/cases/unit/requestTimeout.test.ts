import { expect, test } from 'bun:test'
import { VerifyResult } from '@contember/engine-tenant-api'
import { createLogger, TestLoggerHandler } from '@contember/logger'
import { connect } from 'node:net'
import { Application, RouteOptions } from '../../../src/application/application.js'
import { Authenticator } from '../../../src/common/Authorizator.js'
import { serverConfigSchema } from '../../../src/config/configSchema.js'
import { ProjectGroupContainer } from '../../../src/projectGroup/ProjectGroupContainer.js'
import { ProjectGroupResolver } from '../../../src/projectGroup/ProjectGroupResolver.js'
import { createMock } from '../../utils.js'

const timeoutMs = 200

const unavailable = (): never => {
	throw new Error('This service is not available in the request timeout test')
}

const createTestApplication = (authenticated: boolean): Application => {
	const logger = createLogger(new TestLoggerHandler())
	const authenticator = createMock<Authenticator>({
		authenticate: async () => authenticated ? new VerifyResult('identity', 'api-key', ['member'], null) : null,
	})
	const projectGroup: ProjectGroupContainer = {
		slug: undefined,
		logger,
		authenticator,
		get projectMembershipResolver() {
			return unavailable()
		},
		get projectContainerResolver() {
			return unavailable()
		},
		get projectSchemaResolver() {
			return unavailable()
		},
		get projectInitializer() {
			return unavailable()
		},
		get tenantContainer() {
			return unavailable()
		},
		get tenantGraphQLHandler() {
			return unavailable()
		},
		get systemContainer() {
			return unavailable()
		},
		get systemGraphQLHandler() {
			return unavailable()
		},
	}
	const projectGroupResolver = createMock<ProjectGroupResolver>({ resolveContainer: async () => projectGroup })
	return new Application(projectGroupResolver, serverConfigSchema({ port: 0 }), false, undefined, logger, undefined, timeoutMs)
}

const body = JSON.stringify({ query: 'x'.repeat(100) })

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

/** Sends the headers and the first half of the body, the second half after `pauseMs`; returns the raw response. */
const sendSlowBody = async (port: number, contentType: string, pauseMs: number): Promise<string> => {
	const half = body.length / 2
	const socket = connect(port, '127.0.0.1')
	socket.on('error', () => {})
	let response = ''
	socket.on('data', chunk => {
		response += chunk.toString()
	})
	const closed = new Promise<void>(resolve => socket.once('close', () => resolve()))
	socket.write(
		`POST /route HTTP/1.1\r\nHost: localhost\r\nContent-Type: ${contentType}\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`,
	)
	socket.write(body.slice(0, half))
	await wait(pauseMs)
	if (!socket.destroyed) {
		socket.write(body.slice(half))
	}
	await closed
	return response
}

const withApplication = async (
	authenticated: boolean,
	options: RouteOptions,
	run: (port: number) => Promise<void>,
): Promise<void> => {
	const application = createTestApplication(authenticated)
	application.addRoute('transfer', '/route', async context => {
		let length = 0
		for await (const chunk of context.request) {
			length += Buffer.byteLength(chunk)
		}
		context.koa.status = 200
		context.koa.body = `read ${length}`
	}, options)
	const running = await application.listen()
	try {
		const address = running.server.address()
		if (address === null || typeof address === 'string') {
			throw new Error('The test server did not bind to a TCP port')
		}
		await run(address.port)
	} finally {
		await running.close()
	}
}

test('answers 408 to a request whose body does not arrive within the request timeout', async () => {
	await withApplication(true, {}, async port => {
		expect(await sendSlowBody(port, 'application/json', timeoutMs * 4)).toStartWith('HTTP/1.1 408 Request Timeout')
	})
})

test('lets an authenticated request on a route that reads its body while it works take longer', async () => {
	await withApplication(true, { readsBodyWhileRunning: true }, async port => {
		const response = await sendSlowBody(port, 'application/x-ndjson', timeoutMs * 4)
		expect(response).toStartWith('HTTP/1.1 200 OK')
		expect(response).toEndWith(`read ${body.length}`)
	})
})

test('keeps the request timeout for an unauthenticated request on such a route', async () => {
	await withApplication(false, { readsBodyWhileRunning: true }, async port => {
		expect(await sendSlowBody(port, 'application/x-ndjson', timeoutMs * 4)).toStartWith('HTTP/1.1 408 Request Timeout')
	})
})

// Like Node's own limit: it bounds how long the body takes to arrive, not how long the server takes to answer.
test('does not cut a request that arrived in time and takes longer to answer', async () => {
	const application = createTestApplication(true)
	application.addRoute('transfer', '/slow', async context => {
		await wait(timeoutMs * 3)
		context.koa.status = 200
		context.koa.body = 'answered'
	})
	const running = await application.listen()
	try {
		const address = running.server.address()
		if (address === null || typeof address === 'string') {
			throw new Error('The test server did not bind to a TCP port')
		}
		const response = await fetch(`http://127.0.0.1:${address.port}/slow`)
		expect(response.status).toBe(200)
		expect(await response.text()).toBe('answered')
	} finally {
		await running.close()
	}
})
