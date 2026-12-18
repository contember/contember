import type {
	AuthPolicyInput,
	ConfigCaptchaInput,
	ConfigInput,
	ConfigLoginInput,
	ConfigPasswordInput,
	ConfigPasswordlessInput,
	ConfigRateLimitsInput,
	ConfigRateLimitWindowInput,
	IDPOptions,
	MailTemplate,
	MailType,
} from '@contember/graphql-client-tenant'
import type { Acl } from '@contember/schema'

// These aliases keep tenant config authoring aligned with the GraphQL schema.
// The generator preserves nullable input fields, including explicit `null`.
export type { AuthPolicyScope, CaptchaProvider, ConfigPolicy, MailType } from '@contember/graphql-client-tenant'

/**
 * ISO 8601 duration string, e.g. `"P1D"` (1 day) or `"PT5M"` (5 minutes).
 */
export type Interval = string

export type TenantPasswordConfig = ConfigPasswordInput

export type TenantLoginConfig = ConfigLoginInput

export type TenantPasswordlessConfig = ConfigPasswordlessInput

/**
 * `provider: null` disables captcha verification.
 * `secret` is write-only: `null`/omitted leaves the stored value unchanged, `''` clears it.
 */
export type TenantCaptchaConfig = ConfigCaptchaInput

export type TenantRateLimitWindow = ConfigRateLimitWindowInput

export type TenantRateLimitsConfig = ConfigRateLimitsInput

/** Maps to the tenant `configure(config: ConfigInput!)` mutation. */
export type TenantGlobalConfig = ConfigInput

export type TenantIdpOptions = IDPOptions

/**
 * A single identity provider. The record key is used as the provider slug.
 * `type` is the handler key registered on the server (built-in: `oidc`,
 * `facebook`, `apple`).
 *
 * This is a CLI-specific composite — the `addIDP`/`updateIDP` mutations take
 * `type`/`configuration`/`options` as separate arguments, not a single input.
 */
export interface TenantIdpConfig {
	type: string
	configuration: Record<string, unknown>
	options?: TenantIdpOptions
	/** When `true`, the provider is disabled (kept, but not usable for sign-in). */
	disabled?: boolean
}

/** Maps to the `addMailTemplate(template: MailTemplate!)` mutation. */
export type TenantMailTemplate = MailTemplate

/**
 * A per-role MFA / session policy. `project` is a project slug, required for
 * `scope: 'project'` and rejected for `scope: 'global'` (validated server-side).
 *
 * Unlike identity providers there is no server-side slug, so entries are matched
 * against existing rows by `scope` + `project` + the `roles` **set** (order does
 * not matter). Editing `roles` therefore reads as a different policy: a new row
 * is created and the old one is left in place — see `TenantConfigApplier`.
 */
export type TenantAuthPolicy = AuthPolicyInput

export interface TenantCustomRoleRoleConstraint {
	/** Exhaustive: every role observed at the constrained position must appear here. Not a filter, and there is no `denied` counterpart. */
	readonly allowed: readonly string[]
}

export interface TenantCustomRoleTarget {
	readonly globalRoles: TenantCustomRoleRoleConstraint
	readonly projectMemberships: 'none' | 'any'
}

export interface TenantCustomRoleRoleInputConfig {
	readonly roles: TenantCustomRoleRoleConstraint
}

export interface TenantCustomRoleTargetConfig {
	readonly target: TenantCustomRoleTarget
}

export interface TenantCustomRoleMutationConfig extends TenantCustomRoleRoleInputConfig, TenantCustomRoleTargetConfig {
	readonly allowSelf: boolean
}

export interface TenantCustomRoleGlobalApiKeyConfig extends TenantCustomRoleRoleInputConfig {
	/** Custom roles may not create keys trusted to forward client info. */
	readonly allowTrustForwardedClientInfo: false
}

export interface TenantCustomRoleChangeProfileConfig extends TenantCustomRoleTargetConfig {
	readonly fields: {
		readonly allowed: readonly ('name' | 'email')[]
	}
}

export interface TenantCustomRoleCreateSessionTokenConfig extends TenantCustomRoleTargetConfig {
	readonly session: {
		readonly maxExpirationMinutes: number
		readonly allowTrustForwardedClientInfo: boolean
	}
}

export interface TenantCustomRoleMailTemplateConfig {
	readonly global: boolean
	readonly projects: readonly string[]
	readonly types: readonly MailType[]
}

export type TenantCustomRoleConfigFreePermission =
	| 'system:configure'
	| 'system:viewConfig'
	| 'system:viewAuthLog'
	| 'person:view'
	| 'person:list'
	| 'entrypoint:deployEntrypoint'
	| 'apiKey:list'
	| 'idp:disable'
	| 'idp:enable'
	| 'idp:list'
	| 'customRole:view'
	| 'identity:viewPermissions'

export type TenantCustomRoleTargetPermission =
	| 'person:disable'
	| 'person:forceSignOut'
	| 'person:resetMfa'
	| 'person:viewSessions'
	| 'person:viewIdp'
	| 'person:changePassword'

export type TenantCustomRoleMutationPermission =
	| 'identity:addGlobalRoles'
	| 'identity:removeGlobalRoles'

export type TenantCustomRoleMailTemplatePermission =
	| 'mailTemplate:add'
	| 'mailTemplate:remove'
	| 'mailTemplate:list'

/**
 * A custom-role grant discriminated by `permission`. Configured permissions
 * require their exact action-specific config; config-free permissions reject it.
 */
export type TenantCustomRoleGrant =
	| {
		readonly permission: TenantCustomRoleConfigFreePermission
		readonly config?: never
	}
	| {
		readonly permission: 'person:signUp'
		readonly config: TenantCustomRoleRoleInputConfig
	}
	| {
		readonly permission: TenantCustomRoleTargetPermission
		readonly config: TenantCustomRoleTargetConfig
	}
	| {
		readonly permission: 'person:changeProfile'
		readonly config: TenantCustomRoleChangeProfileConfig
	}
	| {
		readonly permission: 'person:createSessionToken'
		readonly config: TenantCustomRoleCreateSessionTokenConfig
	}
	| {
		readonly permission: TenantCustomRoleMutationPermission
		readonly config: TenantCustomRoleMutationConfig
	}
	| {
		readonly permission: 'apiKey:createGlobal'
		readonly config: TenantCustomRoleGlobalApiKeyConfig
	}
	| {
		readonly permission: TenantCustomRoleMailTemplatePermission
		readonly config: TenantCustomRoleMailTemplateConfig
	}

export interface TenantCustomRoleConfig {
	readonly description?: string | null
	readonly grants: readonly TenantCustomRoleGrant[]
}

/** A literal claim key XOR explicit path segments — never a dot-path fallback. */
export type TenantWorkloadIdentityConditionTarget =
	| { readonly claim: string; readonly path?: never }
	| { readonly path: readonly string[]; readonly claim?: never }

/** Exactly one operator; empty operands are rejected by the server. */
export type TenantWorkloadIdentityConditionOperator =
	| { readonly equals: string | number | boolean }
	| { readonly in: readonly (string | number)[] }
	| { readonly startsWith: string }
	| { readonly arrayContains: string }

export type TenantWorkloadIdentityCondition = TenantWorkloadIdentityConditionTarget & TenantWorkloadIdentityConditionOperator

export interface TenantWorkloadIdentityMembership {
	readonly project: string
	readonly role: string
	readonly variables?: readonly { readonly name: string; readonly values: readonly string[] }[]
	/** The assume-membership envelope (`Acl.MembershipMatchRule`): the only assumption authority for this trust. */
	readonly assumeMembership?: Acl.MembershipMatchRule
}

/**
 * A workload identity trust: tokens of `issuer` minted for `audience` that satisfy every condition
 * authenticate as this trust's own identity. The record key is the trust slug.
 */
export interface TenantWorkloadIdentityConfig {
	readonly issuer: string
	readonly audience: string
	/** Every condition must match; one must pin an anchor claim with `equals` or `in`. */
	readonly conditions: readonly TenantWorkloadIdentityCondition[]
	/**
	 * Claims whose exact value names a principal of the issuer; defaults to `['sub']`. On an issuer shared by many
	 * tenants (GitHub Actions, GitLab.com) only a claim that names one repository or project is safe here.
	 */
	readonly anchorClaims?: readonly string[]
	/** Claims recorded in the auth log on a successful sign-in, at most 10. */
	readonly auditClaims?: readonly string[]
	/** Accepted JWT `typ` header values; `null` accepts a token without the header. Defaults to `JWT`, `null`. */
	readonly typ?: readonly (string | null)[]
	/** Asymmetric algorithm allowlist; defaults to `ES256`, `RS256`. */
	readonly signingAlgs?: readonly string[]
	/** Overrides OIDC discovery. */
	readonly jwksUri?: string
	/** Accept an `aud` array containing the audience. Every other listed audience can then replay the token. */
	readonly acceptAudienceArray?: boolean
	/** Require a DPoP-bound token and a proof per request. */
	readonly requireDpop?: boolean
	/** Seconds; default 3600, at most 86400. */
	readonly maxTokenLifetime?: number
	readonly trustForwardedInfo?: boolean
	readonly description?: string
	/** Tenant roles of the trust identity. */
	readonly roles?: readonly string[]
	readonly memberships?: readonly TenantWorkloadIdentityMembership[]
	/** A tombstone: keeps the definition, disables the trust. */
	readonly disabled?: boolean
}

/**
 * Declarative tenant configuration. Applied idempotently by
 * `contember tenant:apply`.
 */
export interface TenantConfig {
	config?: TenantGlobalConfig
	/** Identity providers keyed by slug. */
	identityProviders?: Record<string, TenantIdpConfig>
	mailTemplates?: TenantMailTemplate[]
	authPolicies?: TenantAuthPolicy[]
	/** Custom roles keyed by slug. Missing roles are created; existing roles are replaced. */
	customRoles?: Record<string, TenantCustomRoleConfig>
	/**
	 * Workload identity trusts keyed by slug. Unlike the other sections this one is authoritative:
	 * a trust missing from a present block is disabled, and `{}` disables every trust. Leave the key
	 * out to keep the trusts unmanaged.
	 */
	workloadIdentities?: Record<string, TenantWorkloadIdentityConfig>
}

/**
 * Type-safe helper for authoring a `tenant.config.ts`. Returns the config
 * unchanged — it exists only to provide editor autocompletion and type
 * checking.
 *
 * ```ts
 * import { defineTenantConfig } from '@contember/cli'
 *
 * export default defineTenantConfig({
 *   config: { password: { minLength: 8 } },
 * })
 * ```
 */
export const defineTenantConfig = (config: TenantConfig): TenantConfig => config
