---
title: Outgoing request guard
description: Restrict the requests the engine sends to URLs chosen by project deployers and tenant admins (Actions webhooks, OIDC identity providers, the tenant webhook mailer) to public HTTPS endpoints.
---

The engine sends HTTP requests to URLs that are not part of its own configuration:

- [Actions](../actions/definition.md) webhooks, whose URL comes from the project schema;
- [OIDC identity providers](../tenant/idp.md): discovery, token, userinfo and JWKS requests to the configured `url` and the endpoints its discovery document names;
- the tenant mailer when it sends mail through a webhook (`mailer.webhook` in the tenant config, `TENANT_MAILER_WEBHOOK`) instead of SMTP.

On a shared deployment, whoever can deploy a schema, configure an identity provider or set the mailer webhook chooses where these requests go, including addresses that are only reachable from inside the engine's network. The outgoing request guard limits them to public HTTPS endpoints.

The guard is **off by default**: requests go wherever the URL points, as in earlier versions.

## Configuration

```bash
CONTEMBER_EGRESS_GUARD=true
# optional
CONTEMBER_EGRESS_ALLOW_HTTP=true
CONTEMBER_EGRESS_ALLOWLIST=hooks.internal.example,10.20.0.0/16
```

or in the server config:

```yaml
server:
  egress:
    guard: true
    allowHttp: false
    allowlist:
      - hooks.internal.example
      - 10.20.0.0/16
```

| Option | Env variable | Meaning |
|---|---|---|
| `guard` | `CONTEMBER_EGRESS_GUARD` | Enables the guard. Without it, the other options have no effect. |
| `allowHttp` | `CONTEMBER_EGRESS_ALLOW_HTTP` | Also allows `http://` URLs. Off by default: only `https://` is allowed. |
| `allowlist` | `CONTEMBER_EGRESS_ALLOWLIST` | Host names, IP addresses and CIDR ranges (comma-separated in the env variable) that are exempt from the address check. A host name entry matches the URL host exactly. |

An invalid allowlist entry stops the engine at startup.

The guard needs Node.js, which the default images (`<version>`, `<version>-node-alpine`, `<version>-node-debian`) run, or Bun 1.4 and newer. The `-bun-alpine` and `-bun-debian` images of this release line run Bun 1.3, which cannot send the guarded requests: there the engine does not start with the guard on.

## What the guard refuses

With the guard on, a request is refused when:

- the URL is not `https://` (or `http://` with `allowHttp`), or it carries a user name or password;
- any address the host resolves to is not public: unspecified, private (`10/8`, `172.16/12`, `192.168/16`), shared (`100.64/10`), loopback, link-local (including cloud metadata endpoints at `169.254.169.254`), multicast, documentation, benchmarking and reserved ranges, and in IPv6 everything outside global unicast (`2000::/3`), including IPv4-mapped, unique-local and link-local addresses.

The address is checked when the connection opens, against the address actually used, so a host name that resolves to a public address at one moment and a private one at the next cannot bypass it. Every redirect of a webhook is checked again the same way; a redirect from an identity provider is never followed.

A refused webhook is a failed delivery: it is recorded in the event log with the reason and retried like any other failure. A refused identity provider request fails the sign-in. A refused mailer webhook means the mail is not sent; the failure is logged as `Mail sending failed` and the request that sends the mail (for example a password reset) succeeds, as it does when an SMTP server is unreachable.

If the guard is on and the mailer webhook is an internal or `http://` endpoint, add its host to `allowlist` (and set `allowHttp`) before turning the guard on, or mail stops being sent. The allowlist is shared, so the host is then exempt for Actions webhooks and identity providers too.

## Refusal log

Every refused request is logged once, as a `warn` line with the constant message `Egress guard refused a request`, so an alert can match it. The refused request still fails as described above. The line carries:

| Field | Meaning |
|---|---|
| `purpose` | `webhook` (Actions), `oidc` (identity provider, including JWKS) or `mailer` (tenant webhook mailer). |
| `reason` | `private-address`, `metadata-address` (a cloud instance metadata endpoint such as `169.254.169.254`), `scheme`, `credentials`, `redirect` (a redirect the request did not allow, or too many), `unresolved`, `invalid-url` or `unexpected-status`. |
| `host` | Host name of the refused URL or redirect hop, without port, path or query. |
| `address` | The refused resolved address, for an address refusal. |
| `addressClass` | Its class: `private`, `loopback`, `link-local`, `shared`, `unique-local`, `multicast`, `documentation` and so on. |
| `errorMessage` | The guard's error text. |

The line also carries the attributes of the logger in scope: `project` for an Actions webhook, and `projectGroup` and the request attributes for a tenant API request. URL paths, queries and headers are never logged, since they may carry credentials.

## Local development

Webhooks, mailer webhooks and identity providers in local development usually run on `localhost` or a Docker host. Leave the guard off there, or turn it on with the local hosts allow-listed:

```bash
CONTEMBER_EGRESS_GUARD=true
CONTEMBER_EGRESS_ALLOW_HTTP=true
CONTEMBER_EGRESS_ALLOWLIST=localhost,host.docker.internal,172.16.0.0/12
```
