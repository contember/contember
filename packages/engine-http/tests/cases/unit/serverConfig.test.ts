import { expect, test } from 'bun:test'
import { readConfig } from '../../../src/config/config'
import { serverConfigSchema } from '../../../src/config/configSchema'

test('shutdownDelayMs: read from CONTEMBER_SHUTDOWN_DELAY_MS', async () => {
	process.env.CONTEMBER_SHUTDOWN_DELAY_MS = '5000'
	try {
		const { serverConfig } = await readConfig()
		expect(serverConfig.shutdownDelayMs).toBe(5000)
	} finally {
		delete process.env.CONTEMBER_SHUTDOWN_DELAY_MS
	}
})

test('shutdownDelayMs: undefined when the variable is unset', async () => {
	const { serverConfig } = await readConfig()
	expect(serverConfig.shutdownDelayMs).toBeUndefined()
})

test('egress: the guard is off when nothing is configured', async () => {
	const { serverConfig } = await readConfig()
	expect(serverConfig.egress?.guard).toBeUndefined()
})

test('egress: read from CONTEMBER_EGRESS_GUARD, _ALLOW_HTTP and _ALLOWLIST', async () => {
	process.env.CONTEMBER_EGRESS_GUARD = 'true'
	process.env.CONTEMBER_EGRESS_ALLOW_HTTP = 'true'
	process.env.CONTEMBER_EGRESS_ALLOWLIST = 'hooks.internal, 10.0.0.0/8'
	try {
		const { serverConfig } = await readConfig()
		expect(serverConfig.egress).toStrictEqual({ guard: true, allowHttp: true, allowlist: ['hooks.internal', '10.0.0.0/8'] })
	} finally {
		delete process.env.CONTEMBER_EGRESS_GUARD
		delete process.env.CONTEMBER_EGRESS_ALLOW_HTTP
		delete process.env.CONTEMBER_EGRESS_ALLOWLIST
	}
})

test('egress: an invalid allowlist entry is refused at startup, with the guard on or off', () => {
	for (const guard of [true, false, undefined]) {
		expect(() => serverConfigSchema({ egress: { guard, allowlist: '10.0.0.0/40' } })).toThrow('Invalid egress allowlist entry')
	}
})
