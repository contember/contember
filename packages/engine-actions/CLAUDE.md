# engine-actions

Event-driven webhook system. Captures entity changes, queues events, and dispatches them to external HTTP endpoints with retry logic.

## Trigger Types

- **BasicTrigger**: Direct CRUD operations (create, update on specific fields, delete)
- **WatchTrigger**: Deep change tracking through relations — fires when any watched nested field changes

## Architecture

```
Entity mutation → EventManager listeners (TriggerHandler)
  → TriggerPayloadManager accumulates events
  → TriggerPayloadPersister saves to actions_event table (before commit)
  → DispatchWorkerSupervisor runs ProjectDispatcher per project
  → EventDispatcher.processBatch() fetches queued events
  → WebhookTargetHandler sends HTTP POST to target URL
```

## Event Lifecycle

States: `created` → `processing` → `succeed` | `retrying` → `failed` | `stopped`

- 10-minute ACK timeout on processing
- A delivery's outcome (`succeed`, `retrying`, `failed`), the unknown-target failure and the undefined-variable hold are
  written only to rows still in `processing`, so a `stopEvent` during the delivery wins. `persistProcessed` runs at read
  committed on purpose: under repeatable read, a stop committing mid-write fails the batch with a serialization error.
  Covered against PostgreSQL by `tests/cases/integration` (run by the CI `test-db` job).
- An event claimed again while an earlier attempt still runs (its ACK timeout expired, or a `retryEvent` requeued it and
  another worker claimed it) is `processing` again; each claim sets a new `visible_at`, and `markSucceed`/`markFailed`
  match the claimed row's `visible_at`, so the earlier attempt's outcome is dropped. The undefined-variable hold still
  requeues by id only.
- Exponential backoff: 5s initial, 2x multiplier, max 10 attempts
- Pessimistic locking with `FOR NO KEY UPDATE SKIP LOCKED` for concurrent dispatch
- An undefined variable (`UndefinedVariableError` from `WebhookTargetHandler`) is no delivery attempt: the dispatcher
  holds the target's due events back for 10 minutes (`EventsRepository.holdForUndefinedVariables`, state and
  `num_retries` unchanged, one deduplicated log entry carrying `undefinedVariables`). An event arriving meanwhile joins
  the existing hold (same `visible_at`, logged at debug), so held rows are rewritten and warned about once per interval,
  not per new event. `setVariables` releases them at once (`resumeHeldForUndefinedVariables` + `pg_notify`); the dispatcher
  re-reads variables after holding, so a `setVariables` racing the hold still releases it. Env and schema changes are
  picked up at the next re-check.

## Webhook Target

- Configurable: URL, headers, timeout (default 30s), batch size, max attempts
- Variable interpolation in URL/headers: `{{variableName}}`
- Response: optional `{ failures: [{ eventId, error }] }`
- Payload wrapped in meta envelope (eventId, transactionId, identity, timestamps, retries)

## Variables

`{{name}}` in a target's URL or headers, resolved at dispatch time from two sources:

- rows in `actions_variable`, written by the `setVariables` mutation
- the engine environment — `<PROJECT>_ACTIONS_VARIABLE_<NAME>`, falling back to `DEFAULT_ACTIONS_VARIABLE_<NAME>`,
  with the project part built by `projectNameToEnvName` (the same convention as `%project.env.X%`)

An environment value overrides a row of the same name and is neither readable nor writable through the API:
`listVariables` reports it as `source: ENVIRONMENT` with a `null` value and `setVariables` rejects it, so its
only owner is the secret store it came from. Only `fetchVariables` (dispatch) ever sees it. The env map reaches
`VariablesManager` as the master container's `env` service; the project slug comes from `ProjectDispatcher`
(worker) or `ActionsContext` (API).

## GraphQL API (mounted at `/actions/:projectSlug`)

Mutations: `processBatch`, `retryEvent`, `stopEvent`, `setVariables` (MERGE/SET/APPEND_ONLY_MISSING)

Queries: `failedEvents`, `eventsToProcess`, `eventsInProcessing`, `event`, `variables`

Also mounted at `/panel/api/actions/:projectSlug` via the `panelApiMount` service when the management
panel is served, which is what makes the API reachable from the panel UI.

## Observability (`ActionsMetrics`)

Cheap in-memory Prometheus metrics (no table polling), registered onto the engine's shared registry
via `getMasterContainerHook`, labelled by `contember_project_group` (`unknown` on an engine without project groups)
and `contember_project`; a slug is unique only within its group:

- `contember_actions_events_enqueued_total` — inflow (from `TriggerPayloadPersister`, pre-commit)
- `contember_actions_events_succeeded_total` — terminal success
- `contember_actions_delivery_attempts_failed_total` — failed webhook attempts (incl. retries, and attempts of events stopped meanwhile)
- `contember_actions_events_failed_total` — terminal failures (retries exhausted or unknown target)
- `contember_actions_worker_heartbeat_timestamp_seconds` — gauge set each loop iteration; staleness ⇒ stuck/dead worker
  (series removed by the supervised worker from `ProjectDispatcherFactory.create` when it ends, also mid restart backoff after a crash;
  only by the worker that wrote it last, so an ending worker keeps its replacement's series;
  in cluster mode the newest timestamp of all processes, so a live worker hides a stalled one of the same project)
- `contember_actions_worker_crashed_total` — dispatch-loop crashes (each auto-restarted by the supervisor)

A project missing from the tenant after a `project_updated` reload loses all its series (`ActionsMetrics.removeProject`);
a project with the same slug in another group keeps its own.
This happens only in the process that runs the dispatch worker. In cluster mode the processes serving HTTP count
`enqueued` themselves and keep that series, no longer growing, until they restart.

Backlog is *estimated* as a trend: `enqueued − succeeded − failed` (rate comparison; the absolute value
drifts across restarts and ignores manual retry/stop — query `actions_event` for an exact depth).

The `ProjectDispatcher` idle wait is capped at `MAX_IDLE_SLEEP_MS` (30s) even when the queue is empty,
so a lost `pg_notify` self-heals and the heartbeat keeps refreshing while idle.
On shutdown, `end()` waits at most `END_TIMEOUT_MS` (10s) for an in-flight batch; events it abandons
stay in processing and are delivered again after the ACK timeout.

### Log

Metrics say *how many*; the log says *which event, which target, why*. Every way a delivery can fail
emits a line, so a target that rejects everything is visible without querying `actions_event`. The
level splits on whether an operator has to act: `error` for a terminal state nothing will retry,
`warn` for a failed attempt that still has attempts left.

| Level | Message | Emitted from |
|---|---|---|
| `warn` | `Webhook request failed: <redacted reason>` — request never completed, e.g. DNS, timeout | `WebhookTargetHandler.handle` |
| `warn` | `Webhook target responded with an error status` | `WebhookTargetHandler` non-2xx branch |
| `warn` | `Webhook target reported failed events` | per-event `failures` in a 2xx response |
| `warn` | `Webhook target reported failures for event ids outside the batch` | `failures` naming unknown ids |
| `warn` | `Webhook target returned a malformed response` | body is not the documented JSON shape |
| `warn` | `Webhook target references an undefined variable, its events wait until it is set` | `EventDispatcher`, once per target per re-check (debug for an event joining the hold), names only |
| `error` | `Action event failed permanently, no attempts left` | `EventsRepository.persistProcessed` |
| `error` | `Action event failed permanently, its target is not in the schema` | `EventsRepository.fetchBatch` |

**Never log a credential.** The target is identified by `name` only — its URL and headers carry
interpolated variables, which is where tokens live. The request body, a 2xx response payload and the
parser message (which quotes the payload) stay out too; they are already kept per event in
`actions_event.log`. The one exception is the body of a non-2xx response, the only place a target says
why it failed: the error-status line carries it as `response`, run through `redactRequestError` (an
error page may echo the request URL or a header) and then cut to 500 characters. Such a body may still
echo part of the event payload (validation errors often quote their input); that is accepted, bounded
by the cut. The unit tests assert the log attributes with an exact match precisely so a later edit
cannot quietly add anything else.

The `response` stored in `actions_event.log` is capped at 4096 characters, so a large error page does
not grow the row by its full size on every retry. Both cuts are marked with the length of the text
they cut, which for the log is the body after redaction.

A request error may quote the resolved URL or a header value (Node's fetch rejects any URL with
credentials and quotes it raw), so it is logged as a `WebhookRequestError` without its cause, and both
the logged and the stored reason go through `redactRequestError`. It first replaces the resolved URL,
every header value and every interpolated variable value, also in their HTTP-whitespace-trimmed form
(fetch quotes an invalid header value trimmed), percent-encoded and with `/` escaped as `\/` (JSON
encoders), and the path, query and each query value of an http(s) URL on their own (a server often quotes only the path,
where a token written into the target URL lives). Then any URL still quoted keeps only its scheme, host and
port. Known values go first because a password with `@` or `/` ends a URL's authority early. Every such
value is replaced, short or static ones included: an over-redacted reason beats a leaked token.

### Traces

When telemetry is enabled (`telemetry.traces` in server config), each processed batch runs as an
`actions.dispatch` consumer span (project, target name, batch id, event count, result counts, `held` when an undefined variable holds the target back) with a
`webhook` client span around the HTTP call — idle queue polls emit no spans. The outgoing webhook
request carries a W3C `traceparent` header pointing at the webhook span (`propagateToWebhooks`
config, default on; a target-configured header of any letter case wins). The same credential rule
applies to spans: target `name` and status code only, never the resolved URL or headers.

## Plugin Integration

Implements `Plugin` interface with:
- `getExecutionContainerHook()` — attaches TriggerHandler to EventManager per request
- `getMasterContainerHook()` — adds dispatch worker, HTTP/WebSocket routes
- `getSystemMigrations()` — creates `actions_event`, `actions_variable` tables
