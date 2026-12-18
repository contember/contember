export const ASYMMETRIC_SIGNING_ALGS: readonly string[] = ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512', 'EdDSA']

export const DEFAULT_SIGNING_ALGS: readonly string[] = ['ES256', 'RS256']

/** A `null` element accepts a token without a `typ` header. */
export const DEFAULT_ACCEPTED_TYP: readonly (string | null)[] = ['JWT', null]

/** Claims every token must carry (RFC 8725 §3.11–§3.12); a trust's conditions add their own by matching them. */
export const REQUIRED_CLAIMS: readonly string[] = ['iss', 'sub', 'aud', 'iat', 'exp']

/** The OIDC subject is the issuer's principal identifier (OIDC Core §2), so it anchors a trust unless it declares otherwise. */
export const DEFAULT_ANCHOR_CLAIMS: readonly string[] = ['sub']

/** Claims verification itself checks or that differ per token; a condition on them selects no principal. */
export const VERIFIED_CLAIMS: readonly string[] = ['iss', 'aud', 'iat', 'exp', 'nbf', 'jti', 'cnf']

export const MAX_CLAIM_LIST_LENGTH = 10

export const MAX_CLAIM_NAME_LENGTH = 256

/** Conditions are evaluated on every request; the bounds keep a stored trust cheap to match. */
export const MAX_CONDITIONS = 20
export const MAX_IN_VALUES = 100

export const DEFAULT_MAX_TOKEN_LIFETIME_SECONDS = 3600

export const MAX_TOKEN_LIFETIME_SECONDS = 86_400

/** Accepted on `iat`, `nbf` and `exp`; far below any lifetime in play. */
export const CLOCK_TOLERANCE_SECONDS = 30
