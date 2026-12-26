import { ContentMutation, ContentQuery, ContentQueryBuilder, Input } from '@contember/client'
import { ClientGeneratedUuid, ReceivedEntityData, ServerId } from '@contember/binding-common'
import { BindingError } from '@contember/binding-common'
import { PRIMARY_KEY_NAME, TYPENAME_KEY_NAME } from '@contember/binding-common'
import { EntityFieldMarkers, HasManyRelationMarker, HasOneRelationMarker } from '@contember/binding-common'
import type { EntityId, EntityName, FieldName, PlaceholderName, RemovalType, UniqueWhere } from '@contember/binding-common'
import { isEmptyObject } from '../utils/index.js'
import { assertNever } from '@contember/binding-common'
import { QueryGenerator } from './QueryGenerator.js'
import { MutationAlias } from './requestAliases/index.js'
import {
	EntityListState,
	EntityRealmState,
	EntityRealmStateStub,
	EntityState,
	FieldState,
	getEntityMarker,
	RootStateNode,
	StateIterator,
} from './state/index.js'
import type { TreeStore } from './TreeStore.js'
import { EntityFieldPersistedData, EntityFieldPersistedValue } from '../accessorTree/index.js'
import { ConflictingChangesError } from './exceptions/ConflictingChangesError.js'
import { ErrorLocator } from './exceptions/ErrorLocator.js'

type RealmChild = FieldState | EntityListState | EntityRealmState | EntityRealmStateStub

type ProcessedPlaceholdersByEntity = Map<EntityState, Set<PlaceholderName>>

export type SubMutationOperation =
	& {
		alias: string
		subTreePlaceholder: PlaceholderName
		subTreeType: 'list' | 'single'
	}
	& (
		| { type: 'delete'; id: EntityId }
		| { type: 'update'; markers: EntityFieldMarkers; id: EntityId }
		| { type: 'create'; markers: EntityFieldMarkers; id: EntityId }
	)

export type PersistMutationResult = {
	mutations: Record<string, ContentMutation<ReceivedEntityData>>
	operations: SubMutationOperation[]
	/**
	 * Reads of the changed sub-trees that got no mutation because another sub-tree has already covered all their changes.
	 * The response to that mutation lacks the fields which only these sub-trees contain.
	 */
	readBackQueries: Record<string, ContentQuery<Record<string, unknown> | null>>
	readBackOperations: SubMutationOperation[]
}

// TODO enforce correct expected mutations in dev mode.
export class MutationGenerator {
	private aliasCounter = 1
	private processedPlaceholdersByEntity: ProcessedPlaceholdersByEntity = new Map()
	private processedDeletes = new Set<string>()
	private readBackCandidates: { subTreePlaceholder: PlaceholderName; subTreeType: 'list' | 'single'; realmState: EntityRealmState }[] = []

	private constructor(
		private readonly treeStore: TreeStore,
		private readonly qb: ContentQueryBuilder,
	) {
	}

	public static getPersistMutation(treeStore: TreeStore, qb: ContentQueryBuilder): PersistMutationResult {
		return new MutationGenerator(treeStore, qb).getPersistMutation()
	}

	private getPersistMutation(): PersistMutationResult {
		const mutations: Record<string, ContentMutation<any>> = {}
		const operations: SubMutationOperation[] = []

		for (const [placeholderName, subTreeState] of this.getChangedRoots()) {
			if (subTreeState.type === 'entityRealm') {
				if (
					subTreeState.blueprint.type === 'subTree' && subTreeState.blueprint.marker.parameters.isCreating
					&& subTreeState.blueprint.marker.parameters.isUnpersisted
				) {
					continue
				}
				const subMutation = this.createMutation(
					placeholderName,
					'single',
					subTreeState.entity.id.value,
					subTreeState,
				)
				if (subMutation) {
					mutations[subMutation[1].alias] = subMutation[0]
					operations.push(subMutation[1])
				}
			} else if (subTreeState.type === 'entityList') {
				if (
					subTreeState.blueprint.type === 'subTree' && subTreeState.blueprint.marker.parameters.isCreating
					&& subTreeState.blueprint.marker.parameters.isUnpersisted
				) {
					continue
				}
				for (const childState of subTreeState.children.values()) {
					if (childState.type === 'entityRealmStub') {
						// TODO there can be a forceCreate somewhere in there that we're hereby ignoring.
						continue
					}
					const subMutation = this.createMutation(
						placeholderName,
						'list',
						childState.entity.id.value,
						childState,
					)
					if (subMutation) {
						mutations[subMutation[1].alias] = subMutation[0]
						operations.push(subMutation[1])
					}
				}
				if (subTreeState.plannedRemovals) {
					for (const [removedId, removalType] of subTreeState.plannedRemovals) {
						if (removalType === 'disconnect') {
							continue
						}
						if (removalType === 'delete') {
							const key = `${subTreeState.entityName}#${removedId}`
							if (this.processedDeletes.has(key)) {
								continue
							}
							this.processedDeletes.add(key)
							const alias = this.createAlias()
							mutations[alias] = this.createDeleteMutation(
								subTreeState.entityName,
								removedId,
							)
							operations.push({ alias, subTreePlaceholder: placeholderName, subTreeType: 'list', type: 'delete', id: removedId })
						} else {
							assertNever(removalType)
						}
					}
				}
			} else {
				assertNever(subTreeState)
			}
		}

		const readBackQueries: PersistMutationResult['readBackQueries'] = {}
		const readBackOperations: SubMutationOperation[] = []
		if (operations.length > 0) {
			for (const { subTreePlaceholder, subTreeType, realmState } of this.readBackCandidates) {
				const alias = this.createAlias()
				const { entityName, id } = realmState.entity
				const markers = getEntityMarker(realmState).fields.markers

				readBackQueries[alias] = this.qb.get(
					entityName,
					{ by: { [PRIMARY_KEY_NAME]: id.value } },
					it => QueryGenerator.registerQueryPart(markers, it),
				)
				readBackOperations.push({ alias, subTreePlaceholder, subTreeType, type: 'update', markers, id: id.value })
			}
		}

		return { mutations, operations, readBackQueries, readBackOperations }
	}

	private getChangedRoots(): [PlaceholderName, RootStateNode][] {
		const roots = Array.from(this.treeStore.subTreeStatesByRoot.values())
			.flatMap(rootStates => Array.from(rootStates).reverse())
			.filter(([, state]) => state.unpersistedChangesCount > 0)

		// Whatever a root merely mirrors is to be persisted through the root where the change was actually made.
		return [
			...roots.filter(([, state]) => this.treeStore.directlyChangedRoots.has(state)),
			...roots.filter(([, state]) => !this.treeStore.directlyChangedRoots.has(state)),
		]
	}

	private createMutation(
		subTreePlaceholder: PlaceholderName,
		subTreeType: 'list' | 'single',
		entityId: EntityId,
		realmState: EntityRealmState,
	): [ContentMutation<any>, SubMutationOperation] | undefined {
		if (realmState.unpersistedChangesCount === 0) {
			// Bail out early
			return undefined
		}
		const fieldMarkers = getEntityMarker(realmState).fields.markers

		const alias = this.createAlias()

		if (realmState.entity.isScheduledForDeletion) {
			const mutation = this.createDeleteMutation(
				realmState.entity.entityName,
				entityId,
			)
			return [
				mutation,
				{
					alias,
					subTreePlaceholder,
					subTreeType,
					type: 'delete',
					id: entityId,
				},
			]
		} else if (!realmState.entity.id.existsOnServer) {
			const builder = this.createCreateMutation(
				realmState,
				fieldMarkers,
			)
			if (!builder) {
				return undefined
			}
			return [
				builder,
				{
					alias,
					subTreePlaceholder,
					subTreeType,
					type: 'create',
					markers: fieldMarkers,
					id: entityId,
				},
			]
		}
		const builder = this.createUpdateMutation(
			realmState,
			fieldMarkers,
		)
		if (!builder) {
			this.readBackCandidates.push({ subTreePlaceholder, subTreeType, realmState })
			return undefined
		}
		return [
			builder,
			{
				alias,
				subTreePlaceholder,
				subTreeType,
				type: 'update',
				id: entityId,
				markers: fieldMarkers,
			},
		]
	}

	private createDeleteMutation(
		entityName: EntityName,
		deletedId: EntityId,
	): ContentMutation<any> {
		return this.qb.delete(entityName, {
			by: { [PRIMARY_KEY_NAME]: deletedId },
		}, it => it.$(PRIMARY_KEY_NAME).$('__typename'))
	}

	private createUpdateMutation(
		entityRealm: EntityRealmState,
		fieldMarkers: EntityFieldMarkers,
	): ContentMutation<any> | undefined {
		const input = this.getUpdateDataInput(entityRealm)

		if (input === undefined) {
			return undefined
		}

		const runtimeId = entityRealm.entity.id

		if (!runtimeId.existsOnServer) {
			return undefined
		}

		return this.qb.update(entityRealm.entity.entityName, {
			by: {
				[PRIMARY_KEY_NAME]: runtimeId.value,
			},
			data: input,
		}, it => QueryGenerator.registerQueryPart(fieldMarkers, it).$(PRIMARY_KEY_NAME).$('__typename'))
	}

	private createCreateMutation(
		entityRealm: EntityRealmState,
		fieldMarkers: EntityFieldMarkers,
	): ContentMutation<any> | undefined {
		const input = this.getCreateDataInput(entityRealm)
		if (input === undefined) {
			return undefined
		}

		return this.qb.create(entityRealm.entity.entityName, {
			data: input,
		}, it => QueryGenerator.registerQueryPart(fieldMarkers, it).$(PRIMARY_KEY_NAME).$('__typename'))
	}

	private getCreateDataInput(
		currentState: EntityRealmState | EntityRealmStateStub,
	): Input.CreateDataInput | undefined {
		let processedPlaceholders = this.processedPlaceholdersByEntity.get(currentState.entity)

		if (processedPlaceholders === undefined) {
			this.processedPlaceholdersByEntity.set(currentState.entity, processedPlaceholders = new Set())
		}

		if (currentState.type === 'entityRealmStub') {
			// TODO If there's a forceCreate, this is wrong.
			return undefined
		}

		const result: Input.CreateDataInput = {}
		const siblings = Array.from(StateIterator.eachSiblingRealm(currentState), state => ({
			state,
			hasBearingField: getEntityMarker(state).fields.hasAtLeastOneBearingField,
			nonbearingFields: new Map<PlaceholderName, RealmChild>(),
		}))

		for (const { state, nonbearingFields } of siblings) {
			for (const [placeholderName, fieldState] of state.children) {
				if (processedPlaceholders.has(placeholderName)) {
					continue
				}
				if (this.isNonbearing(fieldState)) {
					nonbearingFields.set(placeholderName, fieldState)
					continue
				}
				processedPlaceholders.add(placeholderName)
				this.addToCreateDataInput(result, state, fieldState, false)
			}
		}

		// Nonbearing fields are only added once the bearing fields of *all* the siblings are known. The siblings without any
		// bearing field go first since these may cause the entity to be created on their own.
		const isWithoutBearingField = siblings.every(it => !it.hasBearingField)
		for (
			const { state, hasBearingField, nonbearingFields } of [
				...siblings.filter(it => !it.hasBearingField),
				...siblings.filter(it => it.hasBearingField),
			]
		) {
			const isCreatedOnItsOwn = isWithoutBearingField || (!hasBearingField && state.unpersistedChangesCount > 0)
			if (isEmptyObject(result) && !isCreatedOnItsOwn) {
				continue
			}
			for (const [placeholderName, fieldState] of nonbearingFields) {
				if (processedPlaceholders.has(placeholderName)) {
					continue
				}
				processedPlaceholders.add(placeholderName)
				this.addToCreateDataInput(result, state, fieldState, true)
			}
		}

		for (const { state } of siblings) {
			const setOnCreate = getEntityMarker(state).parameters.setOnCreate
			if (setOnCreate && !isEmptyObject(result)) {
				for (const key in setOnCreate) {
					const field = setOnCreate[key]

					if (
						typeof field === 'string'
						|| typeof field === 'number'
						|| field === null
					) {
						result[key] = field
					} else {
						result[key] = { connect: field }
					}
				}
			}
		}

		return isEmptyObject(result) ? undefined : result
	}

	private isNonbearing(fieldState: RealmChild): boolean {
		switch (fieldState.type) {
			case 'field':
				return fieldState.fieldMarker.isNonbearing
			case 'entityRealm':
			case 'entityRealmStub':
				return getEntityMarker(fieldState).parameters.isNonbearing
			case 'entityList':
				return fieldState.blueprint.marker.parameters.isNonbearing
			default:
				return assertNever(fieldState)
		}
	}

	private addToCreateDataInput(
		result: Input.CreateDataInput,
		parentState: EntityRealmState,
		fieldState: RealmChild,
		includeNull: boolean,
	): void {
		const fieldBackToParent = this.treeStore.getPathBackToParent(parentState)?.fieldBackToParent

		switch (fieldState.type) {
			case 'field': {
				const marker = fieldState.fieldMarker

				if (
					marker.placeholderName === TYPENAME_KEY_NAME
					|| (marker.placeholderName === PRIMARY_KEY_NAME && !(parentState.entity.id instanceof ClientGeneratedUuid))
				) {
					return
				}
				const accessor = fieldState.getAccessor()
				const value = accessor.value ?? accessor.defaultValue ?? null
				if (value !== null || includeNull) {
					result[marker.fieldName] = value
				}
				return
			}
			case 'entityRealmStub':
			case 'entityRealm': {
				const marker = this.getHasOneMarker(fieldState)
				const field = marker.parameters.field
				if (fieldBackToParent === field) {
					return
				}
				const input = this.getCreateOneRelationInput(this.resolveRealm(fieldState), marker)
				if (input === undefined) {
					return
				}
				const current = result[field]
				if (Array.isArray(input)) {
					result[field] = Array.isArray(current) ? [...current, ...input] : input
				} else {
					result[field] = this.mergeOneRelationInputs(parentState, field, current as Input.CreateOneRelationInput | undefined, input)
				}
				return
			}
			case 'entityList': {
				const marker = this.getHasManyMarker(fieldState)
				const field = marker.parameters.field
				if (fieldBackToParent === field) {
					return
				}
				const input = this.getCreateManyRelationInput(parentState, marker.placeholderName)
				if (input !== undefined) {
					const current = result[field]
					result[field] = Array.isArray(current) ? [...current, ...input] : input
				}
				return
			}
			default:
				return assertNever(fieldState)
		}
	}

	/**
	 * A has-one relation may be present several times with different filters, each occurrence having a placeholder of its
	 * own, but the API only accepts one operation per relation.
	 */
	private mergeOneRelationInputs<Input extends object>(
		parentState: EntityRealmState,
		field: FieldName,
		current: Input | undefined,
		input: Input,
	): Input {
		if (current === undefined || 'disconnect' in current || JSON.stringify(current) === JSON.stringify(input)) {
			return input
		}
		if ('disconnect' in input) {
			return current
		}
		throw new ConflictingChangesError(
			`Cannot persist two different changes of the has-one relation '${parentState.entity.entityName}.${field}'. `
				+ `It is present several times with different filters, and only one of these may be changed at a time.\n\n`
				+ `Entity located at: ${ErrorLocator.locateInternalState(parentState)}.`,
			parentState,
		)
	}

	/**
	 * A stub has no changes of its own but the entity may have been changed through another realm, which will not get
	 * its turn anymore: the relation is only processed once.
	 */
	private resolveRealm(state: EntityRealmState | EntityRealmStateStub): EntityRealmState | EntityRealmStateStub {
		if (state.type === 'entityRealm') {
			return state
		}
		for (const sibling of state.entity.realms.values()) {
			if (sibling.type === 'entityRealm' && (sibling.unpersistedChangesCount > 0 || !state.entity.id.existsOnServer)) {
				state.getAccessor() // Force init
				return state.entity.realms.get(state.realmKey) ?? state
			}
		}
		return state
	}

	/** The lists may differ if one of them was only initialized after the other one had been changed. */
	private getSiblingLists(parentState: EntityRealmState, placeholderName: PlaceholderName) {
		const children = new Map<EntityId, EntityRealmState | EntityRealmStateStub>()
		const plannedRemovals = new Map<EntityId, RemovalType>()

		for (const sibling of StateIterator.eachSiblingRealm(parentState, placeholderName)) {
			const list = sibling.children.get(placeholderName)
			if (list?.type !== 'entityList') {
				continue
			}
			for (const [id, child] of list.children) {
				if (!children.has(id)) {
					children.set(id, child)
				}
			}
			for (const [id, removalType] of list.plannedRemovals ?? []) {
				plannedRemovals.set(id, removalType)
			}
		}
		for (const id of plannedRemovals.keys()) {
			children.delete(id)
		}
		return { children: Array.from(children.values(), it => this.resolveRealm(it)), plannedRemovals }
	}

	private getCreateOneRelationInput(
		fieldState: EntityRealmState | EntityRealmStateStub,
		marker: HasOneRelationMarker,
	): Input.CreateOneRelationInput | Input.CreateManyRelationInput | undefined {
		const reducedBy = marker.parameters.reducedBy
		const runtimeId = fieldState.entity.id

		if (reducedBy === undefined) {
			if (this.shouldConnectInsteadOfCreate(fieldState)) {
				return { connect: { [PRIMARY_KEY_NAME]: runtimeId.value } }
			}

			const createData = this.getCreateDataInput(fieldState)
			if (createData === undefined) {
				return undefined
			}
			return { create: createData }
		}

		const alias = MutationAlias.encodeEntityId(runtimeId)
		if (this.shouldConnectInsteadOfCreate(fieldState)) {
			// TODO also potentially update
			return [{ connect: { [PRIMARY_KEY_NAME]: runtimeId.value }, alias }]
		}
		const createData = this.getCreateDataInput(fieldState)
		if (createData === undefined) {
			return undefined
		}
		return [{ create: createData, alias }]
	}

	private getCreateManyRelationInput(
		parentState: EntityRealmState,
		placeholderName: PlaceholderName,
	): Input.CreateManyRelationInput | undefined {
		const result: Input.CreateManyRelationInput = []
		for (const entityRealm of this.getSiblingLists(parentState, placeholderName).children) {
			const runtimeId = entityRealm.entity.id
			const alias = MutationAlias.encodeEntityId(runtimeId)
			if (this.shouldConnectInsteadOfCreate(entityRealm)) {
				result.push({
					alias,
					connect: { [PRIMARY_KEY_NAME]: runtimeId.value },
				})
			} else {
				const createData = this.getCreateDataInput(entityRealm)
				if (createData === undefined) {
					continue
				}
				result.push({
					alias,
					create: createData,
				})
			}
		}
		return result.length === 0 ? undefined : result
	}

	private shouldConnectInsteadOfCreate(currentState: EntityRealmState | EntityRealmStateStub): boolean {
		const runtimeId = currentState.entity.id
		const processedPlaceholders = this.processedPlaceholdersByEntity.get(currentState.entity)

		return runtimeId.existsOnServer || (runtimeId instanceof ClientGeneratedUuid && (processedPlaceholders?.has(PRIMARY_KEY_NAME) ?? false))
	}

	private getUpdateDataInput(currentState: EntityRealmState): Input.UpdateDataInput | undefined {
		let processedPlaceholders = this.processedPlaceholdersByEntity.get(currentState.entity)

		if (processedPlaceholders === undefined) {
			this.processedPlaceholdersByEntity.set(currentState.entity, processedPlaceholders = new Set())
		}

		const pathBack = this.treeStore.getPathBackToParent(currentState)
		const entityData = this.treeStore.persistedEntityData.get(currentState.entity.id.uniqueValue)

		const result: Input.UpdateDataInput = {}

		for (const siblingState of StateIterator.eachSiblingRealm(currentState)) {
			for (const [placeholderName, fieldState] of siblingState.children) {
				if (placeholderName === PRIMARY_KEY_NAME || placeholderName === TYPENAME_KEY_NAME) {
					continue
				}
				if (processedPlaceholders.has(placeholderName)) {
					continue
				}
				if (fieldState.type !== 'field') {
					const { field } = fieldState.type === 'entityList'
						? this.getHasManyMarker(fieldState).parameters
						: this.getHasOneMarker(fieldState).parameters
					if (pathBack?.fieldBackToParent === field) {
						continue // Not processed, another sub-tree may still get to this entity differently.
					}
				}
				processedPlaceholders.add(placeholderName)

				switch (fieldState.type) {
					case 'field': {
						const accessor = fieldState.getAccessor()
						const resolvedValue = accessor.value ?? accessor.defaultValue ?? null
						const isChanged = fieldState.persistedValue === undefined
							? fieldState.hasUnpersistedChanges // The server hasn't told us the persisted value.
							: fieldState.persistedValue !== resolvedValue
						if (isChanged) {
							result[placeholderName] = resolvedValue
						}
						break
					}
					case 'entityRealmStub':
					case 'entityRealm': {
						const marker = this.getHasOneMarker(fieldState)
						const realmState = this.resolveRealm(fieldState)
						const reducedBy = marker.parameters.reducedBy

						const persistedValue = entityData?.get?.(placeholderName)?.value
						if (reducedBy === undefined) {
							const relationData = this.getUpdateOneRelationInput(siblingState, realmState, persistedValue, placeholderName)
							if (relationData !== undefined) {
								result[marker.parameters.field] = this.mergeOneRelationInputs(
									siblingState,
									marker.parameters.field,
									result[marker.parameters.field] as Input.UpdateOneRelationInput | undefined,
									relationData,
								)
							}
						} else {
							const relationData = this.getUpdateManyRelationForReducedInput(
								siblingState,
								realmState,
								persistedValue,
								placeholderName,
								reducedBy,
							)
							if (relationData !== undefined) {
								const current = result[marker.parameters.field]
								if (Array.isArray(current)) {
									current.push(...relationData)
								} else {
									result[marker.parameters.field] = relationData
								}
							}
						}
						break
					}
					case 'entityList': {
						const marker = this.getHasManyMarker(fieldState)
						const persistedEntityIds = entityData?.get?.(placeholderName)?.value ?? new Set()

						if (!(persistedEntityIds instanceof Set)) {
							continue
						}
						const relationData = this.getUpdateManyRelationInput(siblingState, fieldState, persistedEntityIds)
						if (relationData !== undefined) {
							const current = result[marker.parameters.field]
							if (Array.isArray(current)) {
								current.push(...relationData)
							} else {
								result[marker.parameters.field] = relationData
							}
						}
						break
					}
					default:
						return assertNever(fieldState)
				}
			}
		}

		return isEmptyObject(result) ? undefined : result
	}

	private getHasOneMarker(state: EntityRealmState | EntityRealmStateStub): HasOneRelationMarker {
		const marker = getEntityMarker(state)
		if (!(marker instanceof HasOneRelationMarker)) {
			throw new BindingError()
		}
		return marker
	}

	private getHasManyMarker(state: EntityListState): HasManyRelationMarker {
		const marker = state.blueprint.marker
		if (!(marker instanceof HasManyRelationMarker)) {
			throw new BindingError()
		}
		return marker
	}

	private getUpdateOneRelationInput(
		currentState: EntityRealmState,
		fieldState: EntityRealmState | EntityRealmStateStub,
		persistedValue: EntityFieldPersistedValue | undefined,
		placeholderName: PlaceholderName,
	): Input.UpdateOneRelationInput | undefined {
		const runtimeId = fieldState.entity.id
		if (persistedValue instanceof ServerId) {
			if (persistedValue.value === runtimeId.value) {
				// The persisted and currently referenced ids match, and so this is an update.
				if (fieldState.type === 'entityRealmStub') {
					return undefined // …unless we're dealing with a stub. There cannot be any updates there.
				}
				const input = this.getUpdateDataInput(fieldState)
				if (input === undefined) {
					return undefined
				}
				return {
					update: input,
				}
			}

			// There was a referenced entity but currently, there is a different one. Let's investigate:

			const plannedDeletion = currentState.plannedHasOneDeletions?.get(placeholderName)
			if (plannedDeletion !== undefined) {
				const key = `${persistedValue.entityName}#${persistedValue.value}`
				if (this.processedDeletes.has(key)) {
					return undefined
				}
				this.processedDeletes.add(key)

				// It's planned for deletion.
				// TODO also potentially do something about the current entity
				return {
					delete: true,
				}
			}
			if (runtimeId.existsOnServer) {
				// This isn't the persisted entity but it does exist on the server. Thus this is a connect.
				// TODO also potentially update
				return {
					connect: { [PRIMARY_KEY_NAME]: runtimeId.value },
				}
			}
			// The currently present entity doesn't exist on the server. Try if creating yields anything…
			const createInput = this.getCreateDataInput(fieldState)
			if (createInput !== undefined) {
				return {
					create: createInput,
				}
			} else {
				// …but if it doesn't, we just disconnect.
				return {
					disconnect: true,
				}
			}
		} else if (runtimeId.existsOnServer) {
			// There isn't a linked entity on the server but we're seeing one that exists there.
			// Thus this is a connect.
			// TODO also potentially update
			return {
				connect: { [PRIMARY_KEY_NAME]: runtimeId.value },
			}
		} else {
			const input = this.getCreateDataInput(fieldState)
			if (input === undefined) {
				return undefined
			}
			return {
				create: input,
			}
		}
	}

	private getUpdateManyRelationForReducedInput(
		currentState: EntityRealmState,
		fieldState: EntityRealmState | EntityRealmStateStub,
		persistedValue: EntityFieldPersistedValue | undefined,
		placeholderName: PlaceholderName,
		reducedBy: UniqueWhere,
	): Input.UpdateManyRelationInput | undefined {
		const runtimeId = fieldState.entity.id
		const alias = MutationAlias.encodeEntityId(runtimeId)

		if (persistedValue instanceof ServerId) {
			if (persistedValue.value === runtimeId.value) {
				if (fieldState.type === 'entityRealmStub') {
					return undefined
				}
				const updateData = this.getUpdateDataInput(fieldState)
				if (updateData === undefined) {
					return undefined
				}
				return [{
					alias,
					update: {
						by: reducedBy,
						data: updateData,
					},
				}]
			}
			const plannedDeletion = currentState.plannedHasOneDeletions?.get(placeholderName)
			if (plannedDeletion !== undefined) {
				const key = `${persistedValue.entityName}#${persistedValue.value}`
				if (this.processedDeletes.has(key)) {
					return undefined
				}
				this.processedDeletes.add(key)
				return [{
					alias,
					delete: reducedBy,
				}]
			}
			if (runtimeId.existsOnServer) {
				// TODO will re-using the alias like this work?
				// TODO also potentially update
				return [
					{
						alias,
						disconnect: reducedBy,
					},
					{
						alias,
						connect: { [PRIMARY_KEY_NAME]: runtimeId.value },
					},
				]
			}
			const createInput = this.getCreateDataInput(fieldState)

			if (createInput === undefined) {
				return [{
					alias,
					disconnect: reducedBy,
				}]
			}
			return [{
				alias,
				create: createInput,
			}]
		} else if (runtimeId.existsOnServer) {
			return [{
				alias,
				connect: { [PRIMARY_KEY_NAME]: runtimeId.value },
			}]
		} else {
			const createInput = this.getCreateDataInput(fieldState)
			if (createInput === undefined) {
				return undefined
			}
			return [{
				alias,
				create: createInput,
			}]
		}
	}

	private getUpdateManyRelationInput(
		parentState: EntityRealmState,
		fieldState: EntityListState,
		persistedEntityIds: Set<EntityId>,
	): Input.UpdateManyRelationInput | undefined {
		const input: Input.UpdateManyRelationInput = []
		const { children, plannedRemovals } = this.getSiblingLists(parentState, fieldState.blueprint.marker.placeholderName)
		for (const childState of children) {
			const runtimeId = childState.entity.id
			const alias = MutationAlias.encodeEntityId(runtimeId)

			if (runtimeId.existsOnServer) {
				if (persistedEntityIds.has(runtimeId.value)) {
					if (childState.type !== 'entityRealmStub') {
						const dataInput = this.getUpdateDataInput(childState)

						if (dataInput !== undefined) {
							input.push({
								alias,
								update: {
									by: { [PRIMARY_KEY_NAME]: runtimeId.value },
									data: dataInput,
								},
							})
						}
					}
				} else {
					input.push({
						alias,
						connect: { [PRIMARY_KEY_NAME]: runtimeId.value },
					})
				}
			} else {
				const dataInput = this.getCreateDataInput(childState)
				if (dataInput !== undefined) {
					input.push({
						alias,
						create: dataInput,
					})
				}
			}
		}
		for (const [removedId, removalType] of plannedRemovals) {
			const alias = MutationAlias.encodeEntityId(new ServerId(removedId, fieldState.entityName))
			if (removalType === 'delete') {
				const key = `${fieldState.entityName}#${removedId}`
				if (this.processedDeletes.has(key)) {
					continue
				}
				this.processedDeletes.add(key)

				input.push({
					alias,
					delete: { [PRIMARY_KEY_NAME]: removedId },
				})
			} else if (removalType === 'disconnect') {
				// TODO also potentially update

				input.push({
					alias,
					disconnect: { [PRIMARY_KEY_NAME]: removedId },
				})
			} else {
				assertNever(removalType)
			}
		}

		return input.length === 0 ? undefined : input
	}

	private createAlias(): string {
		return `op_${this.aliasCounter++}`
	}
}
