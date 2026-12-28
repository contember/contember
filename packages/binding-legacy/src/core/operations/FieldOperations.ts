import { isUuid } from '@contember/utilities'
import type { FieldValue } from '@contember/binding-common'
import {
	BindingError,
	ClientGeneratedUuid,
	ErrorAccessor,
	EventListenersStore,
	FieldAccessor,
	PRIMARY_KEY_NAME,
	ServerId,
} from '@contember/binding-common'
import type { AccessorErrorManager } from '../AccessorErrorManager.js'
import { EventManager } from '../EventManager.js'
import { FieldState, StateIterator } from '../state/index.js'
import type { StateInitializer } from '../StateInitializer.js'
import type { TreeStore } from '../TreeStore.js'
import { OperationsHelpers } from './OperationsHelpers.js'

export class FieldOperations {
	public constructor(
		private readonly accessorErrorManager: AccessorErrorManager,
		private readonly eventManager: EventManager,
		private readonly stateInitializer: StateInitializer,
		private readonly treeStore: TreeStore,
	) {}

	public addError(fieldState: FieldState<any>, error: ErrorAccessor.Error): () => void {
		return this.accessorErrorManager.addError(fieldState, error)
	}

	public clearErrors(fieldState: FieldState<any>): void {
		return this.accessorErrorManager.clearErrorsByState(fieldState)
	}

	public addEventListener<
		Type extends keyof FieldAccessor.FieldEventListenerMap,
		Value extends FieldValue = FieldValue,
	>(
		state: FieldState<Value>,
		event: { type: Type; key?: string },
		listener: FieldAccessor.FieldEventListenerMap<Value>[Type],
	): () => void {
		if (!state.eventListeners) {
			state.eventListeners = new EventListenersStore()
		}
		return state.eventListeners.add(event, listener)
	}

	public updateValue<Value extends FieldValue = FieldValue>(
		fieldState: FieldState<Value>,
		newValue: Value | null,
		{ agent = 'user' }: FieldAccessor.UpdateOptions = {},
	) {
		this.eventManager.syncOperation(() => {
			const { placeholderName } = fieldState
			if (placeholderName === PRIMARY_KEY_NAME) {
				const entity = fieldState.parent.entity

				if (import.meta.env.DEV) {
					if (newValue !== fieldState.value && (fieldState.touchLog !== undefined || entity.hasIdSetInStone)) {
						throw new BindingError(
							`Trying to set the '${PRIMARY_KEY_NAME}' field for the second time. This is prohibited.\n`
								+ `Once set, it is immutable.`,
						)
					}
					if (typeof newValue !== 'string' || !isUuid(newValue)) {
						throw new BindingError(
							`Invalid value supplied for the '${PRIMARY_KEY_NAME}' field. `
								+ `Expecting a valid uuid but '${newValue}' was given.\n`
								+ `Hint: you may use 'FieldAccessor.asUuid.setToUuid()'.`,
						)
					}
					if (this.treeStore.entityStore.has(ServerId.formatUniqueValue(newValue, entity.entityName))) {
						throw new BindingError(
							`Trying to set the '${PRIMARY_KEY_NAME}' field to '${newValue}' which is a valid uuid but is not unique. `
								+ `It is already in use by an existing entity.`,
						)
					}
				}
				if (typeof newValue !== 'string') {
					throw new BindingError()
				}
				OperationsHelpers.changeEntityId(
					this.treeStore,
					this.eventManager,
					this.stateInitializer,
					entity,
					new ClientGeneratedUuid(newValue),
				)
			}
			// Initialize all the siblings first, so that none of them is created from a half-made change.
			const siblingFields = Array.from(StateIterator.eachSiblingRealmChild(this.treeStore, fieldState))
			for (const field of siblingFields) {
				if (newValue === field.value) {
					continue
				}
				if (field.touchLog === undefined) {
					field.touchLog = new Set()
				}
				field.touchLog.add(agent)
				field.value = newValue

				const resolvedValue = field.fieldMarker.defaultValue === undefined
					? newValue
					: newValue === null
					? field.fieldMarker.defaultValue
					: newValue
				const normalizedPersistedValue = field.persistedValue === undefined ? null : field.persistedValue
				const hadUnpersistedChangesBefore = field.hasUnpersistedChanges
				const hasUnpersistedChangesNow = resolvedValue !== normalizedPersistedValue
				field.hasUnpersistedChanges = hasUnpersistedChangesNow

				let changesDelta = EventManager.NO_CHANGES_DIFFERENCE

				if (OperationsHelpers.influencesChangesCount(field)) {
					if (!hadUnpersistedChangesBefore && hasUnpersistedChangesNow) {
						changesDelta++
					} else if (hadUnpersistedChangesBefore && !hasUnpersistedChangesNow) {
						changesDelta--
					}
				}

				this.eventManager.registerJustUpdated(
					field,
					changesDelta,
					field !== fieldState && this.treeStore.isMirror(field.parent),
				)
			}
			const changedField = siblingFields.find(it => it.hasUnpersistedChanges)
			if (changedField === undefined) {
				fieldState.parent.entity.changedFields.delete(fieldState.placeholderName)
			} else {
				fieldState.parent.entity.changedFields.set(fieldState.placeholderName, changedField)
			}
		})
	}
}
