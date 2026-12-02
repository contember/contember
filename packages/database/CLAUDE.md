# database

PostgreSQL abstraction layer wrapping `pg` with fluent immutable query builders, connection pooling, transactions, and typed error translation.

## Query Builders

All builders are **immutable** — each method returns a new instance.

- **SelectBuilder**: `.from()`, `.select()`, `.where()`, `.join()` / `.leftJoin()`, `.groupBy()`, `.orderBy()`, `.limit()`, `.distinct()`, `.with()` / `.withRecursive()`, `.lock()`, `.getResult(db)`
- **InsertBuilder**: `.into()`, `.values()`, `.onConflict()` (upsert), `.returning()`, `.from()` (INSERT FROM SELECT), `.execute(db)`
- **UpdateBuilder**: `.table()`, `.values()`, `.where()`, `.from()`, `.returning()`, `.execute(db)`
- **DeleteBuilder**: `.from()`, `.where()`, `.using()`, `.returning()`, `.execute(db)`
- **ConditionBuilder**: `.compare()`, `.compareColumns()`, `.in()`, `.exists()`, `.isNull()`, `.raw()`, `.and()`, `.or()`, `.not()`

## SQL Compilation

Builders compile to `Literal` objects (SQL string + parameters array). The `Compiler` handles schema context, CTE alias tracking, and `__SCHEMA__` placeholder replacement.

## Writing to a jsonb column

`JSON.stringify` the value before passing it to `InsertBuilder.values(...)`. `pg` serializes a JS **object** as JSON (correct for jsonb) but a JS **array** as a PostgreSQL array literal (`{...}`), which corrupts the column — an empty `[]` comes back as `{}`, no longer an array. Stringifying makes pg send text, which the implicit text→jsonb assignment cast parses correctly. `engine-actions`' `EventsRepository` does this for its `log` column.

This is invisible to a mapper unit test; cover a new raw jsonb write with an e2e assertion.

## Connection Management

- `Connection.create(config)` — pool-based (default 10 connections)
  - `retryStaleConnection` option: a scope whose connection, taken from the pool, was lost before the server answered anything (pooler or replica restart) runs again on another connection. Only for connections whose scopes may run twice; engine-http enables it for read replicas.
- `Connection.createSingle(config)` — single connection
- `connection.createClient(schema, queryMeta)` — creates `Client` with schema context
- `connection.withMaxConnections(n)` — returns a `ScopeLimitedConnection` view that caps how many pool connections may be acquired concurrently through it (one per top-level `scope`; nested scopes reuse the held connection and are not counted). Used per HTTP request so a single request cannot starve the shared pool.
- `client.transaction(callback)` — REPEATABLE_READ isolation, nested via SAVEPOINTs
- `client.locked(lockNumber, callback)` — PostgreSQL advisory locks

## Request Memory Budget

`client.withMemoryBudget(budget, { chargeRows })` binds a `RequestMemoryBudget` to the client's `EventManager`, because that is the only object every `scope`/`transaction`/savepoint already propagates. Binding has two levels:

- **Bound** (any `chargeRows`): every query of the client is refused with `RequestMemoryBudgetExceededError` once the budget is exhausted — in `Client.query`, in `Connection.scope` before and after `pool.acquire()` (a budget exhausted while waiting releases the healthy connection instead of disposing it), and in `AcquiredConnection.query`.
- **Charged** (`chargeRows: true`, the default): `AcquiredConnection.query` additionally accounts rows as they arrive and subscribes to `budget.onExceeded` so a sibling query still waiting for its first row is cancelled too.

- An `EventManager` inherits its parent's budget and charging by default. Passing `null` explicitly **detaches** it — `rollback()` does this so cleanup still runs after the budget is exhausted. Listeners keep firing through the parent chain either way.
- Exhaustion ends the physical connection of every in-flight charged query of that request and marks it terminated. It also sends a best-effort protocol CancelRequest (`cancelRunningStatement`), because closing the socket does not stop a statement that has not sent a row yet. `AcquiredConnection.query` checks the budget **before** the terminated flag, so a query queued behind the one that exhausted it reports the budget; only the detached rollback sees `TerminatedConnectionError`, which `executeTransaction` swallows (PostgreSQL already rolled back, whatever terminated the connection). Both refusals are checked before `queryStart` fires, so they stay out of query error metrics. They are checked again inside the connection mutex; a query that queued there already fired `queryStart`, so its refusal fires `queryError` to close the pair (the SQL error metric ignores `RequestMemoryBudgetExceededError`). The enclosing `Connection.scope` disposes the connection because the scope throws; swallowing `RequestMemoryBudgetExceededError` inside a scope would release a dead connection to the pool.
- The Content API binds the request client without charging and charges only `Mapper.selectionDb` (selection fetches) — internal mutation queries are garbage right after use and must not be charged. See `packages/engine-content-api/CLAUDE.md`.
- `budget.onExceeded(listener)` is a plain listener set, not an `AbortSignal`: every in-flight query of a request subscribes, and Node 20 warns above ten listeners on one signal.
- The live-DB tests in `tests/cases/integration/` skip without `MEMORY_TEST_DATABASE_URL`; CI runs them in the `test-db` job.

## Query Abort

`client.withAbortSignal(signal)` binds an `AbortSignal` to the client's `EventManager` the same way as the memory budget, and shares its interruption path:

- Once the signal aborts, every query of the client is refused with `QueryAbortedError` (`EventManager.checkInterrupted()`, which checks the budget first, at the same points as the budget).
- Every in-flight query of the client, charged or not, subscribes to it: an abort ends its physical connection, marks it terminated and sends the CancelRequest, so the statement stops on the server and the transaction rolls back. Ending the connection also keeps a late CancelRequest from hitting the next statement of a reused connection.
- `QueryAbort` subscribes to the signal once and fans out through a plain set, for the same listener-count reason as the budget.
- `rollback()` detaches the abort together with the budget. `commit()` checks the abort before it sends `COMMIT` (a request aborted by then rolls back) and runs `COMMIT` itself detached from it: cancelling a `COMMIT` on the wire would leave its outcome unknown.
- Mutations are bound too, on purpose: a Content API mutation whose client disconnects before its commit rolls back.
- engine-http binds it to the Content API request client, aborting when the HTTP response closes before it finished (client disconnect); test-session clients are not bound. A GraphQL error caused by it answers 499 and is not logged; the SQL error metric ignores it.

## Pool Configuration

`maxConnections`, `maxIdle`, `idleTimeoutMs`, `acquireTimeoutMs`, `reconnectIntervalMs`, `rateLimitCount/PeriodMs`, `maxUses`, `maxAgeMs`

## Error Translation

PostgreSQL error codes are mapped to typed errors: `NotNullViolationError`, `ForeignKeyViolationError`, `UniqueViolationError`, `CheckViolationError` (`23514`, also raised by DOMAIN checks such as enums), `SerializationFailureError`, `InvalidDataError`, `TransactionAbortedError`

A deadlock (`40P01`) maps to `SerializationFailureError` like a serialization failure (`40001`): both abort the transaction, and `retryTransaction` retries only that class.

## Key Files

- `client/Connection.ts` — pool manager, connection factory
- `client/Client.ts` — high-level DB interface with builder factories
- `client/Pool.ts` — connection pool with rate limiting and lifecycle management
- `client/Transaction.ts` — transaction + savepoint handling
- `client/AcquiredConnection.ts` — mutex-serialized query execution with timing
- `client/ScopeLimitedConnection.ts` — semaphore-limited connection view (per-request connection cap)
- `utils/Semaphore.ts` — counting semaphore with FIFO queue (backs `ScopeLimitedConnection`)
- `builders/` — SelectBuilder, InsertBuilder, UpdateBuilder, DeleteBuilder, ConditionBuilder, Compiler
- `Literal.ts` — SQL + parameters encapsulation
