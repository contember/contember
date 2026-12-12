# engine-http

Koa-based HTTP/WebSocket layer that routes requests to Content, System, and Tenant GraphQL APIs. Handles multi-tenancy, authentication, project resolution, and monitoring.

## Request Flow

```
HTTP Request → Koa middleware (compress, JSON body parse, CORS)
  → Route matching (path-to-regexp)
  → ProjectGroupResolver (tenant from domain/header)
  → Authenticator (Bearer token via ApiKeyManager)
  → API Controller (Content/System/Tenant/Import/Export)
  → GraphQL execution (with LRU-cached parsed documents)
  → Response (JSON, optional Server-Timing header in debug mode)
```

The global body parser (`application/requestBody.ts`) parses JSON only. Do not add form, multipart or text parsing there:
a same-site HTML form sends those without a CORS preflight. A route that must accept a form reads it with `readFormBody`
(only `/oidc/backchannel-logout`, per the OIDC spec).

## Routes

- `/content/:projectSlug/:stageSlug` — Content GraphQL API (CRUD with ACL)
- `/system/:projectSlug` — System API (migrations, schema, stages)
- `/tenant` — Tenant API (auth, users, projects, memberships)
- `/oidc/backchannel-logout` — OIDC Back-Channel Logout receiver (public; the IdP POSTs a signed `logout_token`, target provider selected via `?provider=<slug>`)
- `/import`, `/export` — NDJSON data transfer
- `/actions/:projectSlug` — Actions API (from plugin)
- `/panel/...` — management panel and its own API mount (from plugin); plugins add their API to it
  through the `panelApiMount` service, see `application/PanelApiMount.ts`
- `/health` — Internal health check

## Container Hierarchy

- `MasterContainer` — singleton, created at startup. Holds all factories, registers routes and plugins.
- `ProjectGroupContainer` — per tenant. Holds `TenantContainer` (tenant DB, auth), `SystemContainer`, `ProjectContainerResolver`.
- `ProjectContainer` — per project (cached by slug). Holds write/read DB connections, system DB context, content schema resolver.

## Multi-Tenancy

Two resolution modes:
1. **Domain mapping**: `projectGroup.domainMapping = '{group}.example.com'` — extracts tenant from subdomain
2. **Config header**: `projectGroup.configHeader` — Base64-encoded (optionally encrypted) config in request header

## Key Files

- `application/application.ts` — Koa app, route registration, request lifecycle
- `application/forceHttpOk.ts` — opt-in `X-Contember-Force-Ok` header that coerces GraphQL API responses to HTTP 200 (errors stay in the JSON body); gated by `http.responseStatusHeader` config
- `MasterContainer.ts` — DI container factory with all service definitions
- `content/GraphQlSchemaFactory.ts` — per-role-combination content schema cache; builds on the engine `ContentGraphQLEngineResolver` picks for the project (graphql-js by default, graphql-json for `contentApi.graphqlJsonProjects` or when `contentApi.graphqlEngine` says so). The engine is part of the cache key.
- `content/ContentRequestLog.ts` — opt-in sample of content requests (query, variables, roles, status) for listed projects, bounded by an absolute `until` (holds across restarts and workers) and a per-process `maxRequests`, written to `contentApi.requestLog.file`. Variables are client data: never default it on, never write it to stdout or the logger.
- `application/forcePrimary.ts` — `X-Contember-Force-Primary`, honoured only when `contentApi.forcePrimaryHeader` is enabled; parsed once per request into `context.forcePrimary`; the API key lookup follows it on every route, and so does the project lookup (`ProjectContextResolver`, export). The tenant API's `ProjectSchemaResolver` falls back to the primary when the replica lacks the project, and an import always looks the project up on the primary
- `content/ContentApiControllerFactory.ts` — Content API: schema resolution, membership check, GraphQL execution; under `context.forcePrimary` also reads content, stage, schema and the identity's project memberships from the primary, and marks mutations of projects with a read replica (`X-Contember-Mutation`); the Tenant API marks its mutations when the tenant database has a read replica
- `projectGroup/ProjectGroupResolver.ts` — Tenant resolution
- `common/Authorizator.ts` — Token verification
- `config/configSchema.ts` — Server config validation schema
