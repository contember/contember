import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import http from 'node:http'
import { createEgressGuard } from '@contember/engine-common'
import { createLogger, TestLoggerHandler, withLogger } from '@contember/logger'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { OIDCProvider } from '../../../../src/model/service/idp/providers/OIDCProvider'
import { OIDCConfiguration } from '../../../../src/model/service/idp/providers/OIDCTypes'

type Endpoint = 'token' | 'jwks' | 'userinfo'

/**
 * A fake IdP on loopback. The guard allows `localhost` only, so an endpoint the discovery document moves to 127.0.0.1
 * is refused by the URL check and one moved to `redirected` shows whether a redirect to 127.0.0.1 is followed.
 */
describe('OIDCProvider and the egress guard', () => {
	let server: http.Server
	let port: number
	let requested: string[] = []
	let hosts: Partial<Record<Endpoint, string>> = {}
	let redirectDiscovery = false

	const url = (host = 'localhost') => `http://${host}:${port}`

	beforeAll(async () => {
		const { publicKey, privateKey } = await generateKeyPair('RS256')
		const jwk = { ...await exportJWK(publicKey), kid: 'key-1', alg: 'RS256', use: 'sig' }

		const respond = async (path: string): Promise<object | undefined> => {
			switch (path) {
				case '/.well-known/openid-configuration':
				case '/redirected':
					return {
						issuer: url(),
						authorization_endpoint: `${url()}/authorize`,
						token_endpoint: `${url(hosts.token)}/token`,
						jwks_uri: `${url(hosts.jwks)}/jwks`,
						userinfo_endpoint: `${url(hosts.userinfo)}/userinfo`,
					}
				case '/token':
					return {
						access_token: 'access',
						token_type: 'Bearer',
						id_token: await new SignJWT({ nonce: 'n1' })
							.setProtectedHeader({ alg: 'RS256', kid: 'key-1' })
							.setIssuer(url())
							.setSubject('user-1')
							.setAudience('client')
							.setIssuedAt()
							.setExpirationTime('5m')
							.sign(privateKey),
					}
				case '/jwks':
					return { keys: [jwk] }
				case '/userinfo':
					return { sub: 'user-1', email: 'john@example.com' }
			}
		}

		server = http.createServer(async (req, res) => {
			const path = req.url ?? ''
			requested.push(path)
			req.resume()
			if (redirectDiscovery && path === '/.well-known/openid-configuration') {
				res.writeHead(302, { location: `${url('127.0.0.1')}/redirected` }).end()
				return
			}
			const body = await respond(path)
			res.writeHead(body ? 200 : 404, { 'content-type': 'application/json' }).end(JSON.stringify(body ?? {}))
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
		server.close()
	})

	beforeEach(() => {
		requested = []
		hosts = {}
		redirectDiscovery = false
	})

	const configuration = (): OIDCConfiguration => ({ url: url(), clientId: 'client', clientSecret: 'secret', fetchUserInfo: true })
	const initData = { redirectUrl: 'https://app.example.com/callback' }
	const callback = {
		url: `https://app.example.com/callback?code=abc&state=s1`,
		redirectUrl: initData.redirectUrl,
		sessionData: { state: 's1', nonce: 'n1' },
	}
	const signIn = (provider: OIDCProvider) => provider.processResponse(configuration(), callback)

	const guarded = (allowlist: string[]) => {
		const refusals = new TestLoggerHandler()
		return { provider: new OIDCProvider(createEgressGuard({ guard: true, allowHttp: true, allowlist }, createLogger(refusals))), refusals }
	}

	test('without the guard (the default), a sign-in with a local IdP works', async () => {
		hosts = { token: '127.0.0.1', jwks: '127.0.0.1', userinfo: '127.0.0.1' }
		const response = await signIn(new OIDCProvider(null))
		expect(response).toMatchObject({ externalIdentifier: 'user-1', email: 'john@example.com' })
	})

	test('with the guard, a sign-in with an allowed IdP works and logs no refusal', async () => {
		const { provider, refusals } = guarded(['localhost'])
		const response = await signIn(provider)
		expect(response).toMatchObject({ externalIdentifier: 'user-1', email: 'john@example.com' })
		expect(requested).toEqual(['/.well-known/openid-configuration', '/token', '/jwks', '/userinfo'])
		expect(refusals.messages).toEqual([])
	})

	test('with the guard, an http IdP is refused unless http is allowed', async () => {
		const refusals = new TestLoggerHandler()
		const provider = new OIDCProvider(createEgressGuard({ guard: true, allowlist: ['localhost'] }, createLogger(refusals)))
		await expect(provider.initAuth(configuration(), initData)).rejects.toThrow('Only https:// URLs are allowed')
		expect(requested).toEqual([])
		expect(refusals.messages.map(it => it.ownAttributes.reason)).toEqual(['scheme'])
	})

	test('with the guard, discovery on a host name resolving to a non-public address is refused and logged once', async () => {
		const { provider, refusals } = guarded([])
		const scoped = new TestLoggerHandler()
		const promise = withLogger(createLogger(scoped).child({ projectGroup: 'blog' }), () => provider.initAuth(configuration(), initData))
		await expect(promise).rejects.toThrow('non-public address')
		expect(requested).toEqual([])
		expect(refusals.messages).toEqual([])
		expect(scoped.messages).toHaveLength(1)
		const [entry] = scoped.messages
		expect([entry.level.name, entry.message, entry.loggerAttributes.projectGroup]).toEqual(['warn', 'Egress guard refused a request', 'blog'])
		const { address, ...attributes } = entry.ownAttributes
		expect(['127.0.0.1', '::1']).toContain(address)
		expect(attributes).toEqual({
			purpose: 'oidc',
			reason: 'private-address',
			host: 'localhost',
			addressClass: 'loopback',
			errorMessage: `localhost resolves to the non-public address ${address}`,
		})
	})

	test('with the guard, discovery on a private address is refused and logged once', async () => {
		const { provider, refusals } = guarded([])
		await expect(provider.initAuth({ ...configuration(), url: 'http://10.0.0.1' }, initData)).rejects.toThrow(
			'10.0.0.1 resolves to the non-public address',
		)
		expect(refusals.messages.map(it => it.ownAttributes)).toMatchObject([
			{ purpose: 'oidc', reason: 'private-address', host: '10.0.0.1', addressClass: 'private' },
		])
	})

	test('with the guard, a redirect from the discovery endpoint is not followed', async () => {
		redirectDiscovery = true
		await expect(guarded(['localhost']).provider.initAuth(configuration(), initData)).rejects.toThrow('302')
		expect(requested).toEqual(['/.well-known/openid-configuration'])
	})

	test.each<Endpoint>(['token', 'jwks', 'userinfo'])('with the guard, the %s request to a non-public address is refused', async endpoint => {
		hosts = { [endpoint]: '127.0.0.1' }
		const { provider, refusals } = guarded(['localhost'])
		await expect(signIn(provider)).rejects.toThrow('127.0.0.1 resolves to the non-public address 127.0.0.1')
		expect(requested).not.toContain(`/${endpoint}`)
		expect(refusals.messages.map(it => [it.ownAttributes.purpose, it.ownAttributes.reason, it.ownAttributes.host])).toEqual([
			['oidc', 'private-address', '127.0.0.1'],
		])
	})
})
