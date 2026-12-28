import type { FieldValue, PlaceholderName } from '@contember/binding-common'
import { assertNever } from '@contember/binding-common'
import type { TreeStore } from '../TreeStore.js'
import type { EntityListState } from './EntityListState.js'
import type { EntityRealmState } from './EntityRealmState.js'
import type { FieldState } from './FieldState.js'
import { getEntityMarker } from './getEntityMarker.js'
import type { RootStateNode, StateINode, StateNode } from './StateNode.js'

export class StateIterator {
	public static *eachSiblingRealm(
		state: EntityRealmState,
		relevantPlaceholder?: PlaceholderName,
		realmsInitializedAsMirrors?: WeakSet<EntityRealmState>,
	): IterableIterator<EntityRealmState> {
		for (let [realmKey, realm] of state.entity.realms) {
			if (realm.type === 'entityRealmStub') {
				if (relevantPlaceholder === undefined || getEntityMarker(realm).fields.markers.has(relevantPlaceholder)) {
					realm.getAccessor()
					realm = state.entity.realms.get(realmKey) as EntityRealmState
					realmsInitializedAsMirrors?.add(realm)
				} else {
					// This realm is irrelevant. No need to force-initialize it.
					continue
				}
			}
			yield realm
		}
	}

	// Note that this only yields siblings with the same placeholderName!
	public static *eachSiblingRealmChild<Value extends FieldValue, S extends EntityListState | FieldState<Value>>(
		treeStore: TreeStore,
		state: S & StateNode<Value>,
	): IterableIterator<S> {
		if (state.type === 'entityList' && state.blueprint.parent === undefined) {
			// Top-level entity list
			for (const [, rootStates] of treeStore.subTreeStatesByRoot) {
				const rootList = rootStates.get(state.blueprint.marker.placeholderName)
				if (rootList?.type === 'entityList') {
					yield rootList as S
				}
			}
			return
		}

		let closestEntityRealm: EntityRealmState
		let placeholderName: PlaceholderName

		if (state.type === 'field') {
			closestEntityRealm = state.parent
			placeholderName = state.placeholderName
		} else if (state.type === 'entityList') {
			closestEntityRealm = state.blueprint.parent! // The parent-less case is handled above. Hence the assertion.
			placeholderName = state.blueprint.marker.placeholderName
		} else {
			return assertNever(state)
		}

		const realmsInitializedAsMirrors = state.type === 'entityList' ? treeStore.realmsInitializedAsMirrors : undefined
		for (const realm of this.eachSiblingRealm(closestEntityRealm, placeholderName, realmsInitializedAsMirrors)) {
			const child = realm.children.get(placeholderName)
			if (child === undefined) {
				continue
			}
			if (child.type === state.type) {
				yield child as S
			}
		}
	}

	public static *depthFirstAllNodes(root: StateNode): IterableIterator<StateNode> {
		switch (root.type) {
			case 'entityRealm':
			case 'entityList':
				for (const childState of root.children.values()) {
					switch (childState.type) {
						case 'field':
						case 'entityRealm':
						case 'entityList':
							yield* this.depthFirstAllNodes(childState)
							break
						case 'entityRealmStub':
							break
						default:
							return assertNever(childState)
					}
				}
				break
			case 'field':
				break
			default:
				return assertNever(root)
		}
		yield root
	}

	public static *depthFirstINodes(
		root: StateINode,
		match?: (iNode: StateINode) => boolean,
	): IterableIterator<StateINode> {
		switch (root.type) {
			case 'entityRealm':
			case 'entityList':
				for (const childState of root.children.values()) {
					if (childState.type === 'entityRealm' || childState.type === 'entityList') {
						yield* this.depthFirstINodes(childState, match)
					}
				}
				break
			default:
				return assertNever(root)
		}
		if (match === undefined || match(root)) {
			yield root
		}
	}

	public static *eachRootState(treeStore: TreeStore): IterableIterator<[PlaceholderName, RootStateNode]> {
		for (const rootStates of treeStore.subTreeStatesByRoot.values()) {
			yield* rootStates.entries()
		}
	}
}
