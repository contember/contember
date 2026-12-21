import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { calculateJwkThumbprint, CryptoKey, exportJWK, generateKeyPair, JWTPayload, SignJWT } from 'jose'
import { AuthLogService, WorkloadJwksRegistry, WorkloadTokenVerifier } from '../../../../../src/index.js'
import { createDb, instanceConfig, json, TestServer, TrustDbRow, trustLookup } from './testIssuer.js'

// Tokens shaped like a Cloudflare Workers `oidc_tokens` binding mints them, against the trusts the CLI preset declares.
const ACCOUNT = '0123456789abcdef0123456789abcdef'
const WORKER = '3f1e2d4c5b6a49788796a5b4c3d2e1f0'
const DEPLOYED_AUDIENCE = 'contember:test:worker'
const PREVIEW_AUDIENCE = 'contember:test:worker-preview'
const NOW = new Date()
const NOW_S = Math.floor(NOW.getTime() / 1000)

let server: TestServer
let issuer: string
let federated: string
let keys: Record<'ES256' | 'RS256', { kid: string; key: CryptoKey }>
let registry: WorkloadJwksRegistry

beforeAll(async () => {
	server = await TestServer.start()
	issuer = `http://127.0.0.1:${server.port}/accounts/${ACCOUNT}`
	federated = `${issuer}/federated`
	const es = await generateKeyPair('ES256')
	const rs = await generateKeyPair('RS256', { modulusLength: 3072 })
	const esJwk = await exportJWK(es.publicKey)
	const rsJwk = await exportJWK(rs.publicKey)
	keys = {
		ES256: { kid: await calculateJwkThumbprint(esJwk), key: es.privateKey },
		RS256: { kid: await calculateJwkThumbprint(rsJwk), key: rs.privateKey },
	}
	const jwks = {
		keys: [
			{ ...esJwk, kid: keys.ES256.kid, alg: 'ES256', use: 'sig' },
			{ ...rsJwk, kid: keys.RS256.kid, alg: 'RS256', use: 'sig' },
		],
	}
	// The account has two issuers, the second under `/federated`, sharing one JWKS.
	server.handler = (req, res) => {
		const path = req.url ?? ''
		if (path === `/accounts/${ACCOUNT}/.well-known/openid-configuration`) {
			return json(res, { issuer, jwks_uri: `${issuer}/.well-known/jwks.json` })
		}
		if (path === `/accounts/${ACCOUNT}/federated/.well-known/openid-configuration`) {
			return json(res, { issuer: federated, jwks_uri: `${issuer}/.well-known/jwks.json` })
		}
		if (path === `/accounts/${ACCOUNT}/.well-known/jwks.json`) {
			return json(res, jwks)
		}
		return json(res, {}, 404)
	}
	registry = new WorkloadJwksRegistry(instanceConfig, { refreshIntervalSeconds: 3600 })
})

afterAll(async () => {
	registry.dispose()
	await server.stop()
})

const deployedClaims = (overrides: JWTPayload = {}): JWTPayload => ({
	iss: issuer,
	sub: `worker:${WORKER}`,
	aud: DEPLOYED_AUDIENCE,
	iat: NOW_S - 10,
	nbf: NOW_S - 10,
	exp: NOW_S + 290,
	jti: crypto.randomUUID(),
	execution: 'deployed',
	worker_id: WORKER,
	version_id: crypto.randomUUID(),
	...overrides,
})

const previewClaims = (overrides: JWTPayload = {}): JWTPayload =>
	deployedClaims({ sub: `worker:${WORKER}:preview:p1`, aud: PREVIEW_AUDIENCE, execution: 'preview', preview_id: 'p1', ...overrides })

const sign = (claims: JWTPayload, alg: 'ES256' | 'RS256' = 'ES256') =>
	new SignJWT(claims).setProtectedHeader({ alg, kid: keys[alg].kid, typ: 'JWT' }).sign(keys[alg].key)

const trustRow = (overrides: Partial<TrustDbRow> = {}): TrustDbRow => ({
	id: 'trust-worker',
	slug: 'worker',
	identity_id: 'identity-worker',
	issuer,
	audience: DEPLOYED_AUDIENCE,
	jwks_uri: null,
	signing_algs: ['ES256', 'RS256'],
	accepted_typ: ['JWT'],
	accept_audience_array: false,
	require_dpop: false,
	conditions: [{ claim: 'sub', equals: `worker:${WORKER}` }, { claim: 'execution', equals: 'deployed' }],
	anchor_claims: ['sub'],
	audit_claims: ['execution', 'preview_id', 'version_id', 'worker_id'],
	max_token_lifetime_seconds: 300,
	tokens_valid_after_epoch: String(NOW_S - 3600),
	trust_forwarded_info: false,
	disabled: false,
	description: null,
	roles: [],
	...overrides,
})

const previewTrustRow = (): TrustDbRow =>
	trustRow({
		id: 'trust-worker-preview',
		slug: 'worker-preview',
		identity_id: 'identity-worker-preview',
		audience: PREVIEW_AUDIENCE,
		conditions: [{ claim: 'worker_id', equals: WORKER }, { claim: 'execution', equals: 'preview' }],
		anchor_claims: ['worker_id'],
	})

class NoopAuthLog extends AuthLogService {
	override async logWorkloadAuth(): Promise<void> {}
}

const stepOf = async (token: string, lookup: { issuer?: string; audience: string; rows: TrustDbRow[] }) => {
	const verifier = new WorkloadTokenVerifier(
		registry,
		{ verification: () => {}, jwksFetchFailure: () => {}, unknownKid: () => {} },
		new NoopAuthLog(),
		{ now: () => NOW },
	)
	const result = await verifier.check(createDb([trustLookup(lookup.issuer ?? issuer, [lookup.audience], lookup.rows)], NOW), token)
	return result.ok ? 'ok' : result.failure.step
}

describe('Cloudflare Workers tokens', () => {
	const deployed = () => ({ audience: DEPLOYED_AUDIENCE, rows: [trustRow()] })
	const preview = () => ({ audience: PREVIEW_AUDIENCE, rows: [previewTrustRow()] })

	test('a deployed Worker token passes through discovery, ES256 and RS256 with thumbprint kids', async () => {
		expect(await stepOf(await sign(deployedClaims()), deployed())).toBe('ok')
		expect(await stepOf(await sign(deployedClaims(), 'RS256'), deployed())).toBe('ok')
	})

	test('another Worker of the same account is refused', async () => {
		const other = 'ffffffffffffffffffffffffffffffff'
		expect(await stepOf(await sign(deployedClaims({ sub: `worker:${other}`, worker_id: other })), deployed())).toBe('condition')
	})

	test('a local dev token of the Worker is refused', async () => {
		expect(await stepOf(await sign(deployedClaims({ sub: `worker:${WORKER}:dev` })), deployed())).toBe('condition')
	})

	test('the preview trust admits any Preview of the Worker and nothing else', async () => {
		expect(await stepOf(await sign(previewClaims()), preview())).toBe('ok')
		expect(await stepOf(await sign(previewClaims({ sub: `worker:${WORKER}:preview:p2`, preview_id: 'p2' })), preview())).toBe('ok')
		expect(await stepOf(await sign(deployedClaims({ aud: PREVIEW_AUDIENCE })), preview())).toBe('condition')
		expect(await stepOf(await sign(previewClaims({ worker_id: 'ffffffffffffffffffffffffffffffff' })), preview())).toBe('condition')
	})

	test('a Preview token minted for the deployed audience is refused by the deployed trust', async () => {
		expect(await stepOf(await sign(previewClaims({ aud: DEPLOYED_AUDIENCE })), deployed())).toBe('condition')
	})

	test('a token of the federated issuer, signed by the same shared keys, finds no trust', async () => {
		const token = await sign(deployedClaims({ iss: federated }))
		expect(await stepOf(token, { issuer: federated, audience: DEPLOYED_AUDIENCE, rows: [] })).toBe('trust_not_found')
	})
})
