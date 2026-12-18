import type { TenantWorkloadIdentityCondition, TenantWorkloadIdentityConfig } from '../tenantConfig.js'

/** What a preset leaves to the caller: the grants of the trust identity and its bookkeeping. */
export type WorkloadIdentityTrustGrants = Pick<
	TenantWorkloadIdentityConfig,
	'roles' | 'memberships' | 'description' | 'trustForwardedInfo' | 'disabled'
>

export const GITHUB_ACTIONS_ISSUER = 'https://token.actions.githubusercontent.com'

export interface GithubActionsTrustOptions extends WorkloadIdentityTrustGrants {
	/** The audience the workflow requests its token for (`CONTEMBER_API_TOKEN_AUDIENCE`). */
	readonly audience: string
	/** The immutable numeric repository id (`gh api repos/OWNER/NAME --jq .id`); survives renames and is never reused. */
	readonly repositoryId: string
	/** `owner/name`, additionally required to match; a rename then stops the trust until it is updated. */
	readonly repository?: string
	/** The `ref` claim, e.g. `refs/heads/main`. At least one of `ref` and `environment` is required. */
	readonly ref?: string
	/** The deployment environment of the job. At least one of `ref` and `environment` is required. */
	readonly environment?: string
	/** Seconds; GitHub tokens live for about 5 minutes, jobs may hold them longer. Defaults to 600. */
	readonly maxTokenLifetime?: number
}

/**
 * A trust for GitHub Actions jobs of one repository, pinned to a branch, tag or deployment environment.
 * The GitHub issuer serves every repository on GitHub, so the trust is anchored on `repository_id`
 * and refuses to be built without a ref or environment pin.
 */
export const githubActionsTrust = (options: GithubActionsTrustOptions): TenantWorkloadIdentityConfig => {
	if (!/^[1-9][0-9]*$/.test(options.repositoryId)) {
		throw new Error('githubActionsTrust: `repositoryId` must be the numeric repository id, e.g. "123456789".')
	}
	if (options.ref === undefined && options.environment === undefined) {
		throw new Error(
			'githubActionsTrust: set `ref` or `environment`. Without one, every workflow on every branch of the repository, '
				+ 'pull requests included, would get the trust.',
		)
	}
	if (options.ref === '' || options.environment === '' || options.repository === '') {
		throw new Error('githubActionsTrust: `ref`, `environment` and `repository` must not be empty.')
	}
	const conditions: TenantWorkloadIdentityCondition[] = [{ claim: 'repository_id', equals: options.repositoryId }]
	if (options.repository !== undefined) {
		conditions.push({ claim: 'repository', equals: options.repository })
	}
	if (options.ref !== undefined) {
		conditions.push({ claim: 'ref', equals: options.ref })
	}
	if (options.environment !== undefined) {
		conditions.push({ claim: 'environment', equals: options.environment })
	}
	return {
		...grantsOf(options),
		issuer: GITHUB_ACTIONS_ISSUER,
		audience: options.audience,
		conditions,
		anchorClaims: ['repository_id'],
		auditClaims: ['repository_id', 'run_id', 'run_attempt', 'ref', 'job_workflow_ref', 'environment'],
		signingAlgs: ['RS256'],
		typ: ['JWT'],
		maxTokenLifetime: options.maxTokenLifetime ?? 600,
	}
}

export interface CloudflareWorkerTrustOptions extends WorkloadIdentityTrustGrants {
	/** The 32-character Cloudflare account id; the issuer is per account. */
	readonly accountId: string
	/**
	 * The Worker id (`cf workers get NAME`), not its name. It survives a rename and changes when the Worker
	 * is deleted and created again.
	 */
	readonly workerId: string
	/** The `audience` of the Worker's `oidc_tokens` binding; give each Worker its own. */
	readonly audience: string
	/**
	 * `deployed` (default) admits the deployed Worker only. `preview` admits every Preview of the Worker and nothing
	 * else; declare it as a separate trust with the audience of the Worker's `previews.oidc_tokens` binding.
	 */
	readonly execution?: 'deployed' | 'preview'
}

/** A trust for one Cloudflare Worker, minting tokens through an `oidc_tokens` binding. */
export const cloudflareWorkerTrust = (options: CloudflareWorkerTrustOptions): TenantWorkloadIdentityConfig => {
	if (!/^[0-9a-f]{32}$/.test(options.accountId)) {
		throw new Error('cloudflareWorkerTrust: `accountId` must be the 32-character hexadecimal account id.')
	}
	if (!/^[0-9A-Za-z_-]+$/.test(options.workerId)) {
		throw new Error('cloudflareWorkerTrust: `workerId` must be the Worker id from `cf workers get NAME`.')
	}
	const execution = options.execution ?? 'deployed'
	// A deployed token's sub is `worker:<id>`; a Preview's is `worker:<id>:preview:<preview id>`, which no exact match can cover.
	const pin: Pick<TenantWorkloadIdentityConfig, 'conditions' | 'anchorClaims'> = execution === 'deployed'
		? { conditions: [{ claim: 'sub', equals: `worker:${options.workerId}` }] }
		: { conditions: [{ claim: 'worker_id', equals: options.workerId }], anchorClaims: ['worker_id'] }
	return {
		...grantsOf(options),
		issuer: `https://oidc.cloudflare.com/accounts/${options.accountId}`,
		audience: options.audience,
		...pin,
		conditions: [...pin.conditions, { claim: 'execution', equals: execution }],
		auditClaims: ['worker_id', 'version_id', 'execution', 'preview_id'],
		signingAlgs: ['ES256', 'RS256'],
		typ: ['JWT'],
		maxTokenLifetime: 300,
	}
}

const grantsOf = (options: WorkloadIdentityTrustGrants): WorkloadIdentityTrustGrants => ({
	...(options.roles !== undefined ? { roles: options.roles } : {}),
	...(options.memberships !== undefined ? { memberships: options.memberships } : {}),
	...(options.description !== undefined ? { description: options.description } : {}),
	...(options.trustForwardedInfo !== undefined ? { trustForwardedInfo: options.trustForwardedInfo } : {}),
	...(options.disabled !== undefined ? { disabled: options.disabled } : {}),
})
