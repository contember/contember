import type { BatchUpdatesOptions, EntityAccessor, ErrorAccessor } from '@contember/binding-common'
import { RuntimeId, ServerId, UnpersistedEntityDummyId } from '@contember/binding-common'
import { BindingError } from '@contember/binding-common'
import { EntityFieldMarkersContainer, HasOneRelationMarker } from '@contember/binding-common'
import type { FieldName, PlaceholderName } from '@contember/binding-common'
import { assertNever } from '@contember/binding-common'
import type { AccessorErrorManager } from '../AccessorErrorManager.js'
import type { EventManager } from '../EventManager.js'
import { LocalizedBindingError } from '@contember/binding-common'
import { MarkerComparator } from '@contember/binding-common'
import { EntityListState, EntityRealmState, EntityRealmStateStub, EntityState, getEntityMarker, StateIterator } from '../state/index.js'
import type { StateInitializer } from '../StateInitializer.js'
import type { TreeStore } from '../TreeStore.js'
import { OperationsHelpers } from './OperationsHelpers.js'
import { EventListenersStore } from '@contember/binding-common'
import { ErrorLocator } from '../exceptions/ErrorLocator.js'

export class EntityOperations {
	public constructor(
		private readonly accessorErrorManager: AccessorErrorManager,
		private readonly batchUpdatesOptions: BatchUpdatesOptions,
		private readonly eventManager: EventManager,
		private readonly stateInitializer: StateInitializer,
		private readonly treeStore: TreeStore,
	) {}

	public addError(entityRealm: EntityRealmState, error: ErrorAccessor.Error): () => void {
		return this.accessorErrorManager.addError(entityRealm, error)
	}

	public addEventListener<Type extends keyof EntityAccessor.RuntimeEntityEventListenerMap>(
		state: EntityRealmState,
		event: { type: Type; key?: string },
		listener: EntityAccessor.EntityEventListenerMap[Type],
	) {
		if (state.eventListeners === undefined) {
			state.eventListeners = new EventListenersStore()
		}
		return state.eventListeners.add(event, listener)
	}

	public batchUpdates(state: EntityRealmState, performUpdates: EntityAccessor.BatchUpdatesHandler) {
		this.eventManager.syncOperation(() => {
			performUpdates(state.getAccessor, this.batchUpdatesOptions)
		})
	}

	public connectEntityAtField(outerState: EntityRealmState, fieldName: FieldName, entityToConnect: EntityAccessor) {
		this.eventManager.syncOperation(() => {
			const stateToConnect = OperationsHelpers.resolveAndPrepareEntityToConnect(this.treeStore, entityToConnect)
			stateToConnect.entity.isPlaceholder = false
			const fieldsToConnect = getEntityMarker(stateToConnect).fields
			const persistedData = this.treeStore.persistedEntityData.get(outerState.entity.id.uniqueValue)

			const entityName = outerState.entity.entityName
			const fieldSchema = this.treeStore.schema.getEntityFieldOrUndefined(entityName, fieldName)

			if (fieldSchema === undefined) {
				throw new BindingError(
					`EntityAccessor.connectEntityAtField: Unknown field ${entityName}.${fieldName}.\n\n`
						+ `Entity located at: ${ErrorLocator.locateInternalState(outerState)}.`,
				)
			} else if (fieldSchema.__typename === '_Column') {
				throw new BindingError(
					`EntityAccessor.connectEntityAtField: Cannot connect at field ${entityName}.${fieldName} because `
						+ `it's not a has-one relation.\n\n`
						+ `Entity located at: ${ErrorLocator.locateInternalState(outerState)}.`,
				)
			}

			// Initialize all the siblings first, so that none of them is created from a half-made change.
			for (const state of Array.from(StateIterator.eachSiblingRealm(outerState))) {
				if (state.entity.realms.get(state.realmKey) !== state) {
					continue // The row is nested in its own relation, and this realm has just been disposed of along with an outer one.
				}
				const targetHasOneMarkers = this.resolveHasOneRelationMarkers(getEntityMarker(state).fields, fieldName, 'connect', state === outerState)
				for (const targetHasOneMarker of targetHasOneMarkers) {
					const previouslyConnectedState = state.children.get(targetHasOneMarker.placeholderName)

					if (
						previouslyConnectedState === undefined
						|| previouslyConnectedState.type === 'field'
						|| previouslyConnectedState.type === 'entityList'
					) {
						OperationsHelpers.rejectInvalidAccessorTree()
					}

					if (previouslyConnectedState.entity.entityName !== stateToConnect.entity.entityName) {
						throw new BindingError(
							`EntityAccessor.connectEntityAtField: Attempting to connect at field ${entityName}.${fieldName} `
								+ `an entity of type '${stateToConnect.entity.entityName}' but `
								+ `'${previouslyConnectedState.entity.entityName}' is expected.\n\n`
								+ `Entity located at: ${ErrorLocator.locateInternalState(outerState)}.`,
						)
					}

					try {
						MarkerComparator.assertEntityMarkersSubsetOf(targetHasOneMarker.fields, fieldsToConnect)
					} catch (error) {
						if (error instanceof LocalizedBindingError) {
							throw new BindingError(
								`EntityAccessor: cannot connect entity with key '${entityToConnect.key}' because its fields are`
									+ `incompatible with entities found at field '${fieldName}'. Make sure both trees are equivalent.\n\n`
									+ `${error.message}\n\n`
									+ (error.markerPath.length > 1
										? `Incompatibility found at: ${ErrorLocator.locateMarkerPath(error.markerPath)}.\n\n`
										: '')
									+ `Entity located at: ${ErrorLocator.locateInternalState(state)}.`,
							)
						}
						throw error
					}

					if (
						previouslyConnectedState === stateToConnect
						|| previouslyConnectedState.entity.id.value === stateToConnect.entity.id.value
					) {
						continue // Do nothing.
					}

					// TODO remove from planned deletions if appropriate

					this.treeStore.disposeOfRealm(previouslyConnectedState)

					let changesDelta = 0

					if (previouslyConnectedState.type === 'entityRealm') {
						changesDelta -= previouslyConnectedState.unpersistedChangesCount
					}

					const persistedId = persistedData?.get(targetHasOneMarker.placeholderName)?.value
					if (persistedId instanceof ServerId && persistedId.value === stateToConnect.entity.id.value) {
						changesDelta-- // It was removed from the list but now we're adding it back.
					} else if (persistedId instanceof ServerId && persistedId.value === previouslyConnectedState.entity.id.value) {
						changesDelta++ // We're changing it from the persisted id.
					} else if (!previouslyConnectedState.entity.id.existsOnServer) {
						if (
							persistedId === null // We're updating.
							|| (persistedId === undefined // We're creating.
								&& (!fieldsToConnect.hasAtLeastOneBearingField || !targetHasOneMarker.parameters.isNonbearing))
						) {
							changesDelta++
						}
					}
					if (stateToConnect.type === 'entityRealm') {
						changesDelta += stateToConnect.unpersistedChangesCount
					}

					// TODO do something about the existing state…

					this.stateInitializer.initializeEntityRealm(
						stateToConnect.entity.id,
						stateToConnect.entity.entityName,
						previouslyConnectedState.blueprint,
						stateToConnect,
					)

					this.eventManager.registerUpdatedConnection(state, targetHasOneMarker.placeholderName)
					this.eventManager.registerJustUpdated(
						state,
						changesDelta,
						state !== outerState && this.treeStore.isMirror(state),
					)
				}
			}
		})
	}

	public disconnectEntityAtField(
		outerState: EntityRealmState,
		fieldName: FieldName,
		initializeReplacement: EntityAccessor.BatchUpdatesHandler | undefined,
	) {
		this.eventManager.syncOperation(() => {
			const persistedData = this.treeStore.persistedEntityData.get(outerState.entity.id.uniqueValue)

			// All siblings need to get the same replacement, or else its data would be lost on persist.
			const replacements = new Map<PlaceholderName, {
				id: RuntimeId
				realms: (EntityRealmState | EntityRealmStateStub)[]
				primaryRealm: EntityRealmState | EntityRealmStateStub | undefined
			}>()

			// Initialize all the siblings first, so that none of them is created from a half-made change.
			for (const state of Array.from(StateIterator.eachSiblingRealm(outerState))) {
				if (state.entity.realms.get(state.realmKey) !== state) {
					continue // The row is nested in its own relation, and this realm has just been disposed of along with an outer one.
				}
				const targetHasOneMarkers = this.resolveHasOneRelationMarkers(getEntityMarker(state).fields, fieldName, 'disconnect', state === outerState)
				for (const targetHasOneMarker of targetHasOneMarkers) {
					const stateToDisconnect = state.children.get(targetHasOneMarker.placeholderName)

					if (
						stateToDisconnect === undefined
						|| (stateToDisconnect.type !== 'entityRealm' && stateToDisconnect.type !== 'entityRealmStub')
					) {
						OperationsHelpers.rejectInvalidAccessorTree()
					}

					this.treeStore.disposeOfRealm(stateToDisconnect)

					let changesDelta = 0

					if (stateToDisconnect.type === 'entityRealm') {
						changesDelta -= stateToDisconnect.unpersistedChangesCount
					}
					const persistedId = persistedData?.get(targetHasOneMarker.placeholderName)?.value

					if (persistedId instanceof ServerId) {
						if (persistedId.value === stateToDisconnect.entity.id.value) {
							changesDelta++ // Disconnecting the persisted entity.
						} else {
							// Do nothing. The entity that is being disconnected is already different from the one that is persisted,
							// and so we must have already accounted for this change.
						}
					} else if (persistedId === undefined || persistedId === null) {
						if (stateToDisconnect.entity.id.existsOnServer) {
							// We had connected a persisted entity, which increased the changes count,
							// but now are disconnecting it again.
							changesDelta--
						}
					} else {
						// Do nothing. Disconnecting unpersisted entities doesn't change the count.
					}

					let replacement = replacements.get(targetHasOneMarker.placeholderName)
					if (replacement === undefined) {
						replacement = { id: new UnpersistedEntityDummyId(), realms: [], primaryRealm: undefined }
						replacements.set(targetHasOneMarker.placeholderName, replacement)
					}
					const newRealm = this.stateInitializer.initializeEntityRealm(
						replacement.id,
						stateToDisconnect.entity.entityName,
						stateToDisconnect.blueprint,
					)
					replacement.realms.push(newRealm)
					if (state === outerState) {
						replacement.primaryRealm = newRealm
					}

					this.eventManager.registerUpdatedConnection(state, targetHasOneMarker.placeholderName)
					this.eventManager.registerJustUpdated(
						state,
						changesDelta,
						state !== outerState && this.treeStore.isMirror(state),
					)
				}
			}
			for (const { realms, primaryRealm } of replacements.values()) {
				this.stateInitializer.runImmediateUserInitialization(realms, primaryRealm ?? realms[0], initializeReplacement)
			}
		})
	}

	public deleteEntity(realm: EntityRealmState) {
		this.eventManager.syncOperation(() => {
			const outerState = realm.entity
			outerState.isScheduledForDeletion = true

			const entityId = outerState.id
			const replacementIds = new Map<EntityState, Map<PlaceholderName, RuntimeId>>()

			// A parent that is still a stub would later be initialized with this entity still in place, and so hide the deletion.
			for (const { blueprint } of Array.from(outerState.realms.values())) {
				if (blueprint.type === 'hasOne') {
					Array.from(StateIterator.eachSiblingRealm(blueprint.parent, blueprint.marker.placeholderName, this.treeStore.realmsInitializedAsMirrors))
				} else if (blueprint.type === 'listEntity') {
					Array.from(StateIterator.eachSiblingRealmChild(this.treeStore, blueprint.parent))
				}
			}

			for (const realmToDelete of outerState.realms.values()) {
				let parent: EntityRealmState | EntityRealmStateStub | EntityListState | undefined
				let changesDelta = 0

				if (realmToDelete.blueprint.type === 'listEntity') {
					parent = realmToDelete.blueprint.parent
					parent.children.delete(entityId.value)

					if (entityId.existsOnServer) {
						if (parent.plannedRemovals === undefined) {
							parent.plannedRemovals = new Map()
						}
						changesDelta++
						parent.plannedRemovals.set(entityId.value, 'delete')
					}
				} else if (realmToDelete.blueprint.type === 'hasOne') {
					parent = realmToDelete.blueprint.parent
					const placeholderName = realmToDelete.blueprint.marker.placeholderName

					if (entityId.existsOnServer) {
						if (parent.plannedHasOneDeletions === undefined) {
							parent.plannedHasOneDeletions = new Map()
						}
						changesDelta++
						parent.plannedHasOneDeletions.set(placeholderName, realmToDelete)
					}
					let parentReplacementIds = replacementIds.get(parent.entity)
					if (parentReplacementIds === undefined) {
						replacementIds.set(parent.entity, parentReplacementIds = new Map())
					}
					const replacementId = parentReplacementIds.get(placeholderName) ?? new UnpersistedEntityDummyId()
					parentReplacementIds.set(placeholderName, replacementId)

					this.stateInitializer.initializeEntityRealm(
						replacementId,
						outerState.entityName,
						realmToDelete.blueprint,
					)

					this.eventManager.registerUpdatedConnection(parent, placeholderName)
				} else if (realmToDelete.blueprint.type === 'subTree') {
					parent = undefined
					if (realmToDelete.type === 'entityRealm') {
						this.eventManager.registerJustUpdated(realmToDelete, 1)
					}
				} else {
					return assertNever(realmToDelete.blueprint)
				}

				if (parent) {
					if (realmToDelete.type === 'entityRealm') {
						// Undoing whatever this had caused
						changesDelta -= realmToDelete.unpersistedChangesCount
					}

					this.eventManager.registerJustUpdated(
						parent,
						changesDelta,
						realmToDelete !== realm && this.treeStore.isMirror(parent),
					)

					if (realmToDelete.type === 'entityRealm') {
						parent.childrenWithPendingUpdates?.delete(realmToDelete)
					}
					this.treeStore.disposeOfRealm(realmToDelete)
				}
			}
		})
	}

	private *resolveHasOneRelationMarkers(
		container: EntityFieldMarkersContainer,
		field: FieldName,
		type: 'connect' | 'disconnect',
		mustExists: boolean,
	): IterableIterator<HasOneRelationMarker> {
		const placeholders = container.placeholders.get(field)

		if (placeholders === undefined) {
			if (!mustExists) {
				return
			}
			throw new BindingError(`Cannot ${type} at field '${field}' as it wasn't registered during static render.`)
		}
		const normalizedPlaceholders = placeholders instanceof Set ? placeholders : [placeholders]

		for (const placeholderName of normalizedPlaceholders) {
			const hasOneRelation = container.markers.get(placeholderName)

			if (!(hasOneRelation instanceof HasOneRelationMarker)) {
				throw new BindingError(`Cannot ${type} at field '${field}' as it doesn't refer to a has one relation.`)
			}
			yield hasOneRelation
		}
	}
}
