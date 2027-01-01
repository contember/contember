import { expect, test } from 'vitest'
import { once } from 'node:events'
import { connect, Socket } from 'node:net'
import { VerifyResult } from '@contember/engine-tenant-api'
import { createLogger, TestLoggerHandler } from '@contember/logger'
import { WebSocket } from 'ws'
import { Application } from '../../../src/application/application'
import { Authenticator } from '../../../src/common'
import { serverConfigSchema } from '../../../src/config/configSchema'
import { ProjectGroupContainer } from '../../../src/projectGroup/ProjectGroupContainer'
import { ProjectGroupResolver } from '../../../src/projectGroup/ProjectGroupResolver'
import { createMock } from '../../utils'

const unavailable = (): never => {
	throw new Error('This service is not available in the WebSocket test')
}

const startApplication = async (
	register: (application: Application) => void,
	authenticate: Authenticator['authenticate'] = async () => new VerifyResult('identity', 'api-key', ['member'], null),
) => {
	const loggerHandler = new TestLoggerHandler()
	const logger = createLogger(loggerHandler)
	const projectGroup: ProjectGroupContainer = {
		slug: undefined,
		logger,
		authenticator: createMock<Authenticator>({ authenticate }),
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
		get tenantDatabase() {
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
	const serverConfig = serverConfigSchema({ port: 0, http: {}, contentApi: {}, logging: {} })
	const application = new Application(projectGroupResolver, serverConfig, false, undefined, logger)
	register(application)
	const running = await application.listen()
	const address = running.server.address()
	if (address === null || typeof address === 'string') {
		throw new Error('The test server did not bind to a TCP port')
	}
	return { loggerHandler, running, url: `ws://127.0.0.1:${address.port}/actions` }
}

test('logs an error of a WebSocket connection while its controller is starting', async () => {
	const { loggerHandler, running, url } = await startApplication(application => {
		application.addWebsocketRoute('actions', '/actions', async ({ ws }) => {
			ws.emit('error', new Error('connection error'))
			ws.on('message', data => ws.send(data.toString()))
		})
	})
	const client = new WebSocket(url)
	try {
		await once(client, 'open')
		client.send('hello')
		const [reply] = await once(client, 'message')
		expect(reply.toString()).toBe('hello')
		expect(loggerHandler.messages.map(it => it.message)).toContain('connection error')
	} finally {
		client.terminate()
		await running.close()
	}
})

test('logs an error of a connection while its WebSocket request is being authenticated', async () => {
	const { loggerHandler, running, url } = await startApplication(
		application => application.addWebsocketRoute('actions', '/actions', unavailable),
		async ({ request }) => {
			request.socket.destroy(new Error('connection error'))
			await new Promise(resolve => request.socket.once('close', resolve))
			return null
		},
	)
	const client = new WebSocket(url)
	await once(client, 'error')
	await running.close()
	expect(loggerHandler.messages.map(it => it.message)).toEqual(['Websocket connection error: connection error'])
})

test('closes after a client disconnects while its controller is starting', async () => {
	const { running, url } = await startApplication(application => {
		application.addWebsocketRoute('actions', '/actions', async ({ ws }) => {
			await once(ws, 'close')
		})
	})
	const client = new WebSocket(url)
	await once(client, 'open')
	client.close()
	await once(client, 'close')
	await running.close()
})

test('closes after a WebSocket handshake is refused', async () => {
	const { running, url } = await startApplication(application => application.addWebsocketRoute('actions', '/actions', unavailable))
	const client = connect(Number(new URL(url).port), '127.0.0.1')
	let response = ''
	client.on('data', data => {
		response += data.toString()
	})
	const disconnected = new Promise(resolve => client.once('close', resolve))
	// the Sec-WebSocket-Key header is missing
	client.write('GET /actions HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n\r\n')
	await disconnected
	expect(response.startsWith('HTTP/1.1 400 ')).toBe(true)
	await running.close()
})

test('closes after a client disconnects while its WebSocket request is being authenticated', async () => {
	const client = new Socket()
	const { running, url } = await startApplication(
		application => application.addWebsocketRoute('actions', '/actions', unavailable),
		async ({ request }) => {
			client.destroy()
			for (let attempt = 0; attempt < 200 && request.socket.readable; attempt++) {
				await new Promise(resolve => setTimeout(resolve, 5))
			}
			return null
		},
	)
	client.connect(Number(new URL(url).port), '127.0.0.1')
	client.write('GET /actions HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n')
	await new Promise(resolve => client.once('close', resolve))
	await running.close()
})
