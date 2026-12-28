import type { EntityId, EntityName, FieldName } from '@contember/binding-common'
import { ServerId } from '@contember/binding-common'
import { ErrorLocator } from './exceptions/ErrorLocator.js'
import type { EntityListState, EntityRealmState, EntityRealmStateStub, EntityState, StateNode } from './state/index.js'
import type { TreeStore } from './TreeStore.js'

type HasOneState = EntityRealmState | EntityRealmStateStub
type RelationState = HasOneState | EntityListState
type ChildState = StateNode | EntityRealmStateStub

/**
 * A row may be reached through several paths but each of its relations is only sent once, from the first one. This finds
 * changes that are only present in the other paths, and thus get lost. It only reads, the mutation is not affected.
 */
export class DroppedRelationReporter {
	private readonly skippedByHandled = new Map<ChildState, Set<RelationState>>()
	private readonly unsentBackReferences = new Map<ChildState, EntityRealmState>()

	public constructor(
		private readonly treeStore: TreeStore,
		private readonly isProcessed: (entity: EntityState) => boolean,
		private readonly isDeleteProcessed: (entityName: EntityName, id: EntityId) => boolean,
	) {}

	/** A relation leading back to the row we came from is left out, yet it counts as handled when the same row is reached again. */
	public addUnsentBackReference(reachedThrough: EntityRealmState, relation: RelationState): void {
		this.unsentBackReferences.set(relation, reachedThrough)
	}

	public addSkipped(handled: ChildState, skipped: ChildState): void {
		if (skipped.type === 'field' || (handled === skipped && !this.unsentBackReferences.has(handled))) {
			return
		}
		const skippedStates = this.skippedByHandled.get(handled)
		if (skippedStates === undefined) {
			this.skippedByHandled.set(handled, new Set([skipped]))
		} else {
			skippedStates.add(skipped)
		}
	}

	/** Has to wait for the whole mutation: what was skipped in one place may have been sent from another. */
	public report(): void {
		const messages = new Set<string | undefined>()
		for (const [handled, skippedStates] of this.skippedByHandled) {
			for (const skipped of skippedStates) {
				if (!isNeverPersisted(skipped) && this.isDropped(handled, skipped)) {
					messages.add(this.describe(handled, skipped))
					break
				}
			}
		}
		// Rows of the same list differ in their ids only, which are not to be printed.
		messages.forEach(it => it !== undefined && console.error(it))
	}

	private isDropped(handled: ChildState, skipped: RelationState): boolean {
		if (skipped.type === 'entityList') {
			return handled.type === 'entityList' && this.isListDropped(handled, skipped)
		}
		if (!isHasOne(handled) || skipped.blueprint.type !== 'hasOne') {
			return false
		}
		const { marker, parent } = skipped.blueprint
		if (this.unsentBackReferences.has(handled)) {
			return hasOwnChange(parent) && this.isChanged(skipped) && !this.isAddedToList(parent.entity, marker.parameters.field)
		}
		const deleted = parent.plannedHasOneDeletions?.get(marker.placeholderName)
		if (deleted !== undefined && deleted.entity.id.value === handled.entity.id.value) {
			return this.isStillPresent(handled)
		}
		const { id } = skipped.entity
		if (handled.entity.id.value === id.value) {
			const persistedValue = this.getPersistedValue(skipped)
			return handled.type === 'entityRealmStub'
				&& this.hasNestedChange(skipped, persistedValue instanceof ServerId && persistedValue.value === id.value)
		}
		if (id.existsOnServer || skipped.type === 'entityRealmStub') {
			// Connecting updates all the paths at once. This one has merely not been refreshed since an earlier persist.
			return false
		}
		if (marker.parameters.isNonbearing && !parent.entity.id.existsOnServer) {
			return false
		}
		return hasContentMissingIn(skipped, [handled])
	}

	private isListDropped(handled: EntityListState, skipped: EntityListState): boolean {
		const removedIds = Array.from(skipped.plannedRemovals?.keys() ?? [])
		if (removedIds.some(id => this.isStillPresent(handled.children.get(id)) && !this.isMoved(handled, id))) {
			return true
		}
		const isUnsent = this.unsentBackReferences.has(handled)
		const persistedIds = this.getPersistedValue(skipped)
		// The other path may have been initialized with a new item of its own.
		const hasOwnNewItem = Array.from(handled.children.values()).some(it => !it.entity.id.existsOnServer && !skipped.children.has(it.entity.id.value))

		return Array.from(skipped.children.values()).some(item => {
			const { existsOnServer, value: id } = item.entity.id
			const isLinkPersisted = persistedIds instanceof Set && persistedIds.has(id)

			if (isUnsent || handled.children.get(id)?.type === 'entityRealmStub') {
				return this.hasNestedChange(item, isLinkPersisted)
			}
			if (handled.children.has(id)) {
				return false
			}
			return existsOnServer
				? !isLinkPersisted && hasOwnChange(skipped)
				: !hasOwnNewItem && this.hasNestedChange(item, false)
		})
	}

	/** Adding a row to a list of another parent takes it away from the original one, so there is no need for the removal to be sent. */
	private isMoved(list: EntityListState, id: EntityId): boolean {
		const row = list.children.get(id)
		if (row === undefined || list.blueprint.type !== 'hasMany') {
			return false
		}
		const { parent, marker } = list.blueprint
		const { type } = this.treeStore.schema.getEntityRelation(parent.entity.entityName, marker.parameters.field)
		const field = this.treeStore.getPathBackToParent(row)?.fieldBackToParent
		return type === 'OneHasMany' && field !== undefined && this.isAddedToList(row.entity, field)
	}

	/** Finds out whether there is a new item of a list that has the given field on the other side of the relation. */
	private isAddedToList(row: EntityState, field: FieldName): boolean {
		return Array.from(row.realms.values()).some(realm => {
			if (realm.blueprint.type !== 'listEntity' || this.treeStore.getPathBackToParent(realm)?.fieldBackToParent !== field) {
				return false
			}
			const persistedIds = this.getPersistedValue(realm.blueprint.parent)
			return !(persistedIds instanceof Set && persistedIds.has(row.id.value))
		})
	}

	/** Removing a row applies to all the paths, except for those that are only initialized afterwards. */
	private isStillPresent(row: HasOneState | undefined): boolean {
		return row !== undefined
			&& !row.entity.isScheduledForDeletion
			&& !this.isDeleteProcessed(row.entity.entityName, row.entity.id.value)
	}

	private hasNestedChange(row: HasOneState, isLinkPersisted: boolean): boolean {
		return row.type === 'entityRealm'
			// Nested changes of a row that is only being connected are never sent, regardless of the paths.
			&& (isLinkPersisted || !row.entity.id.existsOnServer)
			&& this.hasUnsentChange(row)
	}

	private hasUnsentChange(state: EntityRealmState | EntityListState): boolean {
		if (state.type === 'entityRealm' && this.isProcessed(state.entity)) {
			return false
		}
		const children = Array.from<ChildState>(state.children.values())
		return children.some(it => isInitializedRelation(it) && this.hasUnsentChange(it))
			// Neither is enough on its own: the count includes rows deleted since, and a link may differ only for not being refreshed.
			|| (hasOwnChange(state) && children.some(it => this.isChanged(it)))
	}

	private isChanged(child: ChildState): boolean {
		if (child.type === 'field') {
			return child.hasUnpersistedChanges
		}
		if (child.type === 'entityList') {
			return false
		}
		const { blueprint, entity } = child
		if (blueprint.type === 'hasOne') {
			const persisted = this.getPersistedValue(child)
			const isUnlinked = !(persisted instanceof ServerId) || this.isDeleteProcessed(persisted.entityName, persisted.value)
			return (isUnlinked ? undefined : persisted.value) !== (entity.id.existsOnServer ? entity.id.value : undefined)
				&& !blueprint.parent.plannedHasOneDeletions?.has(blueprint.marker.placeholderName)
		}
		if (blueprint.type === 'listEntity') {
			const persistedIds = this.getPersistedValue(blueprint.parent)
			return entity.id.existsOnServer && !(persistedIds instanceof Set && persistedIds.has(entity.id.value))
		}
		return false
	}

	private getPersistedValue({ blueprint }: HasOneState | EntityListState) {
		if (blueprint.type !== 'hasOne' && blueprint.type !== 'hasMany') {
			return undefined
		}
		return this.treeStore.persistedEntityData.get(blueprint.parent.entity.id.uniqueValue)?.get(blueprint.marker.placeholderName)?.value
	}

	private describe(handled: ChildState, skipped: RelationState): string | undefined {
		const used = locateRelation(handled)
		const dropped = locateRelation(skipped)
		if (used === undefined || dropped === undefined) {
			return undefined
		}
		const { entityName, field, path } = dropped
		const reachedThrough = this.unsentBackReferences.get(handled)
		const usedPath = reachedThrough === undefined ? used.path : `${ErrorLocator.locateInternalState(reachedThrough)}.${field}`

		return `A change of ${entityName}.${field} has not been saved.\n`
			+ `The same ${entityName} is present in the page several times and only one of the places is used:\n`
			+ `  used:      ${usedPath}\n`
			+ `  not saved: ${path}`
	}
}

const isHasOne = (state: ChildState): state is HasOneState => state.type === 'entityRealm' || state.type === 'entityRealmStub'

const isInitializedRelation = (state: ChildState): state is EntityRealmState | EntityListState =>
	state.type === 'entityRealm' || state.type === 'entityList'

/** The count of a parent includes those of its children. */
const hasOwnChange = (state: EntityRealmState | EntityListState): boolean => {
	const relations = Array.from<ChildState>(state.children.values()).filter(isInitializedRelation)
	return state.unpersistedChangesCount > relations.reduce((count, it) => count + it.unpersistedChangesCount, 0)
}

const locateRelation = (state: ChildState): { entityName: EntityName; field: FieldName; path: string } | undefined => {
	if (state.type === 'field' || (state.blueprint.type !== 'hasOne' && state.blueprint.type !== 'hasMany')) {
		return undefined
	}
	const { parent, marker } = state.blueprint
	const field = marker.parameters.field
	return { entityName: parent.entity.entityName, field, path: `${ErrorLocator.locateInternalState(parent)}.${field}` }
}

const isNeverPersisted = ({ blueprint }: RelationState): boolean => {
	if (blueprint.type === 'subTree') {
		return blueprint.marker.parameters.isCreating && blueprint.marker.parameters.isUnpersisted
	}
	return blueprint.parent !== undefined && isNeverPersisted(blueprint.parent)
}

/**
 * Each path holds a new row of its own, often filled with the same initial values. These cannot be told apart from what
 * the user entered, so only what the used rows lack altogether counts as missing.
 */
const hasContentMissingIn = (row: EntityRealmState, usedRows: HasOneState[]): boolean => {
	const usedRealms = usedRows
		.flatMap(it => Array.from(it.entity.realms.values()))
		.filter(it => it.type === 'entityRealm')

	return Array.from(row.children).some(([placeholderName, child]) => {
		const used = usedRealms.flatMap(it => it.children.get(placeholderName) ?? [])

		if (child.type === 'field') {
			return child.hasUnpersistedChanges
				&& !child.fieldMarker.isNonbearing
				&& !used.some(it => it.type === 'field' && (it.value !== null || (it.touchLog?.size ?? 0) > 0))
		}
		if (child.type === 'entityList') {
			const usedItems = used.flatMap(it => it.type === 'entityList' ? Array.from(it.children.values()) : [])
			return Array.from(child.children.values()).some(item =>
				item.entity.id.existsOnServer
					? !usedItems.some(it => it.entity.id.value === item.entity.id.value)
					: item.type === 'entityRealm' && hasContentMissingIn(item, []) && usedItems.every(it => hasContentMissingIn(item, [it]))
			)
		}
		if (child.blueprint.type === 'hasOne' && child.blueprint.marker.parameters.isNonbearing) {
			return false
		}
		const usedTargets = used.filter(isHasOne)
		if (usedTargets.some(it => it.entity.id.existsOnServer)) {
			return false
		}
		return child.entity.id.existsOnServer || (child.type === 'entityRealm' && hasContentMissingIn(child, usedTargets))
	})
}
