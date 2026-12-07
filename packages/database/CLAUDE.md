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

## Connection Management

- `Connection.create(config)` — pool-based (default 10 connections)
- `Connection.createSingle(config)` — single connection
- `connection.createClient(schema, queryMeta)` — creates `Client` with schema context
- `client.transaction(callback)` — REPEATABLE_READ isolation, nested via SAVEPOINTs
- `client.locked(lockNumber, callback)` — PostgreSQL advisory locks

## Query Abort

`client.withAbortSignal(signal)` binds an `AbortSignal` to the client's `EventManager`:

- Once the signal aborts, every query of the client is refused with `QueryAbortedError` (`EventManager.checkAborted()`, checked before acquiring, after acquiring and before each query).
- Every in-flight query of the client subscribes to it: an abort ends its physical connection, marks it terminated and sends a protocol CancelRequest, so the statement stops on the server and the transaction rolls back. Ending the connection also keeps a late CancelRequest from hitting the next statement of a reused connection.
- `QueryAbort` subscribes to the signal once and fans out through a plain set: a request may run more concurrent queries than Node allows listeners on one signal without a warning.
- `rollback()` detaches the abort. `commit()` checks the abort before it sends `COMMIT` (a request aborted by then rolls back) and runs `COMMIT` itself detached from it: cancelling a `COMMIT` on the wire would leave its outcome unknown.
- engine-http binds it to the Content API request client, aborting when the HTTP response closes before it finished (client disconnect). Mutations are bound too: one whose client disconnects before its commit rolls back. A GraphQL error caused by it answers 499 and is not logged; the SQL error metric ignores it.
- The live-DB tests in `tests/cases/integration/` skip without `TEST_DATABASE_URL`.

## Pool Configuration

`maxConnections`, `maxIdle`, `idleTimeoutMs`, `acquireTimeoutMs`, `reconnectIntervalMs`, `rateLimitCount/PeriodMs`, `maxUses`, `maxAgeMs`

## Error Translation

PostgreSQL error codes are mapped to typed errors: `NotNullViolationError`, `ForeignKeyViolationError`, `UniqueViolationError`, `SerializationFailureError`, `InvalidDataError`, `TransactionAbortedError`

A deadlock (`40P01`) maps to `SerializationFailureError` like a serialization failure (`40001`): both abort the transaction, and `retryTransaction` retries only that class.

## Key Files

- `client/Connection.ts` — pool manager, connection factory
- `client/Client.ts` — high-level DB interface with builder factories
- `client/Pool.ts` — connection pool with rate limiting and lifecycle management
- `client/Transaction.ts` — transaction + savepoint handling
- `client/AcquiredConnection.ts` — mutex-serialized query execution with timing
- `builders/` — SelectBuilder, InsertBuilder, UpdateBuilder, DeleteBuilder, ConditionBuilder, Compiler
- `Literal.ts` — SQL + parameters encapsulation
