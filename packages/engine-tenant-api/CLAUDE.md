# engine-tenant-api

Identity, authentication, and project management API.

## Authentication

- **Sign-up** (`SignUpManager`): Create identity + person with email validation, password strength checking, bcrypt hashing
- **Sign-in** (`SignInManager`): Password verification with rate limiting (configurable backoff), OTP/2FA support, creates session API key (default 30min expiry)
- **IDP** (`IDPSignInManager`): OIDC, Facebook, Apple sign-in via `openid-client`. Init → redirect → callback flow with auto sign-up option. Supports RP-initiated (front-channel) Single Logout — `signOut` returns `logoutUrl` for federated sessions. **Claim mapping** (A09, `IDPClaimSyncService`): an IdP's `configuration.claimMapping.rules` maps provider claims to **project memberships** (project role + membership variables) at sign-in and on OIDC session refresh — project memberships only, never global/tenant roles
- **Passwordless** (`PasswordlessSignInManager`): Magic link flow via email tokens with optional MFA
- **IdP-only authentication** (`LocalAuthDisablingIdpsQuery`): with `options.disableLocalAuthentication` on a provider, a person linked to it loses every local authentication path — password sign-in and passwordless sign-in answer `IDP_REQUIRED`, and `createResetPasswordRequest` reports ok but sends no mail. The `person_identity_provider` link is the marker (not `person.idp_only`, which is written at auto-sign-up but enforced nowhere), so it also covers a person who predates the provider and was linked by e-mail matching. A **disabled** provider does not count: turning the provider off restores local authentication for everyone linked to it, which is the break-glass for an IdP outage. Permanent API keys are unaffected — they hold their own identity with no person. `disconnectMyIdentityProvider` refuses such a link with `IDP_REQUIRED`, even while the provider is disabled — the link is what enforces the policy, so the person it binds must not be able to remove it
- **API Keys**: Three types (`ApiKeyType` enum) — `SESSION` (short-lived, surfaced as `Identity.sessions`), `PERMANENT` (integrations), `ONE_OFF` (sign-up flows)
- **Email verification & email change** (`EmailVerificationManager`, `EmailChangeManager`): optional per-account e-mail verification at sign-up (`ConfigSignup.requireEmailVerification`) and a confirm-by-token flow for user-initiated address changes (`ConfigEmailChange.requireVerification`)

### Multi-factor authentication

- **TOTP** (`OtpManager`, `OtpAuthenticator`): authenticator-app 2FA — prepare/confirm/disable, surfaced as `Person.otpEnabled`
- **Email OTP** (`EmailOtpManager`): e-mail one-time-password 2FA (`initEmailOtp` / `confirmEmailOtp` / `disableEmailOtp`), surfaced as `Person.emailOtpEnabled` — independent of TOTP, so a UI can show each method separately. Code dispatch is rate-limited per person (`ConfigRateLimits.emailOtpPerPerson`, enabled by default)
- **Backup codes** (`BackupCodeManager`): one-shot recovery codes issued on MFA enrollment; `regenerateBackupCodes` reissues them
- **Auth policies** (`AuthPolicyManager`, `AuthPolicyResolver`): per-role MFA / session policy (global or project-scoped) via `createAuthPolicy` / `updateAuthPolicy` / `deleteAuthPolicy` and the `authPolicies` query. With no rows configured, MFA enforcement is inert. Gated by `system:configure`
- **Login risk / anomaly detection** (`LoginRiskAnalyzer`, A03): opt-in (off by default). Scores each successful login against the person's recent successful logins using trusted-proxy signals (country geo header, user-agent fingerprint, IP/IP-prefix); score thresholds trigger an informational `UNUSUAL_LOGIN` email or step-up email-OTP. Configured under `ConfigLogin.anomalyDetection`
- Admin MFA/session operations: `resetPersonMfa`, `forceSignOutPerson`, `disablePerson`, `revokeSession` (and `Identity.sessions` listing)

## Project & Membership Management

- `ProjectManager`: Create projects with secrets, deploy tokens, and initial admin membership
- `ProjectMemberManager`: Add/update/remove project memberships. SUPER_ADMIN and PROJECT_ADMIN get implicit admin role on all projects.
- `InviteManager`: Invite users by email with configurable password setup method (CREATE_PASSWORD, RESET_PASSWORD, EMAIL_ONLY)

## Read / listing queries

GraphQL read fields whose visibility is enforced per-caller (the resolver returns an empty list rather than throwing when the caller lacks visibility, so batched queries don't abort on one forbidden target):

- **`Query.persons(filter, limit, offset): [Person!]!`** — tenant-wide person listing. SUPER_ADMIN and PROJECT_ADMIN hold `person:list` and list everyone; callers without it are scoped to **exactly the members reachable via `project.members`** — for each project the caller may view members of, the resolver resolves the visible members through `ProjectMemberManager.getProjectMembers` (which applies per-membership-**role** filtering via `filterMemberships`), then lists only those identities. So a caller whose `tenant.view` ACL rule is restricted to some roles sees only those members (not the whole membership). `filter` matches by email (case-insensitive), `personId`, or `identityId`. Pagination is capped server-side in `PersonsQuery` (default 100, max 1000; negative values clamp to 0) so an unbounded `limit` can't dump the whole table. The listing uses a slim projection (`PersonQueryBuilderFactory.createPersonListQueryBuilder`) that omits `password_hash` / TOTP secrets. Resolver `query/PersonQueryResolver.ts`, model `queries/person/PersonsQuery.ts`.
- **`Project.apiKeys: [ApiKey!]!`** — project-scoped permanent keys (excludes SESSION/ONE_OFF and global keys). Gated by `project.view members` (`PROJECT_VIEW_MEMBER`). Resolver `types/ProjectTypeResolver.ts`, model `queries/apiKey/ApiKeyListQuery.ts` (`ProjectApiKeysQuery`).
- **`Query.globalApiKeys: [ApiKey!]!`** — global permanent keys (identity with no project membership, i.e. from `createGlobalApiKey`). Gated by `apiKey:list` (`API_KEY_LIST`). Resolver `query/ApiKeyQueryResolver.ts`, model `GlobalApiKeysQuery`.
  - The enriched `ApiKey` type carries `description`, `type` (`ApiKeyType`), `enabled`, `createdAt`, `lastUsedAt`, `expiresAt`; mapped in `responseHelpers/ApiKeyResponseFactory.ts`. A key's project memberships (for cloning when re-issuing) are reachable lazily via `apiKey.identity.projects`.
- **`Project.secrets: [ProjectSecretInfo!]!`** — secret KEYS + timestamps only, **never the values**. Gated by `project:viewSecrets` (`PROJECT_VIEW_SECRETS`). Resolver `ProjectTypeResolver.secrets` → `SecretsManager.listSecretKeys` → model `queries/project/ProjectSecretKeysQuery.ts`.
- Also note `Identity.sessions: [SessionInfo!]!` (own sessions always visible; others via `person:viewSessions`) and `Query.authLog` (`system:viewAuthLog`, PROJECT_ADMIN and SUPER_ADMIN by default).

## Permission introspection

`Identity.permissions` (`IdentityGlobalPermissions`) and `Project.permissions` (`ProjectPermissions`) report what the **calling** identity may do, evaluated through the same `permissionContext.isAllowed` the resolvers use. They exist because permission failure is not uniform — some reads answer empty, others throw, and every mutation throws — so a client cannot discover its own rights by trying. **Advisory only:** the resolvers still check everything, so a `true` grants nothing.

Resolvers: `types/IdentityTypeResolver.permissions` (tenant-wide; `null` for another identity whose roles the caller may not see) and `types/ProjectTypeResolver.permissions` (project-scoped, asked through `createProjectScope`). The membership-parameterized actions are asked with an empty membership list — the same coarse gate `Project.members` uses; which roles may actually be granted is still decided per membership at mutation time.

When adding a flag, add it to both the SDL and the resolver, and remember `ProjectResponseFactory` — it carries the placeholder that satisfies the non-nullable `Project.permissions` field on parent objects the type resolver later replaces.

## Authorization

Tenant-level roles (`Roles.ts`): `LOGIN`, `PERSON`, `SUPER_ADMIN`, `PROJECT_CREATOR`, `PROJECT_ADMIN`, `ENTRYPOINT_DEPLOYER`, `PROJECT_MEMBER`, `SELF`. Permission actions are defined in `PermissionActions.ts` (resource + privilege, some parameterized by `roles` / `memberships`); static grants per role live in `PermissionsFactory.ts`.

- **`SUPER_ADMIN`** gets everything via a single wildcard grant (`resource: ALL, privilege: ALL`), so it implicitly satisfies every action including newly added ones.
- **`PROJECT_ADMIN`** is reached two ways: (a) **per-project**, granted dynamically inside a project scope (`ProjectScope.getIdentityAccess`) when the calling identity's membership in that project includes the project `admin` role — `PROJECT_MEMBER` + `PROJECT_ADMIN` are then unioned into the access node *for that project only*; or (b) as a **global** tenant role held in `identity.roles`, in which case `ProjectMemberManager.getImplicitProjectMemberships` grants implicit project `admin` membership on **all** projects (same as global `SUPER_ADMIN`). Its parameterized grants use dedicated verifier functions: valid custom roles are assignable, while `super_admin` and `project_creator` remain protected.
- `LOGIN` / `PERSON` cover the unauthenticated sign-in actions and the self-service actions of a signed-in person, respectively.
- **Custom roles** (`custom_role` table): runtime-defined global roles carrying explicit JSONB grants (`createCustomRole` / `updateCustomRole` / `deleteCustomRole`, gated by `customRole:manage` — held by SUPER_ADMIN and a global PROJECT_ADMIN, never grantable; PROJECT_ADMIN's verifier refuses an update or delete while a holder of the role carries a `NON_DELEGABLE_TENANT_ROLES` role; listing and the grant-definition catalog via `customRoles` / `customRolePermissions`, gated by `customRole:view`). Assignment reuses `identity.roles`. `CustomRolePermissions.ts` is an explicit fail-closed registry limited to the PROJECT_ADMIN action surface; configured actions compile into the existing `Permissions.allow(..., verifier)` path. Strict action-specific JSON config uses `@contember/typesafe`; role constraints are an exhaustive `allowed` list (every role the target holds must appear in it), and `NON_DELEGABLE_TENANT_ROLES` in `Roles.ts` always protects `super_admin` / `project_creator` — for the static PROJECT_ADMIN verifiers and custom-role grants alike. Project creation and project/membership actions are absent; mail-template grants are the explicit project-aware exception and use exact project/type filters. `CustomRoleAuthorizator` wraps the static authorizator and **does not pass the `AuthorizationScope` down** — `Permissions.isAllowed` has no scope parameter, so any grant that could answer a project-scoped check would answer it for *every* project (unlike the equivalent static PROJECT_ADMIN grant, which `ProjectScope.getIdentityAccess` bounds). The cache therefore compiles two maps from the one query: the full one for `AuthorizationScope.Global` checks, and a restricted one for scoped checks holding only `PROJECT_BOUNDED_KINDS` — currently just `MAIL_TEMPLATE_SCOPE`, whose config carries its own exact project filter. A new configuration kind defaults to global-only, so it silently does nothing in a scoped context rather than escaping its bound. Definitions are loaded once per request — eagerly at context creation when the identity carries a non-builtin role, so no permission check has to query while holding a transaction open — and that cache is shared with derived identity contexts. Delete removes the definition and all assignments transactionally, freeing the slug; the audit entry is the trace. Create refuses a slug some identity already holds (`SLUG_ALREADY_ASSIGNED`) — only legacy free-form strings can match, since every assignment path (`RolesManager`, `SignUpManager`, `ApiKeyManager`) validates through `GlobalRoleValidator` inside its write transaction. Definition changes audit the canonical before/after grants.

Notable permission actions: `person:list` (`PERSON_LIST`, tenant-wide person listing), `apiKey:list` (`API_KEY_LIST`, global permanent keys), `project:viewSecrets` (`PROJECT_VIEW_SECRETS`, granted to PROJECT_ADMIN + SUPER_ADMIN), `project:viewMembers` (`PROJECT_VIEW_MEMBER`, also gates `project.apiKeys`), `person:viewSessions`, `system:viewAuthLog`, `system:configure`, `customRole:manage` / `customRole:view` (PROJECT_ADMIN may view and manage definitions; see Custom roles above).

## Architecture

CQRS pattern with Command/Query separation via `CommandBus` and `DatabaseQuery`. `TenantContainerFactory` creates `TenantContainer` with all services wired via DIC.

## Time / clock handling (security invariant)

**Any timestamp that participates in a time comparison must be both written and read on the database clock, and the comparison must be evaluated in SQL against `NOW()` — never a DB-stored value compared against a JS `Date`.** The DB is the single clock shared by every engine instance, so this is the only thing that's immune to app-vs-DB clock skew *and* skew between engine replicas. Routing everything through `providers.now()` instead would be weaker, not stronger (`providers.now()` is per-instance), and is impossible for column `DEFAULT NOW()`, triggers, and the system-api event store.

Concretely, for any security gate (rate-limit/backoff, token expiry, API-key expiry/idle, session revalidation throttle, MFA enrollment grace window):

- **Write** the timestamp on the DB clock — `new Literal('now() + make_interval(secs => ?)', [seconds])` for a future expiry, `new Literal('now()')` for "now", or rely on the column's `DEFAULT NOW()`.
- **Read/decide** in SQL — compute a primitive the app just branches on: a boolean (`expires_at <= now() AS is_expired`), a count against `occurred_at >= now() - make_interval(secs => ?)`, or a `retry_after_seconds`. The resolver/manager checks `is_expired` / `> 0`, it does not compare Dates.

Reference implementations: `RateLimitCountQuery` / `NextLoginAttemptQuery` (backoff), `PersonTokenQuery.is_expired` (token expiry), `ApiKeyByTokenQuery.is_expired/is_max_expired/is_idle_expired` (session gates; `last_used_at` is also written on the DB clock since it feeds `is_idle_expired`), `ClaimIdpRevalidationCommand` (revalidation throttle), `PersonRow.is_in_grace` + `SetMfaGraceUntilCommand` (MFA enrollment grace window).

`providers.now()` is retained **only** for app-clock uses that cannot weaken a security gate:

- **Non-compared (skew-neutral):** display/ordering timestamps (`issued_at`, `used_at`, `disabled_at`), response DTOs, and TOTP (RFC time-step, ±-tolerant by design).
- **Deliberate app-clock comparisons that are bounded write-rate optimizations, not gates:** the API-key prolong/tracking throttle (`ProlongApiKeyCommand`, `ApiKeyManager.shouldUpdateTracking`) compares `providers.now()` against the stored `expires_at` / `last_used_at` only to decide *whether* to write. The written value and the `is_expired` / `is_idle_expired` gates stay on the DB clock, and the idle gate folds in `PROLONG_THROTTLE_MS` of slack to cancel the throttle. Under clock skew the worst case is an extra write or — only if app-clock lag exceeds the entire `idle_timeout` — an over-eager, fail-closed session termination (→ re-auth); never a weakened gate. The IdP soft-refresh window is similarly compared against the IdP's own `idp_expires_at`, not a security boundary.

Note `created_at` is **not** an app-clock value: `person_auth_log.created_at` is `DEFAULT now()` (DB clock) and is itself a backoff input (`NextLoginAttemptQuery` / `NextMailAttemptQuery`), so it follows the DB-clock rule above. There is no lint rule enforcing any of this — keep new time gates on the DB clock by convention.

## Key Services

- `ApiKeyManager` — token creation, verification, prolongation. `verifyAndProlong` first consults `UnpersistedApiKeyManager` (configured root tokens, constant-time hash match, no DB row) and only then falls back to the `api_key` table lookup.
- `UnpersistedApiKeyManager` — verifies configured root tokens that are NOT stored in the DB (enables zero-write rotation); built from `tenantCredentials.rootTokens` / `rootTokenHashes`, resolves to a fixed virtual `super_admin` identity (`UNPERSISTED_ROOT_IDENTITY_ID`).
- `OtpManager` / `OtpAuthenticator` — TOTP 2FA setup/confirm/disable
- `EmailOtpManager` — e-mail OTP 2FA (init/confirm/disable); `BackupCodeManager` — MFA recovery codes
- `AuthPolicyManager` (+ `AuthPolicyResolver`) — per-role MFA / session auth policies
- `LoginRiskAnalyzer` — sign-in anomaly scoring (A03); see `RiskWeight` / `RiskAction`
- `AuthLogService` — writes `person_auth_log` audit entries (the `authLog` query reads them). IdP claim mapping (A09) adds the `idp_role_mapped` (before/after membership delta) and `idp_role_mapping_failed` (fail-open marker, no claim values) events, emitted from the resolver on sign-in (`IDPMutationResolver`) and directly from `IdpSessionRevalidator` on OIDC session refresh (the verify hot path, not a GraphQL resolver)
- `IDPClaimSyncService` — A09 claim→membership sync. Evaluates an IdP's `configuration.claimMapping.rules` against the provider claims and grants the resulting **project memberships** (never global roles). `syncPolicy` (`always`/`sticky`) and `unmatched` (`keep`/`remove`, vocabulary-bounded) control reconciliation. Two-layer validation shared with the direct add-member path via schema-utils `MembershipResolver` (config-time in `IDPManager.assertValidClaimMapping`; apply-time fail-closed backstop here). Fail-open on a malformed config; runs at sign-in and on OIDC refresh (`IdpSessionRevalidator`)
- `RateLimiter` — generic per-key rate limiting backed by `rate_limit_event` (per-IP windows, email-OTP-per-person, etc.)
- `EmailVerificationManager` / `EmailChangeManager` — e-mail verification and confirm-by-token address change
- `EmailValidator`, `PasswordStrengthValidator`, `HibpChecker` — input validation (HIBP = haveibeenpwned breach check)
- `PersonAccessManager` — disable person + cascade-invalidate their api keys
- `SecretsManager` — encrypted project secrets (`readSecrets`; `listSecretKeys` for key/timestamp listing without values)
- `ConfigurationManager` — tenant-wide config (signup, email change, password policies, login/backoff, passwordless, captcha, rate limits, anomaly detection)
- `UserMailer` — email notifications with Mustache templates (password reset, invitations, passwordless, email OTP, unusual login, verification)

## Database

Core tables (authoritative list = `snapshot.ts`): `identity`, `person`, `person_mfa` (MFA state incl. `email_otp_enabled` / `otp_activated_at`), `person_backup_code`, `api_key`, `person_token` (password-reset / passwordless / verification tokens), `project`, `project_membership`, `project_membership_variable`, `project_secret`, `identity_provider`, `person_identity_provider`, `idp_session`, `mail_template`, `person_auth_log` (audit log), `auth_policy` (per-role MFA/session policy), `custom_role` (runtime-defined global roles), `rate_limit_event` (anti-abuse rate limiting), `config`.

`Person.emailOtpEnabled` is mapped from `person_mfa.email_otp_enabled`; `Person.otpEnabled` from `person_mfa.otp_activated_at`.

## GraphQL schema (generated)

`src/schema/index.ts` is **generated** from the SDL in `src/schema/tenant.graphql.ts` via graphql-codegen — **do not hand-edit it**. Change the SDL (types, inputs, mutations, enums) and regenerate:

```bash
./scripts/graphql-codegen/run.sh engine-tenant-api
```

The script runs codegen in Docker and writes `src/schema/index.ts`. Its raw output uses semicolons / 2-space indent; the repo style is tabs / no semicolons, so run `bun run format` (dprint) afterwards to normalize the file. When adding a new SDL **type**, codegen also emits its `ResolversTypes` / `ResolversParentTypes` / `*Resolvers` entries — regenerating gets these right; hand-editing tends to miss them.

## Migrations & snapshot

Migrations live in `src/migrations/` (one `YYYY-MM-DD-HHMMSS-name.ts` per change, registered in `runner.ts`). `snapshot.ts` is a `pg_dump` of the schema that running ALL migrations produces — the runner uses it (`SnapshotMigrationResolver`) to bootstrap a fresh DB in one step instead of replaying every migration. **It is generated, not hand-edited, and must be regenerated whenever you add or change a migration**, otherwise a fresh DB drifts from an upgraded one (e.g. a missing index or a non-partial index).

Regenerate (works from any worktree; needs `docker compose up -d postgres` + local `bun install`):

```bash
./scripts/create-migrations-snapshot/run.sh tenant   # or: system
```

The script runs the migrations with local `bun` against the current checkout (so it picks up THIS branch's migrations, not whatever the engine container has mounted), auto-discovers the running postgres container, dumps the schema, and formats the result. Do NOT run migrations inside the `engine` container for this — it mounts the main repo, not your worktree.

Verify the snapshot matches the migrations by bootstrapping two fresh DBs — one with `CONTEMBER_MIGRATIONS_NO_SNAPSHOT=1` (replays migrations), one without (uses the snapshot) — and diffing `pg_dump` of both; they must be schema-identical.

**Migration order is forward-only.** The `migration-order` CI job (`scripts/migrations/check-migration-order.sh`, pure git, no DB) rejects any PR whose new migration filename sorts at or before the newest migration already on the base branch — otherwise a fresh DB and an upgraded DB would replay them in a different relative order. Rebasing an older branch onto a main that has gained a migration is what usually trips it, and `bun test`, `tsc` and a local snapshot regen all stay green. Check with `./scripts/migrations/check-migration-order.sh origin/main`; fix by re-timestamping — `git mv` the file to a current `YYYY-MM-DD-HHMMSS-<name>.ts`, update the import, key and position in `runner.ts`, then regenerate the snapshot. For additive, independent migrations it comes back byte-identical; verify with a zero-diff regen.

**The snapshot script discovers its database by container label** (`docker ps --filter label=com.docker.compose.service=postgres | head -n1`). With more than one compose project running it grabs whichever sorts first and dies on `role "contember" does not exist` — cleanly, with no writes, so it reads as broken tooling rather than the wrong database. Name it explicitly, and serialize concurrent runs because the script uses a fixed `migration_snapshot` database:

```bash
SNAPSHOT_PG_CONTAINER=contember-oss-postgres-1 ./scripts/create-migrations-snapshot/run.sh tenant
flock /tmp/contember-tenant-snapshot.lock ./scripts/create-migrations-snapshot/run.sh tenant   # when several jobs may run it at once
```

## Mocked SQL tests

`tests/cases/integration/mocked/**` assert against **exact** mocked SQL (`ExpectedQuery`). When a shared query changes shape on main, a branch that hard-codes the old SQL fails with `Expected query #1 does not match SQL` — with no textual conflict and no type error, so only `bun test` catches it. This is the classic post-rebase failure here (e.g. the person-by-identity query gaining the `person_mfa` join and the `totp_*` / `email_otp_enabled` / `mfa_grace_until` columns).

Copy the current SQL from the shared helper (`tests/cases/integration/mocked/sql/getPersonByIdentity.ts`) verbatim — whitespace and case are normalized by the `SQL` tag — and update the duplicated response columns. Better still, have such a helper reuse the shared one rather than duplicating it.

## Conventions for new tenant features

- **Audit at the resolver layer.** The one exception is `ApiKeyManager.verifyAndProlong`, a hot path that emits its own events.
- **`AuthActionType` enum values are added in the migration that wires their call site** (`ALTER TYPE ADD VALUE`), never reserved ahead of use. `authLogTypes.test.ts` checks against a real database that the enum has every value of `authActionTypes`. The auth-log payload column is `event_data`, plain `{ before, after }` JSON.
- **A new mail template ships its migration and its default template in the same PR.**
- **MFA TOTP must work without an encryption key.** With no `CONTEMBER_ENCRYPTION_KEY` the version-0 plaintext fallback applies; encryption engages when a key is present, gated by `providers.encryptionEnabled` (from `CryptoWrapper.enabled`).
- Existing behavior stays unchanged: new capability is gated by config or policy, with defaults matching today.
- **An SDL change reaches beyond this package.** `graphql-client-tenant` is generated from the SDL at build time and surfaces transitively in `react-client-tenant`, whose `build/api/react-client-tenant.api.md` **is** committed and checked by the `api-exporter` CI job. So adding a field can fail `ae:test` with "You have changed the API signature for this project" while `bun test` and `ts:build` pass — regenerate with `bun run ae:update` (Docker) and commit the diff.
