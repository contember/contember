import { CredentialsProvider } from '@contember/graphql-client'
import { TokenCache } from './TokenCache.js'

/** The Worker binding declared under `oidc_tokens` (or `previews.oidc_tokens`); its audience is fixed in the binding. */
export interface CloudflareOidcTokenBinding {
	getToken(): Promise<string>
}

export interface CloudflareWorkersOptions {
	/** The binding from the Worker's `env`, e.g. `env.CONTEMBER_OIDC`. */
	readonly binding: CloudflareOidcTokenBinding
}

/** Tokens from a Cloudflare Workers `oidc_tokens` binding, cached in the isolate until 80 % of their lifetime. */
export const cloudflareWorkers = (options: CloudflareWorkersOptions): CredentialsProvider => {
	// A Worker may cancel a promise when the request that created it ends, so concurrent requests never share a pending getToken().
	const cache = new TokenCache('cloudflareWorkers', () => options.binding.getToken(), { shareInFlight: false })
	return {
		authenticate: async ({ refresh }) => ({ Authorization: `Bearer ${await cache.get(refresh)}` }),
	}
}
