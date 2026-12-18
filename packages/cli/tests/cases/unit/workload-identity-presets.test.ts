import { describe, expect, test } from 'bun:test'
import { cloudflareWorkerTrust, githubActionsTrust } from '../../../src/lib/tenant/workloadIdentity/presets.js'

const ACCOUNT_ID = '0123456789abcdef0123456789abcdef'

describe('githubActionsTrust', () => {
	test('pins the repository id and the ref', () => {
		const trust = githubActionsTrust({
			audience: 'contember:acme:deploy',
			repositoryId: '123456789',
			ref: 'refs/heads/main',
			memberships: [{ project: 'acme', role: 'deployer' }],
		})
		expect(trust).toEqual({
			issuer: 'https://token.actions.githubusercontent.com',
			audience: 'contember:acme:deploy',
			conditions: [
				{ claim: 'repository_id', equals: '123456789' },
				{ claim: 'ref', equals: 'refs/heads/main' },
			],
			anchorClaims: ['repository_id'],
			auditClaims: ['repository_id', 'run_id', 'run_attempt', 'ref', 'job_workflow_ref', 'environment'],
			signingAlgs: ['RS256'],
			typ: ['JWT'],
			maxTokenLifetime: 600,
			memberships: [{ project: 'acme', role: 'deployer' }],
		})
	})

	test('adds the repository name and the environment when given', () => {
		const trust = githubActionsTrust({ audience: 'a', repositoryId: '1', repository: 'acme/site', environment: 'production' })
		expect(trust.conditions).toEqual([
			{ claim: 'repository_id', equals: '1' },
			{ claim: 'repository', equals: 'acme/site' },
			{ claim: 'environment', equals: 'production' },
		])
	})

	test('refuses a trust that pins neither a ref nor an environment', () => {
		expect(() => githubActionsTrust({ audience: 'a', repositoryId: '1' })).toThrow('set `ref` or `environment`')
		expect(() => githubActionsTrust({ audience: 'a', repositoryId: '1', ref: '' })).toThrow('must not be empty')
	})

	test('refuses a repository id that is not the numeric id', () => {
		expect(() => githubActionsTrust({ audience: 'a', repositoryId: 'acme/site', ref: 'refs/heads/main' })).toThrow('numeric repository id')
		expect(() => githubActionsTrust({ audience: 'a', repositoryId: '', ref: 'refs/heads/main' })).toThrow('numeric repository id')
	})
})

describe('cloudflareWorkerTrust', () => {
	test('a deployed Worker is anchored on its exact sub', () => {
		const trust = cloudflareWorkerTrust({ accountId: ACCOUNT_ID, workerId: 'w1', audience: 'contember:acme:worker', roles: [] })
		expect(trust).toEqual({
			issuer: `https://oidc.cloudflare.com/accounts/${ACCOUNT_ID}`,
			audience: 'contember:acme:worker',
			conditions: [
				{ claim: 'sub', equals: 'worker:w1' },
				{ claim: 'execution', equals: 'deployed' },
			],
			auditClaims: ['worker_id', 'version_id', 'execution', 'preview_id'],
			signingAlgs: ['ES256', 'RS256'],
			typ: ['JWT'],
			maxTokenLifetime: 300,
			roles: [],
		})
	})

	test('previews are anchored on the worker id and restricted to the preview execution', () => {
		const trust = cloudflareWorkerTrust({ accountId: ACCOUNT_ID, workerId: 'w1', audience: 'contember:acme:preview', execution: 'preview' })
		expect(trust.anchorClaims).toEqual(['worker_id'])
		expect(trust.conditions).toEqual([
			{ claim: 'worker_id', equals: 'w1' },
			{ claim: 'execution', equals: 'preview' },
		])
	})

	test('refuses a malformed account or worker id', () => {
		expect(() => cloudflareWorkerTrust({ accountId: 'acme', workerId: 'w1', audience: 'a' })).toThrow('account id')
		expect(() => cloudflareWorkerTrust({ accountId: ACCOUNT_ID, workerId: 'w:1', audience: 'a' })).toThrow('Worker id')
	})
})
