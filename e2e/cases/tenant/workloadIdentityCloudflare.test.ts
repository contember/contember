import { expect, test } from 'bun:test'
import { rand } from '../../src/tester.js'
import { applyTrust, checkToken, disableTrust, startTestIssuer } from '../../src/workloadIdentity.js'

// A per-account issuer under a path, ES256, and the two trusts `cloudflareWorkerTrust` declares for one Worker.
test('workload identity: Cloudflare Workers tokens reach the deployed and the preview trust of their Worker only', async () => {
	const accountId = crypto.randomUUID().replaceAll('-', '')
	const { issuer, jwksUri, mintToken } = await startTestIssuer({ alg: 'ES256', path: `/accounts/${accountId}` })
	const workerId = `w${rand()}`
	const deployedSlug = `e2e-cf-${rand()}`
	const previewSlug = `e2e-cf-preview-${rand()}`
	const deployedAudience = `contember:e2e:${deployedSlug}`
	const previewAudience = `contember:e2e:${previewSlug}`
	const common = {
		issuer: issuer.issuer,
		jwksUri,
		auditClaims: ['worker_id', 'version_id', 'execution', 'preview_id'],
		signingAlgs: ['ES256', 'RS256'],
		acceptedTyp: ['JWT'],
		maxTokenLifetime: 300,
	}
	const deployedClaims = { sub: `worker:${workerId}`, worker_id: workerId, version_id: crypto.randomUUID(), execution: 'deployed' }
	const previewClaims = { ...deployedClaims, sub: `worker:${workerId}:preview:p1`, execution: 'preview', preview_id: 'p1' }
	try {
		await applyTrust(deployedSlug, {
			...common,
			audience: deployedAudience,
			conditions: [{ claim: 'sub', equals: `worker:${workerId}` }, { claim: 'execution', equals: 'deployed' }],
		})
		await applyTrust(previewSlug, {
			...common,
			audience: previewAudience,
			conditions: [{ claim: 'worker_id', equals: workerId }, { claim: 'execution', equals: 'preview' }],
			anchorClaims: ['worker_id'],
		})

		const check = async (claims: Record<string, unknown> & { sub: string; aud: string }) => {
			const result = await checkToken(await mintToken({ nbf: Math.floor(Date.now() / 1000), ...claims }))
			return result.ok ? `ok:${result.trust.slug}` : `${result.failure.step}:${result.failure.conditionIndex}`
		}

		expect(await check({ ...deployedClaims, aud: deployedAudience })).toBe(`ok:${deployedSlug}`)
		expect(await check({ ...previewClaims, aud: previewAudience })).toBe(`ok:${previewSlug}`)
		// another Worker of the account
		expect(await check({ ...deployedClaims, sub: 'worker:other', worker_id: 'other', aud: deployedAudience })).toBe('condition:0')
		expect(await check({ ...previewClaims, worker_id: 'other', aud: previewAudience })).toBe('condition:0')
		// a Preview binding configured with the deployed audience, and the deployed Worker at the preview audience
		expect(await check({ ...previewClaims, aud: deployedAudience })).toBe('condition:0')
		expect(await check({ ...deployedClaims, aud: previewAudience })).toBe('condition:1')
	} finally {
		await disableTrust(deployedSlug)
		await disableTrust(previewSlug)
		await issuer.close()
	}
})
