import { BatchUpdatesOptions, EntityAccessor, FieldAccessor } from '@contember/binding-common'
import { RuntimeId, ServerId, UnpersistedEntityDummyId } from '@contember/binding-common'
import { BindingError } from '@contember/binding-common'
import { EntityListSubTreeMarker, EntitySubTreeMarker, FieldMarker, HasManyRelationMarker, HasOneRelationMarker } from '@contember/binding-common'
import { BijectiveIndexedMap } from '@contember/utilities'
import type {
	EntityEventListenerStore,
	EntityId,
	EntityListEventListenerStore,
	EntityName,
	FieldEventListenerStore,
	FieldName,
	FieldValue,
	PlaceholderName,
} from '@contember/binding-common'
import { EventListenersStore } from '@contember/binding-common'
import { assertNever } from '@contember/binding-common'
import type { AccessorErrorManager } from './AccessorErrorManager.js'
import type { EventManager } from './EventManager.js'
import { EntityOperations, FieldOperations, ListOperations } from './operations/index.js'
import { OperationsHelpers } from './operations/OperationsHelpers.js'
import { RealmKeyGenerator } from './RealmKeyGenerator.js'
import {
	EntityListBlueprint,
	EntityListState,
	EntityRealmBlueprint,
	EntityRealmState,
	EntityRealmStateStub,
	EntityState,
	FieldState,
	getEntityMarker,
	RootStateNode,
} from './state/index.js'
import { TreeParameterMerger } from '@contember/binding-common'
import type { TreeStore } from './TreeStore.js'
import { EntityAccessorImpl, EntityListAccessorImpl, FieldAccessorImpl } from '../accessors/index.js'
import { EntityFieldPersistedData, EntityFieldPersistedValue } from '../accessorTree/index.js'

export class StateInitializer {
	private readonly fieldOperations: FieldOperations
	private readonly entityOperations: EntityOperations
	private readonly listOperations: ListOperations

	public constructor(
		accessorErrorManager: AccessorErrorManager,
		batchUpdatesOptions: BatchUpdatesOptions,
		private readonly eventManager: EventManager,
		private readonly treeStore: TreeStore,
	) {
		this.fieldOperations = new FieldOperations(accessorErrorManager, this.eventManager, this, this.treeStore)
		this.entityOperations = new EntityOperations(accessorErrorManager, batchUpdatesOptions, this.eventManager, this, this.treeStore)
		this.listOperations = new ListOperations(accessorErrorManager, batchUpdatesOptions, this.eventManager, this, this.treeStore)
	}

	public initializeSubTree(tree: EntitySubTreeMarker | EntityListSubTreeMarker): RootStateNode {
		let subTreeState: RootStateNode
		const persistedRootData = this.treeStore.subTreePersistedData.get(tree.placeholderName)

		if (tree instanceof EntityListSubTreeMarker) {
			const persistedEntityIds: Set<EntityId> = persistedRootData instanceof Set ? persistedRootData : new Set()
			subTreeState = this.initializeEntityListState(
				{ type: 'subTree', marker: tree, parent: undefined },
				tree.entityName,
				persistedEntityIds,
			)
		} else {
			subTreeState = this.materializeEntityRealm(
				this.initializeEntityRealm(
					persistedRootData instanceof ServerId ? persistedRootData : new UnpersistedEntityDummyId(),
					tree.entityName,
					{
						type: 'subTree',
						marker: tree,
						parent: undefined,
					},
				),
			)
		}

		return subTreeState
	}

	public initializeEntityRealm(
		id: RuntimeId,
		entityName: EntityName,
		blueprint: EntityRealmBlueprint,
		copyFrom?: EntityRealmState | EntityRealmStateStub,
	): EntityRealmState | EntityRealmStateStub {
		// This is counter-intuitive a bit. The method can also return an EntityRealmState, not just a stub.
		// The reason is so that each call-site can just default to trying to initialize a stub without having to keep
		// in mind that the realm might have already been initialized.

		const entity = this.initializeEntityState(id, entityName)
		const realmKey = RealmKeyGenerator.getRealmKey(id, blueprint)

		const existing = this.treeStore.entityRealmStore.get(realmKey)
		if (existing !== undefined) {
			return existing
		}

		if (!copyFrom || copyFrom.type !== 'entityRealm') {
			const stub: EntityRealmStateStub = {
				type: 'entityRealmStub',

				blueprint,
				entity,
				realmKey,
				getAccessor: () => this.materializeEntityRealm(stub).getAccessor(),
			}
			this.registerEntityRealm(stub)

			return stub
		}
		const realm = this.createEntityRealm(blueprint, realmKey, entity, copyFrom)

		this.registerEntityRealm(realm)

		const marker = getEntityMarker(realm)
		const pathBack = this.treeStore.getPathBackToParent(realm)

		for (const [placeholderName, field] of marker.fields.markers) {
			if (field instanceof FieldMarker) {
				const value = copyFrom.children.get(placeholderName)
				if (!value || value.type !== 'field') {
					throw new BindingError()
				}
				this.initializeFromFieldMarker(realm, field, undefined, value)
			} else if (field instanceof HasManyRelationMarker) {
				const value = copyFrom.children.get(placeholderName)
				if (!value || value.type !== 'entityList') {
					throw new BindingError()
				}
				this.initializeFromHasManyRelationMarker(realm, field, new Set(value.children.keys()))
			} else if (field instanceof HasOneRelationMarker) {
				let runtimeId: RuntimeId
				let subCopyFrom: EntityRealmState | undefined
				if (pathBack?.fieldBackToParent === field.parameters.field && !field.parameters.reducedBy) {
					runtimeId = pathBack.parent.entity.id
				} else {
					const value = copyFrom.children.get(placeholderName)
					if (!value || (value.type !== 'entityRealm' && value.type !== 'entityRealmStub')) {
						throw new BindingError()
					}
					runtimeId = value.entity.id
					if (value.type === 'entityRealm') {
						subCopyFrom = value
					}
				}
				this.initializeFromHasOneRelationMarker(realm, field, runtimeId, subCopyFrom)
			} else {
				assertNever(field)
			}
		}

		this.eventManager.registerNewlyInitialized(realm)
		return realm
	}

	private createEntityRealm(
		blueprint: EntityRealmBlueprint,
		realmKey: string,
		entity: EntityState,
		copyFrom?: EntityRealmState,
	): EntityRealmState {
		const entityRealm: EntityRealmState = {
			type: 'entityRealm',

			blueprint,
			realmKey,
			entity,

			accessor: undefined,
			children: new Map(),
			childrenWithPendingUpdates: undefined,
			errors: undefined,
			eventListeners: this.initializeEntityEventListenerStore(blueprint),
			fieldsWithPendingConnectionUpdates: undefined,
			plannedHasOneDeletions: undefined,
			unpersistedChangesCount: copyFrom?.unpersistedChangesCount ?? 0,
			getAccessor: () => {
				if (entityRealm.accessor === undefined) {
					const entity = entityRealm.entity
					entityRealm.accessor = new EntityAccessorImpl(
						entityRealm,
						this.entityOperations,
						entity.id,
						entityRealm.realmKey,
						entity.entityName,
						// We're technically exposing more info in runtime than we'd like but that way we don't have to allocate and
						// keep in sync two copies of the same data. TS hides the extra info anyway.
						entityRealm.children,
						this.treeStore.persistedEntityData.get(entity.id.uniqueValue),
						entityRealm.unpersistedChangesCount !== 0 || this.hasConnectionChangedFromPersisted(entityRealm),
						entityRealm.errors,
						getEntityMarker(entityRealm).environment,
						entityRealm.getAccessor,
					)
				}
				return entityRealm.accessor
			},
		}
		return entityRealm
	}

	private hasConnectionChangedFromPersisted(entityRealm: EntityRealmState): boolean {
		if (entityRealm.blueprint.type !== 'hasOne') {
			return false
		}
		const parentState = entityRealm.blueprint.parent
		const parentPersistedData = this.treeStore.persistedEntityData.get(parentState.entity.id.uniqueValue)
		if (!parentPersistedData) {
			return false
		}
		const persistedField = parentPersistedData.get(entityRealm.blueprint.marker.placeholderName)
		if (persistedField === undefined) {
			return false
		}
		const persistedValue = persistedField.value
		if (persistedValue instanceof ServerId) {
			return persistedValue.value !== entityRealm.entity.id.value
		}
		if (persistedValue === null) {
			return entityRealm.entity.id.existsOnServer
		}
		return false
	}

	private materializeEntityRealm(state: EntityRealmState | EntityRealmStateStub): EntityRealmState {
		if (state.type === 'entityRealm') {
			return state
		}
		const { realmKey, entity, blueprint } = state

		const existing = this.treeStore.entityRealmStore.get(realmKey)
		if (existing !== undefined && existing.type === 'entityRealm') {
			return existing
		}

		const entityRealm = this.createEntityRealm(blueprint, realmKey, entity)

		this.registerEntityRealm(entityRealm)

		// if (blueprint.creationParameters.forceCreation && !entity.id.existsOnServer) {
		// 	entityRealm.unpersistedChangesCount += 1
		// }

		const persistedData = this.treeStore.persistedEntityData.get(entity.id.uniqueValue)

		const marker = getEntityMarker(state)
		const pathBack = this.treeStore.getPathBackToParent(entityRealm)
		let changesDelta = 0

		if (Array.from(entity.realms.values()).some(it => it.type === 'entityRealm' && it.unpersistedChangesCount > 0)) {
			entity.isPlaceholderInitialized = true
		}

		for (const [placeholderName, field] of marker.fields.markers) {
			const fieldDatum = persistedData?.get(placeholderName)?.value

			if (field instanceof FieldMarker) {
				const changedField = this.getChangedFieldFromSibling(entityRealm, placeholderName)
				const fieldState = this.initializeFromFieldMarker(entityRealm, field, fieldDatum, changedField)
				if (changedField !== undefined) {
					entity.isPlaceholderInitialized = true
					if (OperationsHelpers.influencesChangesCount(fieldState)) {
						changesDelta++
					}
				}
			} else if (field instanceof HasManyRelationMarker) {
				// if (pathBack?.fieldBackToParent === field.parameters.field) {
				// 	// TODO this is probably wrong?
				// 	const ids = pathBack.parent.children.get(field.placeholderName)
				// 	const newData = this.treeStore.persistedEntityData.get(pathBack.parent.entity.id.value)
				// 	console.log('many?', pathBack, field, entityRealm, fieldDatum, ids)
				// }
				this.initializeFromHasManyRelationMarker(
					entityRealm,
					field,
					fieldDatum instanceof Set ? fieldDatum : new Set(),
					this.getUnsavedIdsFromSiblingList(entityRealm, placeholderName),
				)
			} else if (field instanceof HasOneRelationMarker) {
				let runtimeId: RuntimeId
				if (pathBack?.fieldBackToParent === field.parameters.field && !field.parameters.reducedBy) {
					runtimeId = pathBack.parent.entity.id
				} else {
					const persistedId = fieldDatum instanceof ServerId ? fieldDatum : undefined
					runtimeId = this.resolveHasOneTarget(entityRealm, placeholderName, persistedId)
					if (persistedId !== undefined ? persistedId.value !== runtimeId.value : runtimeId.existsOnServer) {
						changesDelta++ // A sibling realm has already changed the connection.
					}
				}
				this.initializeFromHasOneRelationMarker(entityRealm, field, runtimeId)
			} else {
				assertNever(field)
			}
		}

		this.eventManager.registerNewlyInitialized(entityRealm)
		if (changesDelta > 0) {
			this.eventManager.registerJustUpdated(entityRealm, changesDelta, true)
		}

		return entityRealm
	}

	/**
	 * All realms of a row must agree on the row that its has-one relation points to. If each realm made up its own
	 * placeholder for an empty relation, the data filled in through all but one of them would be lost on persist.
	 */
	private resolveHasOneTarget(realm: EntityRealmState, placeholderName: PlaceholderName, persistedId: ServerId | undefined): RuntimeId {
		for (const sibling of realm.entity.realms.values()) {
			if (sibling === realm || sibling.type === 'entityRealmStub') {
				continue
			}
			const target = sibling.children.get(placeholderName)
			if (target?.type !== 'entityRealm' && target?.type !== 'entityRealmStub') {
				continue
			}
			// While a persist response is being processed, a sibling without changes may still point to the previous row.
			if (sibling.unpersistedChangesCount > 0 || (persistedId === undefined && !target.entity.id.existsOnServer)) {
				return target.entity.id
			}
			break
		}
		return persistedId ?? new UnpersistedEntityDummyId()
	}

	/** A value that has already been entered through a sibling realm belongs to the row, and so to all of its realms. */
	private getChangedFieldFromSibling(realm: EntityRealmState, placeholderName: PlaceholderName): FieldState | undefined {
		for (const sibling of realm.entity.realms.values()) {
			if (sibling === realm || sibling.type === 'entityRealmStub') {
				continue
			}
			const field = sibling.children.get(placeholderName)
			if (field?.type === 'field' && field.hasUnpersistedChanges) {
				return field
			}
		}
		return undefined
	}

	private getUnsavedIdsFromSiblingList(realm: EntityRealmState, placeholderName: PlaceholderName): RuntimeId[] {
		for (const sibling of realm.entity.realms.values()) {
			if (sibling === realm || sibling.type === 'entityRealmStub') {
				continue
			}
			const list = sibling.children.get(placeholderName)
			if (list?.type === 'entityList') {
				return Array.from(list.children.values(), it => it.entity.id).filter(it => !it.existsOnServer)
			}
		}
		return []
	}

	private registerEntityRealm(entityRealm: EntityRealmState | EntityRealmStateStub) {
		const { realmKey, blueprint, entity } = entityRealm

		this.treeStore.entityRealmStore.set(entityRealm.realmKey, entityRealm)

		if (blueprint.type === 'listEntity') {
			blueprint.parent.children.set(entity.id.value, entityRealm)
		} else if (blueprint.type === 'hasOne') {
			blueprint.parent.children.set(blueprint.marker.placeholderName, entityRealm)
		}
		entity.realms.set(realmKey, entityRealm)
	}

	public initializeEntityState(id: RuntimeId, entityName: EntityName): EntityState {
		const entityId = id.uniqueValue

		const existing = this.treeStore.entityStore.get(entityId)
		if (existing !== undefined) {
			return existing
		}

		const entityState: EntityState = {
			entityName,
			hasIdSetInStone: id instanceof ServerId,
			id,
			isScheduledForDeletion: false,
			isPlaceholder: id instanceof UnpersistedEntityDummyId,
			isPlaceholderInitialized: false,
			maidenId: id instanceof UnpersistedEntityDummyId ? id : undefined,
			realms: new Map(),
		}
		this.treeStore.entityStore.set(entityId, entityState)

		return entityState
	}

	private initializeEntityListState(
		blueprint: EntityListBlueprint,
		entityName: EntityName,
		initialEntityIds: Set<EntityId>,
		unsavedSiblingIds: RuntimeId[] = [],
	): EntityListState {
		const entityListState: EntityListState = {
			type: 'entityList',
			accessor: undefined,
			blueprint,
			children: new BijectiveIndexedMap(realm => realm.entity.id.value),
			childrenWithPendingUpdates: undefined,
			entityName,
			eventListeners: this.initializeEntityListEventListenerStore(blueprint),
			childEventListeners: this.initializeEntityListChildEventListenerStore(blueprint),
			errors: undefined,
			plannedRemovals: undefined,
			unpersistedChangesCount: 0, // TODO force creation?
			getAccessor: () => {
				if (entityListState.accessor === undefined) {
					const persistedEntityIds = this.treeStore.getEntityListPersistedIds(entityListState)
					entityListState.accessor = new EntityListAccessorImpl(
						entityListState,
						this.listOperations,
						entityListState.entityName,
						entityListState.children,
						persistedEntityIds,
						entityListState.unpersistedChangesCount !== 0,
						entityListState.errors,
						entityListState.blueprint.marker.environment,
						entityListState.getAccessor,
					)
				}
				return entityListState.accessor
			},
		}

		const initialIds: RuntimeId[] = initialEntityIds.size === 0
			? Array.from({ length: blueprint.marker.parameters.initialEntityCount }, (_, i) => unsavedSiblingIds[i] ?? new UnpersistedEntityDummyId())
			: Array.from(initialEntityIds, it => new ServerId(it, entityName))
		for (const id of initialIds) {
			this.initializeEntityRealm(
				id,
				entityListState.entityName,
				{
					type: 'listEntity',
					parent: entityListState,
				},
			)
		}

		this.eventManager.registerNewlyInitialized(entityListState)

		return entityListState
	}

	private initializeFieldState(
		parent: EntityRealmState,
		placeholderName: FieldName,
		fieldMarker: FieldMarker,
		persistedValue: FieldValue | undefined,
		copyFromState: FieldState | undefined,
	): FieldState {
		const resolvedFieldValue = copyFromState ? copyFromState.value : (persistedValue ?? fieldMarker.defaultValue ?? null)

		const fieldState: FieldState = {
			type: 'field',
			accessor: undefined,
			fieldMarker,
			placeholderName,
			persistedValue,
			parent,
			value: resolvedFieldValue,
			eventListeners: this.initializeFieldEventListenerStore(fieldMarker),
			errors: undefined,
			touchLog: undefined,
			hasUnpersistedChanges: copyFromState?.hasUnpersistedChanges ?? false,

			getAccessor: () => {
				if (fieldState.accessor === undefined) {
					const fieldSchema = this.treeStore.schema.getEntityColumn(parent.entity.entityName, fieldMarker.fieldName)

					fieldState.accessor = new FieldAccessorImpl(
						fieldState,
						this.fieldOperations,
						fieldState.placeholderName,
						fieldState.value,
						fieldState.persistedValue === undefined ? null : fieldState.persistedValue,
						fieldState.fieldMarker.defaultValue,
						fieldState.errors,
						fieldState.hasUnpersistedChanges,
						fieldState.touchLog,
						fieldState.getAccessor,
						fieldSchema,
					)
				}
				return fieldState.accessor
			},
		}

		this.eventManager.registerNewlyInitialized(fieldState)
		return fieldState
	}

	private initializeFromFieldMarker(
		parent: EntityRealmState,
		field: FieldMarker,
		persistedValue: EntityFieldPersistedValue | undefined,
		copyFromState?: FieldState,
	): FieldState {
		if (persistedValue instanceof Set) {
			throw new BindingError(
				`Received a collection of referenced entities where a single '${field.fieldName}' field was expected. `
					+ `Perhaps you wanted to use a <Repeater />?`,
			)
		}
		if (persistedValue instanceof ServerId) {
			throw new BindingError(
				`Received a referenced entity where a single '${field.fieldName}' field was expected. `
					+ `Perhaps you wanted to use <HasOne />?`,
			)
		}
		const fieldState = this.initializeFieldState(parent, field.placeholderName, field, persistedValue, copyFromState)
		parent.children.set(field.placeholderName, fieldState)
		return fieldState
	}

	private initializeFromHasOneRelationMarker(
		parent: EntityRealmState,
		field: HasOneRelationMarker,
		entityId: RuntimeId,
		copyFrom?: EntityRealmState | EntityRealmStateStub,
	) {
		parent.children.set(
			field.placeholderName,
			this.initializeEntityRealm(entityId, this.getRelationTargetEntityName(parent, field), {
				type: 'hasOne',
				parent,
				marker: field,
			}, copyFrom),
		)
		// if (fieldDatum instanceof ServerGeneratedUuid || fieldDatum === null || fieldDatum === undefined) {
		// 	const entityId = fieldDatum instanceof ServerGeneratedUuid ? fieldDatum : new UnpersistedEntityDummyId()
		//
		//
		// } else if (fieldDatum instanceof Set) {
		// 	throw new BindingError(
		// 		`Received a collection of entities for field '${relation.field}' where a single entity was expected. ` +
		// 			`Perhaps you wanted to use a <Repeater />?`,
		// 	)
		// } else {
		// 	throw new BindingError(
		// 		`Received a scalar value for field '${relation.field}' where a single entity was expected.` +
		// 			`Perhaps you meant to use a variant of <Field />?`,
		// 	)
		// }
	}

	private initializeFromHasManyRelationMarker(
		parent: EntityRealmState,
		field: HasManyRelationMarker,
		persistedEntityIds: Set<EntityId>,
		unsavedSiblingIds?: RuntimeId[],
	) {
		parent.children.set(
			field.placeholderName,
			this.initializeEntityListState(
				{ type: 'hasMany', marker: field, parent },
				this.getRelationTargetEntityName(parent, field),
				persistedEntityIds,
				unsavedSiblingIds,
			),
		)
		// const relation = field.parameters
		//
		// if (fieldDatum === undefined || fieldDatum instanceof Set) {
		//
		// } else if (typeof fieldDatum === 'object') {
		// 	// Intentionally allowing `fieldDatum === null` here as well since this should only happen when a *hasOne
		// 	// relation is unlinked, e.g. a Person does not have a linked Nationality.
		// 	throw new BindingError(
		// 		`Received a referenced entity for field '${relation.field}' where a collection of entities was expected.` +
		// 			`Perhaps you wanted to use a <HasOne />?`,
		// 	)
		// } else {
		// 	throw new BindingError(
		// 		`Received a scalar value for field '${relation.field}' where a collection of entities was expected.` +
		// 			`Perhaps you meant to use a variant of <Field />?`,
		// 	)
		// }
	}

	private getRelationTargetEntityName(
		entityRealm: EntityRealmState,
		field: HasOneRelationMarker | HasManyRelationMarker,
	): EntityName {
		const targetField = this.treeStore.schema.getEntityRelation(entityRealm.entity.entityName, field.parameters.field)
		return targetField.targetEntity
	}

	/**
	 * @param realms - All the realms of the new row. They share its data, so the handler runs just once, on the primary one.
	 */
	public runImmediateUserInitialization(
		realms: (EntityRealmState | EntityRealmStateStub)[],
		primaryRealm: EntityRealmState | EntityRealmStateStub,
		initialize: EntityAccessor.BatchUpdatesHandler | undefined,
	) {
		if (initialize === undefined) {
			return
		}
		const entityRealms = realms.map(it => this.materializeEntityRealm(it))

		primaryRealm.getAccessor().batchUpdates(initialize)

		if (entityRealms.every(it => !this.eventManager.getEventListeners(it, { type: 'initialize' })?.size)) {
			primaryRealm.entity.hasIdSetInStone = true
		}
	}

	public initializeEntityEventListenerStore(blueprint: EntityRealmBlueprint): EntityEventListenerStore | undefined {
		if (blueprint.type === 'listEntity') {
			const blueprintListeners = blueprint.parent.blueprint.marker.parameters.childEventListeners
			const childInitialize = blueprintListeners?.get({ type: 'initialize' })
			const store: EntityEventListenerStore = new EventListenersStore(() => blueprint.parent.childEventListeners)

			if (childInitialize !== undefined) {
				store.set({ type: 'initialize' }, childInitialize)
			}
			return store
		}

		const blueprintListeners = blueprint.marker.parameters.eventListeners
		if (blueprintListeners === undefined) {
			return undefined
		}
		return blueprintListeners.clone()
	}

	private initializeEntityListEventListenerStore(
		blueprint: EntityListBlueprint,
	): EntityListEventListenerStore | undefined {
		const blueprintListeners = blueprint.marker.parameters.eventListeners

		if (blueprintListeners === undefined) {
			return undefined
		}
		return blueprintListeners.clone()
	}

	private initializeEntityListChildEventListenerStore(
		blueprint: EntityListBlueprint,
	): EntityEventListenerStore | undefined {
		const blueprintListeners = blueprint.marker.parameters.childEventListeners

		if (blueprintListeners === undefined) {
			return undefined
		}
		return blueprintListeners.clone()
	}

	private initializeFieldEventListenerStore(marker: FieldMarker): FieldEventListenerStore | undefined {
		return marker.parameters.eventListeners?.clone()
	}
}
