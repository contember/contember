import type { EntityName, EntityRealmKey, PlaceholderName, RuntimeId, UnpersistedEntityDummyId } from '@contember/binding-common'
import type { EntityRealmState, EntityRealmStateStub } from './EntityRealmState.js'
import type { FieldState } from './FieldState.js'

export interface EntityState {
	// For each field changed in any of the realms, a state that holds the entered value. Realms initialized later on start with it.
	changedFields: Map<PlaceholderName, FieldState>
	entityName: EntityName
	hasIdSetInStone: boolean // Initially, ids may be changed but only up to a certain point. This marks that point.
	id: RuntimeId
	isScheduledForDeletion: boolean
	// Whether it only stands for an empty has-one relation or an initial list item, as opposed to a row that was added or connected.
	isPlaceholder: boolean
	// The realms of a placeholder show a single empty slot, and so just one of them initializes it.
	isPlaceholderInitialized: boolean
	maidenId: UnpersistedEntityDummyId | undefined
	realms: Map<EntityRealmKey, EntityRealmState | EntityRealmStateStub>
}
