import { expect, test } from 'bun:test'
import { VerifyResult } from '@contember/engine-tenant-api'
import { createLogger, TestLoggerHandler } from '@contember/logger'
import { connect, Socket } from 'node:net'
import { Application, HttpController } from '../../../src/application/application.js'
import { Authenticator } from '../../../src/common/Authorizator.js'
import { serverConfigSchema } from '../../../src/config/configSchema.js'
import { ProjectGroupContainer } from '../../../src/projectGroup/ProjectGroupContainer.js'
import { ProjectGroupResolver } from '../../../src/projectGroup/ProjectGroupResolver.js'
import { ImportApiMiddlewareFactory } from '../../../src/transfer/ImportApiMiddlewareFactory.js'
import { ImportExecutor } from '../../../src/transfer/ImportExecutor.js'
import { createMock } from '../../utils.js'

const timeoutMs = 200

const unavailable = (): never => {
	throw new Error('This service is not available in the request timeout test')
}

const createTestApplication = (): Application => {
	const logger = createLogger(new TestLoggerHandler())
	const authenticator = createMock<Authenticator>({
		authenticate: async () => new VerifyResult('identity', { type: 'api_key', id: 'api-key' }, ['member'], null),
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

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

const body = [JSON.stringify(['insertRow', [1, 'x'.repeat(100)]]), JSON.stringify(['insertRow', [2, 'y'.repeat(100)]])].join('\n') + '\n'

const readBody: HttpController = async context => {
	let length = 0
	for await (const chunk of context.request) {
		length += Buffer.byteLength(chunk)
	}
	context.koa.status = 200
	context.koa.body = `read ${length}`
}

const openConnection = (port: number) => {
	const socket = connect(port, '127.0.0.1')
	socket.on('error', () => {})
	let received = ''
	socket.on('data', chunk => {
		received += chunk.toString()
	})
	const closed = new Promise<void>(resolve => socket.once('close', () => resolve()))
	return { socket, received: () => received, closed }
}

/** Sends the headers and the first half of the body, the second half after `pauseMs`. */
const sendSlowBody = async (socket: Socket, path: string, contentType: string, pauseMs: number): Promise<void> => {
	const half = body.length / 2
	socket.write(`POST ${path} HTTP/1.1\r\nHost: localhost\r\nContent-Type: ${contentType}\r\nContent-Length: ${body.length}\r\n\r\n`)
	socket.write(body.slice(0, half))
	await wait(pauseMs)
	if (!socket.destroyed) {
		socket.write(body.slice(half))
	}
}

const withApplication = async (setup: (application: Application) => void, run: (port: number) => Promise<void>): Promise<void> => {
	const application = createTestApplication()
	setup(application)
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
	await withApplication(app => app.addRoute('misc', '/read', readBody), async port => {
		const connection = openConnection(port)
		await sendSlowBody(connection.socket, '/read', 'application/x-ndjson', timeoutMs * 4)
		await connection.closed
		expect(connection.received()).toStartWith('HTTP/1.1 408 Request Timeout')
	})
})

test('answers 408 to a stalled request that follows an answered one on the same connection', async () => {
	await withApplication(app => app.addRoute('misc', '/read', readBody), async port => {
		const connection = openConnection(port)
		connection.socket.write('GET /read HTTP/1.1\r\nHost: localhost\r\n\r\n')
		await wait(timeoutMs / 2)
		expect(connection.received()).toStartWith('HTTP/1.1 200 OK')
		await sendSlowBody(connection.socket, '/read', 'application/x-ndjson', timeoutMs * 4)
		await connection.closed
		expect(connection.received()).toContain('HTTP/1.1 408 Request Timeout')
	})
})

test('lets a request whose controller lifted the request timeout take longer to send its body', async () => {
	const lifting: HttpController = context => {
		context.liftRequestTimeout()
		return readBody(context)
	}
	await withApplication(app => app.addRoute('misc', '/read', lifting), async port => {
		const connection = openConnection(port)
		await sendSlowBody(connection.socket, '/read', 'application/x-ndjson', timeoutMs * 4)
		await wait(timeoutMs / 2)
		connection.socket.end()
		await connection.closed
		expect(connection.received()).toStartWith('HTTP/1.1 200 OK')
		expect(connection.received()).toEndWith(`read ${body.length}`)
	})
})

const createImportController = (grantsAccess: boolean) => {
	let importedCommands = 0
	const importExecutor = createMock<ImportExecutor>({
		import: async (_projectGroup, _authResult, commands, onAccessGranted) => {
			if (grantsAccess) {
				onAccessGranted()
			}
			for await (const _ of commands) {
				importedCommands++
			}
		},
	})
	const controller = new ImportApiMiddlewareFactory(createMock<ProjectGroupResolver>({ resolveContainer: unavailable }), importExecutor).create()
	return { controller, importedCommands: () => importedCommands }
}

test('lets an import that passed its access check take longer than the request timeout to send its body', async () => {
	const { controller, importedCommands } = createImportController(true)
	await withApplication(app => app.addRoute('transfer', '/import', controller), async port => {
		const connection = openConnection(port)
		await sendSlowBody(connection.socket, '/import', 'application/x-ndjson', timeoutMs * 4)
		await wait(timeoutMs / 2)
		connection.socket.end()
		await connection.closed
		expect(connection.received()).toStartWith('HTTP/1.1 200 OK')
		expect(importedCommands()).toBe(2)
	})
})

test('keeps the request timeout for an import that has not passed its access check', async () => {
	const { controller } = createImportController(false)
	await withApplication(app => app.addRoute('transfer', '/import', controller), async port => {
		const connection = openConnection(port)
		await sendSlowBody(connection.socket, '/import', 'application/x-ndjson', timeoutMs * 4)
		await connection.closed
		expect(connection.received()).toStartWith('HTTP/1.1 408 Request Timeout')
	})
})

// Like Node's own limit: it bounds how long the body takes to arrive, not how long the server takes to answer.
test('does not cut a request that arrived in time and takes longer to answer', async () => {
	const slow: HttpController = async context => {
		await wait(timeoutMs * 3)
		context.koa.status = 200
		context.koa.body = 'answered'
	}
	await withApplication(app => app.addRoute('misc', '/slow', slow), async port => {
		const response = await fetch(`http://127.0.0.1:${port}/slow`)
		expect(response.status).toBe(200)
		expect(await response.text()).toBe('answered')
	})
})

// Node derives the headers limit from the request limit, so turning the request limit off would turn both off.
test('keeps the server-wide headers timeout while the request timeout is applied per request', async () => {
	const running = await createTestApplication().listen()
	try {
		expect(running.server.headersTimeout).toBe(60_000)
		expect(running.server.requestTimeout).toBe(0)
	} finally {
		await running.close()
	}
})
