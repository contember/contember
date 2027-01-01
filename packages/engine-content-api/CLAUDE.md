# engine-content-api

Core GraphQL content API. Builds a per-project GraphQL schema from the Contember schema, resolves queries/mutations against PostgreSQL with ACL predicate injection.

## Query Flow

```
GraphQL query → GraphQlQueryAstFactory / JsonQueryAstFactory (graphql-js / graphql-json ResolveInfo → ObjectNode AST)
  → ReadResolver.resolveListQuery/resolveGetQuery
  → Mapper.select/selectUnique
    → UniqueWhereExpander (expand unique where)
    → PredicatesInjector (inject ACL WHERE clauses)
    → SelectBuilder (build SQL with joins, ordering, pagination)
    → SelectHydrator (raw rows → nested objects with async relation fetching)
  → GraphQL response
```

## Mutation Flow

```
GraphQL mutation → MutationResolver.resolveTransaction
  → InputPreValidator (validate against entity rules)
  → Mapper.insert/update/delete
    → CreateInputVisitor/UpdateInputVisitor (traverse input)
    → SqlCreateInputProcessor/SqlUpdateInputProcessor (dispatch per field/relation)
    → Inserter/Updater/DeleteExecutor (build SQL, execute)
    → Post-operation callbacks (junction tables, events)
  → REPEATABLE_READ transaction with deadlock retry (up to 15 attempts)
```

## Request Memory Budget

- The `db` service of the execution container is the request client **bound** to the `RequestMemoryBudget` without charging (`withMemoryBudget(budget, { chargeRows: false })`): every query of the request is refused once the budget is exhausted, none of them accounts rows. `Mapper.selectionDb` is the same client **charged** — route a query through it only when its rows end up in the response (`selectRows`, the many-has-many junction fetch). `SelectHydrator` charges the hydrated objects once per result.
- The budget is sticky: once exceeded, every further query throws `RequestMemoryBudgetExceededError` — a `totalCount` or unique lookup queued behind the selection that exhausted it fails with the same error, never with a connection error. `MapperFactory.transaction` also checks before it queues for a pool connection.
- `MutationResolver.transaction` turns that error into `ok: false` with `ExecutionErrorType.ResourceExhausted`, after the rollback. For `mutation { transaction { … } }` every mutation field of the transaction gets that result too, because those fields are non-null; the transaction's own errors (also an `InvalidConditionValueError` from a read) carry the alias of the mutation field that was running, the fields' results keep their relative path `[]`. A query is instead rejected as a whole by `engine-http` (`graphql/execution.ts`), because partial data of a read is worthless.

## ACL Enforcement

Row-level and field-level security via predicate injection into every SQL operation:
- `Authorizator` — checks static permissions (yes/no/maybe per entity/field)
- `PredicateFactory` — converts ACL permission definitions to WHERE conditions
- `PredicatesInjector` — ANDs user predicates with ACL predicates on every query
- `VariableInjector` — replaces variable references with identity-specific values

### Read-path guarding

- Every `PredicateFactory` entry point takes a required `AclScope` (`'root' | 'nested'`). `nested` resolves against the set that adds the `through` grants; `root` against the root grants only. Derive it from the relation path with `aclScopeFromPath` (or the `*Read*` helpers taking `relationPath`), never by hand. Writes follow the same rule: `MutationResolver` passes `root`, the relation processors pass `nested` - including their by-unique lookups (`Mapper.getPrimaryValue`, `Mapper.selectField`), which otherwise miss rows readable only via `through`. Exception: the row an update, delete or upsert names is always located in `ROW_LOOKUP_SCOPE` (`nested`), also for a root mutation; its write predicates and the returned node keep the mutation's scope.
- The client `filter` of an update, upsert or delete goes through `PredicatesInjector.inject` (`ROW_LOOKUP_SCOPE`) exactly once, like a query filter: `Updater` and `DeleteExecutor` inject it themselves, `Mapper.count` injects what it is given.
- Select column aliases derive from the client's GraphQL aliases (`Path`), and PostgreSQL keeps the last of duplicate output names. Any column the engine reads back itself (predicate results, relation keys, index keys, view id sources) must take its segment from `Path.forInternal`, which a client alias cannot produce.
- Projection cell-masking happens during JS hydration (`SelectBuilder` maps `row => predicateGetter(row) ? row[alias] : null`), not in SQL. The predicate boolean column is also consumed by relation fetching (`getColumnValues`) and by the hydrator, so moving the mask into the SQL expression is not a local change.
- **`WhereOptimizer`'s `isLast` handling is deliberately conservative.** The obvious one-line "fix" (`Number(i) === relationPath.length` → `- 1`) drops the has-many `EXISTS` requirement, collapsing `{ articles: { author: { id: { isNull: false } } } }` to `{ id: { always: true } }` — an over-match. Verified empirically; it needs a real optimizer change, not a tweak.

### Relations whose row may not be exchanged

`updateExceptLink` in the stored ACL holds the grants of `@c.Allow` whose `link` leaves a relation out. It is additive to `update`, which stays the right to do everything, so code that asks only for `update` is strict:

- Ask `PredicateFactory.createUpdateExceptLink` only where the key surely stays, or is emptied by a delete. Everything that writes a joining column asks `update`.
- `UpdateBuilder.addInputPredicates` postpones the rule of such a relation to `execute`, when it is known whether the write keeps the row. A key goes in through `addRelationValue`, with `isNewRow` for a row created in the same write.
- A write whose result depends on the current row (`connect`, `create`, `connectOrCreate`) uses it only for a role that may read the relation (`createKeptRelationPredicate`).
- What a refusal says about `link` is built from the input and the permissions (`Updater.getDeniedLinks`), never from what the write found, and a row that is not there gets the same text: a difference would tell about a hidden row or relation.

## GraphQL Schema Building

Two builders produce the same schema; `engine-http` picks one per project (`contentApi.graphqlEngine`, `graphqlJsonProjects`):

- `GraphQlSchemaBuilderFactory` (`schema/`, default) builds a graphql-js `GraphQLSchema` from the providers.
- `JsonContentSchemaBuilder` (`schema-json/`) builds a `@contember/graphql-json` schema: plain JSON (tuples), no graphql-js type instances, from `JsonEntityTypes`, `JsonFilterTypes`, `JsonInputTypes` and `JsonColumnTypes`, registered in `JsonTypeRegistry`.

- **The published schema is a contract, identical on both engines.** Type order, field order, descriptions and deprecations are what clients see in introspection and in `contember project print-schema`. `getReachableTypes` collects types in graphql-js order on purpose. A schema change goes into both builders: the SDL fixtures in `tests/cases/integration/graphQlSchema/*.gql` are checked against both, every request test (`tests/src/test.ts`) runs on both and compares the serialized responses byte for byte, and `engine-http` `contentGraphqlCompat.test.ts` does the same over HTTP. A deliberate difference is declared with `graphqlJsReturn`.
- Role schemas of one model share a `JsonContentSchemaShared` (resolvers, field extensions, scalars, `SchemaInterner`), so a role costs only the types its permissions change. Resolvers are module-level factories: a closure over the builder would keep it alive in the shared map.
- Plugin contributions stay graphql-js (`GraphQLSchemaContributor`); `GraphQLJsBridge` converts them and delegates their root fields to graphql-js execution.
- Schema cached per content schema hash with configurable TTL (`engine-http` `GraphQlSchemaFactory`).

## Key Directories

- `acl/` — PredicateFactory, PredicatesInjector, VariableInjector, Authorizator
- `mapper/` — Mapper, SelectBuilder, Inserter, Updater, DeleteExecutor, relation processors
- `schema-json/` — the content schema builder for graphql-json
- `schema/` — the graphql-js content schema builder and its providers, plus helpers shared with the resolvers (operation meta, field access, custom scalars)
- `resolvers/` — ReadResolver, MutationResolver
- `inputProcessing/` — CreateInputVisitor, UpdateInputVisitor
- `input-validation/` — InputPreValidator, EntityRulesResolver
