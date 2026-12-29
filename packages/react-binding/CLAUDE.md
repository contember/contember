# react-binding

React data binding layer for Contember. Connects React components to the Content API by statically analyzing JSX to generate GraphQL queries, maintaining normalized state, and collecting mutations for persistence.

## Core Concept

React components declare what data they need via `<Field>`, `<HasOne>`, `<HasMany>` components. The binding layer:
1. **Statically walks** the JSX tree to extract field/relation markers
2. **Generates GraphQL queries** from the marker tree
3. **Fetches data** and stores it in a normalized `TreeStore`
4. **Provides accessors** (EntityAccessor, FieldAccessor, EntityListAccessor) via React hooks
5. **Collects mutations** when values change, then **persists** them as GraphQL mutations

## Key Hooks

| Hook | Purpose |
|------|---------|
| `useField(field)` | Get FieldAccessor (value, updateValue, hasUnpersistedChanges) |
| `useEntity(field?)` | Get EntityAccessor (getField, getEntity, getEntityList, deleteEntity) |
| `useEntityList(field?)` | Get EntityListAccessor (iterable, createNewEntity, connectEntity) |
| `usePersist()` | Get persist function to save all mutations |
| `useDirtinessState()` | Has unpersisted changes? |
| `useMutationState()` | Currently persisting? |
| `useEnvironment()` | Access schema, variables, dimensions |
| `useEntityEvent(type, listener)` | Subscribe to entity lifecycle events |

## Accessor Types

- **FieldAccessor<Value>**: `value`, `valueOnServer`, `updateValue(newValue)`, `isTouched`, `hasUnpersistedChanges`
- **EntityAccessor**: `id`, `idOnServer`, `existsOnServer`, `getField()`, `getEntity()`, `getEntityList()`, `deleteEntity()`, event listeners
- **EntityListAccessor**: iterable, `length`, `createNewEntity()`, `connectEntity()`, `disconnectEntity()`

## Entry Point

```tsx
<DataBindingProvider stateComponent={MyRenderer}>
  <Entity accessor={...}>
    <Field field="title" />
    <HasOne field="author"><Field field="name" /></HasOne>
    <HasMany field="tags"><Field field="label" /></HasMany>
  </Entity>
</DataBindingProvider>
```

## Architecture (across binding-common + binding-legacy)

- **binding-common**: Schema types, Environment (immutable context with schema/variables/dimensions), marker types, accessor interfaces, QueryLanguage parser
- **binding-legacy**: `DataBinding` orchestrator, `TreeStore` (normalized state), `MutationGenerator`, `QueryGenerator`, `EventManager`, `DirtinessTracker`
- **react-binding**: React hooks, context providers, core components, marker tree generator

## Persist Flow

1. `MutationGenerator.getPersistMutation()` traverses dirty state and leaves it as it was: parts of the tree it has to initialize are put back afterwards, so a refused save can be repeated
2. Creates `create`/`update`/`delete` mutations batched by entity
3. Executes via ContentClient
4. Merges response into `TreeStore.persistedData`
5. Fires `persistSuccess` events, clears dirtiness

### Entity keys migrate on persist — do not cache them

A newly created entity's realm key carries a `C-` prefix that is deliberately replaced with the server id on persist (`OperationsHelpers.changeRealmId` and `TreeAugmenter` in `binding-legacy`). The realm object is re-keyed **in place**, so anything holding the *realm* (the `getAccessor` getter from `EntityKeyContext`) keeps working, while anything holding the *key string* goes stale and blows up with `Trying to retrieve a non-existent entity: key 'C-…'`.

This bites hardest in consumers that cache element trees and never re-render them — Slate editors are the canonical case. **Provide reference entities via the stable `getAccessor` getter, never by storing the key.**

Known limitation, tracked in issue #922: `purgeStaleListenersAfterIdChange` drops `update` / `connectionUpdate` listeners on migrated realms, and because getter identity is stable, consumers inside reference elements never resubscribe — stale UI, no data loss. Relaxing the purge in core needs dedicated persist+listener tests; there is a 2022 revert precedent for doing it carelessly.
