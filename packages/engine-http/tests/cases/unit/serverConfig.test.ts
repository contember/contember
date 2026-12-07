import { expect, test } from 'bun:test'
import { readConfig } from '../../../src/config/config'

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

const withEnv = async <T>(env: Record<string, string>, fn: () => Promise<T>): Promise<T> => {
	Object.assign(process.env, env)
	try {
		return await fn()
	} finally {
		for (const key of Object.keys(env)) {
			delete process.env[key]
		}
	}
}

test('schemaCacheMaxSizeMb and projectIdleTimeoutSeconds: read from the environment', async () => {
	const { serverConfig } = await withEnv({
		CONTEMBER_CONTENT_API_SCHEMA_CACHE_MAX_SIZE_MB: '1200',
		CONTEMBER_PROJECT_IDLE_TIMEOUT_SECONDS: '7200',
	}, () => readConfig())
	expect(serverConfig.contentApi?.schemaCacheMaxSizeMb).toBe(1200)
	expect(serverConfig.projectIdleTimeoutSeconds).toBe(7200)
})

test('schemaCacheMaxSizeMb and projectIdleTimeoutSeconds: undefined when the variables are unset', async () => {
	const { serverConfig } = await readConfig()
	expect(serverConfig.contentApi?.schemaCacheMaxSizeMb).toBeUndefined()
	expect(serverConfig.projectIdleTimeoutSeconds).toBeUndefined()
})

test('projectIdleTimeoutSeconds: rejects a timeout shorter than 10 minutes', async () => {
	await expect(withEnv({ CONTEMBER_PROJECT_IDLE_TIMEOUT_SECONDS: '60' }, () => readConfig())).rejects.toThrow(/at least 600 seconds/)
})

test('schemaCacheMaxSizeMb: rejects zero', async () => {
	await expect(withEnv({ CONTEMBER_CONTENT_API_SCHEMA_CACHE_MAX_SIZE_MB: '0' }, () => readConfig())).rejects.toThrow(/positive number/)
})

test('schemaCacheMaxSizeMb: rejects a value that parses to Infinity', async () => {
	await expect(withEnv({ CONTEMBER_CONTENT_API_SCHEMA_CACHE_MAX_SIZE_MB: '1e309' }, () => readConfig())).rejects.toThrow(/finite positive number/)
})
