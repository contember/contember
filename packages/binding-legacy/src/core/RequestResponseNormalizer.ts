import { ReceivedDataTree, ReceivedEntityData, ServerId } from '@contember/binding-common'
import { BindingError } from '@contember/binding-common'
import { PRIMARY_KEY_NAME } from '@contember/binding-common'
import { EntityId } from '@contember/binding-common'
import {
	EntityFieldMarkers,
	EntityListSubTreeMarker,
	EntitySubTreeMarker,
	FieldMarker,
	HasManyRelationMarker,
	HasOneRelationMarker,
	MarkerTreeRoot,
} from '@contember/binding-common'
import { SubMutationOperation } from './MutationGenerator.js'
import { assertNever } from '@contember/binding-common'
import { NormalizedPersistedData, PersistedEntityDataStore, SingleEntityPersistedData } from '../accessorTree/index.js'

export class RequestResponseNormalizer {
	public static mergeInQueryResponse(
		original: NormalizedPersistedData,
		newPersistedData: ReceivedDataTree,
		markerTree: MarkerTreeRoot,
	): void {
		const { subTreeDataStore, persistedEntityDataStore } = original

		for (const [placeholder, marker] of markerTree.subTrees) {
			const data = newPersistedData[placeholder] ?? null
			if (marker instanceof EntitySubTreeMarker) {
				if (data === null) {
					subTreeDataStore.delete(placeholder)
				} else {
					if (Array.isArray(data)) {
						throw new BindingError()
					}
					const id = this.processEntityData(persistedEntityDataStore, data, marker.fields.markers)
					subTreeDataStore.set(placeholder, id)
				}
			} else if (marker instanceof EntityListSubTreeMarker) {
				const subTreeListIds = new Set<EntityId>()
				if (!Array.isArray(data)) {
					throw new BindingError()
				}
				for (const row of data) {
					const id = this.processEntityData(persistedEntityDataStore, row, marker.fields.markers)
					subTreeListIds.add(id.value)
				}
				subTreeDataStore.set(placeholder, subTreeListIds)
			} else {
				throw new BindingError()
			}
		}
	}

	public static mergeInMutationResponse(
		original: NormalizedPersistedData,
		newPersistedData: ReceivedDataTree,
		operations: SubMutationOperation[],
	): void {
		const { subTreeDataStore, persistedEntityDataStore } = original

		for (const operation of operations) {
			const receivedData = newPersistedData[operation.alias]

			// probably multiple operations removing same entity, resulting in no data for some of them
			if (!receivedData) {
				continue
			}
			if (Array.isArray(receivedData)) {
				throw new BindingError()
			}

			if (operation.subTreeType === 'none') {
				this.processEntityData(persistedEntityDataStore, receivedData, operation.markers)
				continue
			}
			const { subTreePlaceholder, subTreeType } = operation

			if (operation.type === 'update' || operation.type === 'create') {
				const id = this.processEntityData(persistedEntityDataStore, receivedData, operation.markers)
				if (subTreeType === 'single') {
					subTreeDataStore.set(subTreePlaceholder, id)
				} else if (subTreeType === 'list') {
					const list = subTreeDataStore.get(subTreePlaceholder)

					if (list instanceof Set) {
						// TODO this is somewhat dubious because we're essentially just guessing the order of the entities
						// 		and just carelessly put the new one at the end.
						list.add(id.value)
					} else if (list === undefined) {
						// That's fine. This is probably just an isCreating sub-tree.
						subTreeDataStore.set(subTreePlaceholder, new Set([id.value]))
					} else {
						throw new BindingError()
					}
				} else {
					return assertNever(subTreeType)
				}
			} else if (operation.type === 'delete') {
				const id = this.extractId(receivedData)
				// TODO there are potentially some references to entityId that this whole process won't quite remove.
				// 		That's a memory leak. Probably not particularly severe in most cases but still.
				persistedEntityDataStore.delete(id.uniqueValue)
				if (subTreeType === 'single') {
					subTreeDataStore.delete(subTreePlaceholder)
				} else if (subTreeType === 'list') {
					const list = subTreeDataStore.get(subTreePlaceholder)

					if (!(list instanceof Set)) {
						throw new BindingError()
					}
					list.delete(id.value)
				} else {
					return assertNever(subTreeType)
				}
			} else {
				return assertNever(operation)
			}
		}
	}

	private static processEntityData(entityMap: PersistedEntityDataStore, entityData: ReceivedEntityData, fields: EntityFieldMarkers): ServerId {
		const id = this.extractId(entityData)
		const presentEntityData: SingleEntityPersistedData = entityMap.get(id.uniqueValue) ?? new Map()
		entityMap.set(id.uniqueValue, presentEntityData)

		for (const [placeholder, field] of fields) {
			const value = entityData[placeholder]
			const metaFlags = {
				readable: entityData._meta?.[field.parameters.field]?.readable ?? undefined,
				updatable: entityData._meta?.[field.parameters.field]?.updatable ?? undefined,
			}
			if (field instanceof FieldMarker) {
				presentEntityData.set(placeholder, {
					value,
					...metaFlags,
				})
			} else if (field instanceof HasOneRelationMarker) {
				if (value === null) {
					presentEntityData.set(placeholder, {
						value: null,
						...metaFlags,
					})
				} else {
					presentEntityData.set(placeholder, {
						value: this.processEntityData(entityMap, value as ReceivedEntityData, field.fields.markers),
						...metaFlags,
					})
				}
			} else if (field instanceof HasManyRelationMarker) {
				const ids = presentEntityData.get(placeholder)?.value ?? new Set()
				presentEntityData.set(placeholder, {
					value: ids,
					...metaFlags,
				})
				if (!(ids instanceof Set)) {
					throw new BindingError()
				}
				ids.clear()
				for (const row of value as ReceivedEntityData[]) {
					const id = this.processEntityData(entityMap, row, field.fields.markers)
					ids.add(id.value)
				}
			} else {
				throw new Error()
			}
		}

		return id
	}

	private static extractId(entityData: ReceivedEntityData): ServerId {
		const primaryKey: EntityId | undefined = entityData[PRIMARY_KEY_NAME]

		if (primaryKey === undefined) {
			throw new BindingError(`The server has responded with an entity that lacks a primary key.`)
		}

		return new ServerId(primaryKey, entityData.__typename)
	}
}
