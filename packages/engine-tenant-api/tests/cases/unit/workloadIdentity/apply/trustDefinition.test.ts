import { describe, expect, test } from 'bun:test'
import { WorkloadIdentity } from '../../../../../src/model/type/index.js'
import { principalSelectionKey, validateTrustDefinition } from '../../../../../src/model/service/workloadIdentity/apply/trustDefinition.js'
import { parseConditions } from '../../../../../src/model/service/workloadIdentity/conditions.js'

const instanceConfig: WorkloadIdentity.InstanceConfig = { ...WorkloadIdentity.defaultInstanceConfig, insecureIssuers: ['localhost'] }

const oidcDefinition = (overrides: Partial<WorkloadIdentity.TrustDefinition> = {}): WorkloadIdentity.TrustDefinition => ({
	issuer: 'https://auth.example.com',
	audience: 'contember:test:web',
	conditions: [{ claim: 'sub', equals: 'web-backend' }],
	roles: [],
	memberships: [],
	disabled: false,
	...overrides,
})

const githubDefinition = (overrides: Partial<WorkloadIdentity.TrustDefinition> = {}): WorkloadIdentity.TrustDefinition => ({
	issuer: 'https://token.actions.githubusercontent.com',
	audience: 'contember:test:deploy',
	conditions: [{ claim: 'repository_id', equals: '123' }],
	anchorClaims: ['repository_id'],
	roles: [],
	memberships: [],
	disabled: false,
	...overrides,
})

const errorOf = (definition: WorkloadIdentity.TrustDefinition) => {
	const result = validateTrustDefinition(definition, instanceConfig)
	if (result.ok) {
		throw new Error('expected a validation error')
	}
	return { code: result.error, message: result.errorMessage, details: result.metadata?.details }
}

describe('validateTrustDefinition', () => {
	test('fills defaults', () => {
		const result = validateTrustDefinition(oidcDefinition({ description: '' }), instanceConfig)
		expect(result).toEqual({
			ok: true,
			result: {
				issuer: 'https://auth.example.com',
				audience: 'contember:test:web',
				jwksUri: null,
				signingAlgs: ['ES256', 'RS256'],
				acceptedTyp: ['JWT', null],
				acceptAudienceArray: false,
				requireDpop: false,
				conditions: [{ claim: 'sub', equals: 'web-backend' }],
				anchorClaims: ['sub'],
				auditClaims: [],
				maxTokenLifetime: 3600,
				trustForwardedInfo: false,
				disabled: false,
				description: null,
				roles: [],
				memberships: [],
			},
		})
	})

	test('the default anchor is an exact sub condition', () => {
		const error = errorOf(oidcDefinition({ conditions: [{ claim: 'sub', startsWith: 'web' }] }))
		expect(error.code).toBe('INVALID_CONDITIONS')
		expect(error.details).toEqual([
			{ index: null, message: 'a condition on the anchor claim `sub` with a string or number `equals`, or `in`, is required' },
		])
		expect(validateTrustDefinition(oidcDefinition({ conditions: [{ claim: 'sub', in: ['a', 'b'] }] }), instanceConfig).ok).toBe(true)
	})

	test('a boolean equals does not anchor', () => {
		const error = errorOf(oidcDefinition({ anchorClaims: ['service'], conditions: [{ claim: 'service', equals: true }] }))
		expect(error.code).toBe('INVALID_CONDITIONS')
	})

	test('declared anchor claims replace sub', () => {
		const anchored = githubDefinition({ conditions: [{ claim: 'repository_id', equals: '123' }, { claim: 'ref', equals: 'refs/heads/main' }] })
		expect(validateTrustDefinition(anchored, instanceConfig).ok).toBe(true)
		const error = errorOf(githubDefinition({ conditions: [{ claim: 'sub', equals: 'repo:acme/site:ref:refs/heads/main' }] }))
		expect(error.details).toEqual([
			{ index: null, message: 'a condition on the anchor claim `repository_id` with a string or number `equals`, or `in`, is required' },
		])
	})

	test('a trust on a shared issuer without a pin on its principal claim is refused', () => {
		// The GitHub issuer serves every repository; conditions that only pin a branch or environment would admit all of them.
		const unpinned = [{ claim: 'ref', equals: 'refs/heads/main' }, { claim: 'environment', equals: 'production' }]
		expect(errorOf(githubDefinition({ anchorClaims: undefined, conditions: unpinned })).code).toBe('INVALID_CONDITIONS')
		expect(errorOf(githubDefinition({ conditions: unpinned })).code).toBe('INVALID_CONDITIONS')
	})

	test('the definitions the CLI presets emit are accepted', () => {
		const cloudflare = (execution: 'deployed' | 'preview'): WorkloadIdentity.TrustDefinition => ({
			...oidcDefinition(),
			issuer: 'https://oidc.cloudflare.com/accounts/0123456789abcdef0123456789abcdef',
			conditions: execution === 'deployed'
				? [{ claim: 'sub', equals: 'worker:w1' }, { claim: 'execution', equals: 'deployed' }]
				: [{ claim: 'worker_id', equals: 'w1' }, { claim: 'execution', equals: 'preview' }],
			anchorClaims: execution === 'deployed' ? undefined : ['worker_id'],
			auditClaims: ['worker_id', 'version_id', 'execution', 'preview_id'],
			signingAlgs: ['ES256', 'RS256'],
			acceptedTyp: ['JWT'],
			maxTokenLifetime: 300,
		})
		const github = githubDefinition({
			conditions: [{ claim: 'repository_id', equals: '123' }, { claim: 'ref', equals: 'refs/heads/main' }],
			auditClaims: ['repository_id', 'run_id', 'run_attempt', 'ref', 'job_workflow_ref', 'environment'],
			signingAlgs: ['RS256'],
			acceptedTyp: ['JWT'],
			maxTokenLifetime: 600,
		})
		for (const definition of [cloudflare('deployed'), cloudflare('preview'), github]) {
			expect(validateTrustDefinition(definition, instanceConfig).ok).toBe(true)
		}
	})

	test('anchor and audit claim lists are bounded and canonical', () => {
		expect(errorOf(oidcDefinition({ anchorClaims: [] })).code).toBe('INVALID_DEFINITION')
		expect(errorOf(oidcDefinition({ anchorClaims: ['iss'], conditions: [{ claim: 'sub', equals: 'x' }] })).message).toContain('`iss`')
		expect(errorOf(oidcDefinition({ anchorClaims: ['sub', ''] })).code).toBe('INVALID_DEFINITION')
		expect(errorOf(oidcDefinition({ auditClaims: Array.from({ length: 11 }, (_, i) => `c${i}`) })).code).toBe('INVALID_DEFINITION')
		const result = validateTrustDefinition(oidcDefinition({ anchorClaims: ['sub', 'worker_id', 'sub'], auditClaims: ['b', 'a', 'b'] }), instanceConfig)
		expect(result.ok && result.result.anchorClaims).toEqual(['sub', 'worker_id'])
		expect(result.ok && result.result.auditClaims).toEqual(['a', 'b'])
	})

	test('a condition on a claim verification already checks is rejected', () => {
		const error = errorOf(githubDefinition({
			conditions: [{ claim: 'repository_id', equals: '123' }, { claim: 'aud', equals: 'contember:test:deploy' }, {
				path: ['iss'],
				startsWith: 'https://',
			}, { path: ['cnf', 'jkt'], equals: 'thumbprint' }],
		}))
		expect(error.code).toBe('INVALID_CONDITIONS')
		expect(error.details).toEqual([
			{ index: 1, message: '`aud` is checked by token verification itself; a condition on it selects no principal' },
			{ index: 2, message: '`iss` is checked by token verification itself; a condition on it selects no principal' },
			{ index: 3, message: '`cnf` is checked by token verification itself; a condition on it selects no principal' },
		])
	})

	test('http issuer and jwks uri are refused unless the host is an insecure issuer of the instance', () => {
		expect(errorOf(oidcDefinition({ issuer: 'http://auth.example.com' })).code).toBe('ISSUER_NOT_ALLOWED')
		expect(errorOf(oidcDefinition({ jwksUri: 'http://keys.example.com/jwks.json' })).code).toBe('ISSUER_NOT_ALLOWED')
		expect(validateTrustDefinition(oidcDefinition({ issuer: 'http://localhost:3000', jwksUri: 'http://localhost:3000/jwks' }), instanceConfig).ok).toBe(
			true,
		)
		expect(validateTrustDefinition(oidcDefinition({ issuer: 'http://localhost:3000' }), WorkloadIdentity.defaultInstanceConfig).ok).toBe(false)
		expect(errorOf(oidcDefinition({ issuer: 'not a url' })).code).toBe('INVALID_DEFINITION')
	})

	test('only asymmetric algorithms are allowed', () => {
		expect(errorOf(oidcDefinition({ signingAlgs: ['HS256'] })).code).toBe('INVALID_DEFINITION')
		expect(errorOf(oidcDefinition({ signingAlgs: [] })).code).toBe('INVALID_DEFINITION')
		expect(errorOf(oidcDefinition({ acceptedTyp: [] })).code).toBe('INVALID_DEFINITION')
	})

	test('lifetime must be positive and within the cap; audience must not be empty', () => {
		expect(errorOf(oidcDefinition({ maxTokenLifetime: 0 })).code).toBe('INVALID_DEFINITION')
		expect(errorOf(oidcDefinition({ maxTokenLifetime: 86_401 })).code).toBe('INVALID_DEFINITION')
		expect(validateTrustDefinition(oidcDefinition({ maxTokenLifetime: 86_400 }), instanceConfig).ok).toBe(true)
		expect(errorOf(oidcDefinition({ audience: ' ' })).code).toBe('INVALID_DEFINITION')
	})

	test('login is refused on a trust', () => {
		expect(errorOf(oidcDefinition({ roles: ['login'] })).code).toBe('ROLE_NOT_ALLOWED')
	})

	test('an implicit admin role together with memberships is rejected', () => {
		const memberships = [{ project: 'blog', role: 'editor', variables: [] }]
		expect(errorOf(oidcDefinition({ roles: ['project_admin'], memberships })).code).toBe('IMPLICIT_MEMBERSHIP_CONFLICT')
		expect(errorOf(oidcDefinition({ roles: ['super_admin'], memberships })).code).toBe('IMPLICIT_MEMBERSHIP_CONFLICT')
		expect(validateTrustDefinition(oidcDefinition({ roles: ['project_admin'] }), instanceConfig).ok).toBe(true)
	})

	test('duplicate memberships and empty variables are rejected', () => {
		const membership = { project: 'blog', role: 'editor', variables: [{ name: 'language', values: ['cs'] }] }
		expect(errorOf(oidcDefinition({ memberships: [membership, membership] })).code).toBe('INVALID_MEMBERSHIP')
		expect(errorOf(oidcDefinition({ memberships: [{ ...membership, variables: [{ name: 'language', values: [] }] }] })).code).toBe(
			'INVALID_MEMBERSHIP',
		)
	})
})

describe('parseConditions', () => {
	test('empty operands are rejected', () => {
		expect(parseConditions([{ claim: 'sub', equals: '' }, { claim: 'groups', arrayContains: '' }])).toEqual({
			ok: false,
			errors: [
				{ index: 0, message: '`equals` must not be an empty string' },
				{ index: 1, message: '`arrayContains` must be a non-empty string' },
			],
		})
		// an empty value would pin an anchor to a principal no issuer names
		expect(parseConditions([{ claim: 'sub', in: ['web', ''] }])).toEqual({
			ok: false,
			errors: [{ index: 0, message: '`in` values must not be empty strings' }],
		})
	})

	test('the number of conditions and of `in` values is bounded', () => {
		const sub = (index: number) => ({ claim: 'sub', equals: `s${index}` })
		expect(parseConditions(Array.from({ length: 20 }, (_, i) => sub(i))).ok).toBe(true)
		expect(parseConditions(Array.from({ length: 21 }, (_, i) => sub(i)))).toEqual({
			ok: false,
			errors: [{ index: null, message: '`conditions` must be an array of 1 to 20 conditions' }],
		})
		expect(parseConditions([{ claim: 'sub', in: Array.from({ length: 100 }, (_, i) => `s${i}`) }]).ok).toBe(true)
		expect(parseConditions([{ claim: 'sub', in: Array.from({ length: 101 }, (_, i) => `s${i}`) }])).toEqual({
			ok: false,
			errors: [{ index: 0, message: '`in` must be an array of 1 to 100 values' }],
		})
	})
})

describe('principalSelectionKey', () => {
	const canonical = (definition: WorkloadIdentity.TrustDefinition) => {
		const result = validateTrustDefinition(definition, instanceConfig)
		if (!result.ok) {
			throw new Error(result.errorMessage)
		}
		return principalSelectionKey(result.result)
	}

	test('is insensitive to ordering and duplicates', () => {
		const a = canonical(oidcDefinition({
			conditions: [{ claim: 'sub', in: ['b', 'a'] }, { claim: 'env', equals: 'prod' }],
			signingAlgs: ['RS256', 'ES256'],
			acceptedTyp: [null, 'JWT'],
		}))
		const b = canonical(oidcDefinition({
			conditions: [{ claim: 'env', equals: 'prod' }, { claim: 'sub', in: ['a', 'b', 'a'] }],
		}))
		expect(a).toBe(b)
	})

	test('ignores grants, lifetime and description', () => {
		const a = canonical(oidcDefinition())
		const b = canonical(oidcDefinition({
			roles: ['entrypoint_deployer'],
			maxTokenLifetime: 60,
			description: 'changed',
			requireDpop: true,
			memberships: [{ project: 'blog', role: 'editor', variables: [] }],
		}))
		expect(a).toBe(b)
	})

	test('changes with the conditions, the audience or the key source', () => {
		const base = canonical(oidcDefinition())
		expect(canonical(oidcDefinition({ conditions: [{ claim: 'sub', equals: 'other' }] }))).not.toBe(base)
		expect(canonical(oidcDefinition({ audience: 'other' }))).not.toBe(base)
		expect(canonical(oidcDefinition({ jwksUri: 'https://auth.example.com/jwks' }))).not.toBe(base)
		expect(canonical(oidcDefinition({ acceptedTyp: ['JWT'] }))).not.toBe(base)
		expect(canonical(oidcDefinition({ conditions: [{ path: ['sub'], equals: 'web-backend' }, { claim: 'sub', equals: 'web-backend' }] }))).not.toBe(
			base,
		)
	})
})
