import type { EntityName, EntityRealmKey, RuntimeId, UnpersistedEntityDummyId } from '@contember/binding-common'
import type { EntityRealmState, EntityRealmStateStub } from './EntityRealmState.js'

export interface EntityState {
	entityName: EntityName
	hasIdSetInStone: boolean // Initially, ids may be changed but only up to a certain point. This marks that point.
	id: RuntimeId
	isScheduledForDeletion: boolean
	// Whether it only stands for an empty has-one relation or an initial list item, as opposed to a row that was added or connected.
	isPlaceholder: boolean
	// The realms of a placeholder show a single empty slot, and so just one of them initializes it, provided that it is still empty.
	isPlaceholderInitialized: boolean
	maidenId: UnpersistedEntityDummyId | undefined
	realms: Map<EntityRealmKey, EntityRealmState | EntityRealmStateStub>
}
