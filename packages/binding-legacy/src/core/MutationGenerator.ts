import { ContentMutation, ContentQueryBuilder, Input } from '@contember/client'
import { ClientGeneratedUuid, ReceivedEntityData, ServerId } from '@contember/binding-common'
import { BindingError } from '@contember/binding-common'
import { PRIMARY_KEY_NAME, TYPENAME_KEY_NAME } from '@contember/binding-common'
import { EntityFieldMarkers, EntityFieldMarkersContainer, FieldMarker, HasManyRelationMarker, HasOneRelationMarker } from '@contember/binding-common'
import type { EntityId, EntityName, FieldName, PlaceholderName, RuntimeId, UniqueWhere } from '@contember/binding-common'
import { isEmptyObject } from '../utils/index.js'
import { assertNever } from '@contember/binding-common'
import { QueryGenerator } from './QueryGenerator.js'
import { DroppedRelationReporter } from './DroppedRelationReporter.js'
import { MutationAlias } from './requestAliases/index.js'
import {
	EntityListState,
	EntityRealmState,
	EntityRealmStateStub,
	EntityState,
	FieldState,
	getEntityMarker,
	StateIterator,
	StateNode,
} from './state/index.js'
import type { TreeStore } from './TreeStore.js'
import { EntityFieldPersistedData, EntityFieldPersistedValue } from '../accessorTree/index.js'

type ProcessedPlaceholdersByEntity = Map<EntityState, Map<PlaceholderName, StateNode | EntityRealmStateStub>>

export type SubMutationOperation =
	& { alias: string }
	& (
		| (
			& {
				subTreePlaceholder: PlaceholderName
				subTreeType: 'list' | 'single'
			}
			& (
				| { type: 'delete'; id: EntityId }
				| { type: 'update'; markers: EntityFieldMarkers; id: EntityId }
				| { type: 'create'; markers: EntityFieldMarkers; id: EntityId }
			)
		)
		// An update of a row that is not the root of any sub-tree.
		| { subTreeType: 'none'; type: 'update'; markers: EntityFieldMarkers; id: EntityId; realm: EntityRealmState }
	)

export type PersistMutationResult = {
	mutations: Record<string, ContentMutation<ReceivedEntityData>>
	operations: SubMutationOperation[]
	/** Rows whose data were also needed from places that nobody has asked for yet. Those places are still stubs. */
	entitiesWithStubs: readonly EntityState[]
}

// TODO enforce correct expected mutations in dev mode.
export class MutationGenerator {
	private aliasCounter = 1
	private processedPlaceholdersByEntity: ProcessedPlaceholdersByEntity = new Map()
	/** Lists left out because their row has been reached through one of their items. */
	private readonly listsBackToParent = new Set<EntityListState>()
	private processedDeletes = new Set<string>()
	private rootDeletes = new Set<string>()

	/** Rows that are only reached on the way back to their parent, e.g. the other cards of `card.column.cards`. */
	private separateRows: { realm: EntityRealmState; unsentList?: EntityListState }[] = []
	private isUpdatingSeparateRows = false

	/** Everything in the generated create inputs that is more than a default value. */
	private createdChangesCount = 0

	private readonly droppedRelationReporter: DroppedRelationReporter

	private constructor(
		private readonly treeStore: TreeStore,
		private readonly qb: ContentQueryBuilder,
	) {
		this.droppedRelationReporter = new DroppedRelationReporter(
			treeStore,
			entity => (this.processedPlaceholdersByEntity.get(entity)?.size ?? 0) > 0,
			(entityName, id) => this.processedDeletes.has(`${entityName}#${id}`),
		)
	}

	/** Leaves the tree as it was. Otherwise the next mutation could be different, e.g. when the server refuses this one. */
	public static getPersistMutation(treeStore: TreeStore, qb: ContentQueryBuilder): PersistMutationResult {
		const { result, entities } = treeStore.initializeTemporarily(() => new MutationGenerator(treeStore, qb).getPersistMutation())
		return { ...result, entitiesWithStubs: entities }
	}

	private getPersistMutation(): Omit<PersistMutationResult, 'entitiesWithStubs'> {
		const mutations: Record<string, ContentMutation<any>> = {}
		const operations: SubMutationOperation[] = []

		for (const [treeRootId, rootStates] of this.treeStore.subTreeStatesByRoot.entries()) {
			for (const [placeholderName, subTreeState] of Array.from(rootStates.entries()).reverse()) {
				if (subTreeState.unpersistedChangesCount <= 0) {
					continue
				}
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
		}

		this.updateSeparateRows(mutations, operations)
		// Has to come last: a change inside a separate row would otherwise be reported even though it is sent.
		this.droppedRelationReporter.report()

		return { mutations, operations }
	}

	/**
	 * Everything else has been generated by now and it runs first. Each row is updated by its id,
	 * as the path that has led to it might not exist anymore, e.g. when the starting row moves to another parent.
	 */
	private updateSeparateRows(mutations: Record<string, ContentMutation<any>>, operations: SubMutationOperation[]) {
		this.isUpdatingSeparateRows = true
		for (const key of this.rootDeletes) {
			this.processedDeletes.add(key)
		}
		// Processing a row may add more of them.
		for (const { realm, unsentList } of this.separateRows) {
			if (realm.entity.isScheduledForDeletion) {
				continue
			}
			if (unsentList !== undefined) {
				this.processedPlaceholdersByEntity.get(realm.entity)?.delete(unsentList.blueprint.marker.placeholderName)
				this.droppedRelationReporter.removeUnsentBackReference(unsentList)
			}
			// The input covers every place that shows the row, and so the response has to as well.
			let markers = getEntityMarker(realm).fields.markers
			for (const sibling of StateIterator.eachSiblingRealm(realm)) {
				markers = this.mergeSelections(markers, getEntityMarker(sibling).fields.markers)
			}
			const mutation = this.createUpdateMutation(realm, markers)
			if (mutation === undefined) {
				continue
			}
			const alias = this.createAlias()
			mutations[alias] = mutation
			operations.push({ alias, subTreeType: 'none', type: 'update', markers, id: realm.entity.id.value, realm })
		}
	}

	private addSeparateRow(row: EntityRealmState | EntityRealmStateStub) {
		if (row.type !== 'entityRealm' || !row.entity.id.existsOnServer) {
			return
		}
		// Only a shortcut: the count includes nested rows, even those that are shared with other rows and sent from there.
		if (Array.from(row.entity.realms.values()).some(it => it.type === 'entityRealm' && it.unpersistedChangesCount !== 0)) {
			this.separateRows.push({ realm: row })
		}
	}

	/** The row is now reached directly, so the list can be sent, but only once all the other changes of its items are known. */
	private addUnsentList(row: EntityRealmState, list: StateNode | EntityRealmStateStub) {
		if (list.type === 'entityList' && this.listsBackToParent.delete(list)) {
			this.separateRows.push({ realm: row, unsentList: list })
		}
	}

	/** A row that the binding has prepared by itself. Its default values are no reason to create it under a separate row. */
	private getPreparedDataInput(prepared: EntityRealmState | EntityRealmStateStub): Input.CreateDataInput | undefined {
		const isConnected = this.isShownElsewhere(prepared)
		const previousCount = this.createdChangesCount
		const input = this.getCreateDataInput(prepared)
		return this.isUpdatingSeparateRows && !isConnected && this.createdChangesCount === previousCount ? undefined : input
	}

	/** A row that somebody has connected keeps its original place. One that the binding has prepared only has places that lead back to it. */
	private isShownElsewhere(row: EntityRealmState | EntityRealmStateStub): boolean {
		return Array.from(row.entity.realms.values()).some(it => {
			const { parent } = it.blueprint
			const parentRealm = parent?.type === 'entityList' ? parent.blueprint.parent : parent
			return it.realmKey !== row.realmKey && (parentRealm === undefined || this.treeStore.getPathBackToParent(parentRealm)?.parent.entity !== row.entity)
		})
	}

	/** Unlike MarkerMerger, this only merges what gets selected: the places may be unrelated, e.g. with different default values. */
	private mergeSelections(original: EntityFieldMarkers, fresh: EntityFieldMarkers): EntityFieldMarkers {
		const result = new Map(original)
		for (const [placeholderName, marker] of fresh) {
			const present = result.get(placeholderName)
			result.set(placeholderName, present === undefined || present === marker ? marker : this.mergeSelection(present, marker))
		}
		return result
	}

	private mergeSelection(
		original: FieldMarker | HasOneRelationMarker | HasManyRelationMarker,
		fresh: FieldMarker | HasOneRelationMarker | HasManyRelationMarker,
	): FieldMarker | HasOneRelationMarker | HasManyRelationMarker {
		const meta = Array.from(new Set([...original.parameters.meta, ...fresh.parameters.meta]))
		if (original instanceof FieldMarker || fresh instanceof FieldMarker) {
			return original instanceof FieldMarker ? new FieldMarker({ ...original.parameters, meta }) : original
		}
		const fields = new EntityFieldMarkersContainer(
			original.fields.hasAtLeastOneBearingField,
			this.mergeSelections(original.fields.markers, fresh.fields.markers),
			original.fields.placeholders,
		)
		return original instanceof HasOneRelationMarker
			? new HasOneRelationMarker({ ...original.parameters, meta }, fields, original.environment)
			: new HasManyRelationMarker({ ...original.parameters, meta }, fields, original.environment)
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
			this.rootDeletes.add(`${realmState.entity.entityName}#${entityId}`)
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
			this.processedPlaceholdersByEntity.set(currentState.entity, processedPlaceholders = new Map())
		}

		if (currentState.type === 'entityRealmStub') {
			// TODO If there's a forceCreate, this is wrong.
			return undefined
		}

		const result: Input.CreateDataInput = {}
		for (const siblingState of StateIterator.eachSiblingRealm(currentState)) {
			const pathBack = this.treeStore.getPathBackToParent(siblingState)

			const nonbearingFields: Array<
				| { type: 'field'; marker: FieldMarker; fieldState: FieldState }
				| { type: 'hasOne'; marker: HasOneRelationMarker; fieldState: EntityRealmState | EntityRealmStateStub }
				| { type: 'hasMany'; marker: HasManyRelationMarker; fieldState: EntityListState }
			> = []

			for (const [placeholderName, fieldState] of siblingState.children) {
				const handledState = processedPlaceholders.get(placeholderName)
				if (handledState !== undefined) {
					this.droppedRelationReporter.addSkipped(handledState, fieldState)
					continue
				}
				processedPlaceholders.set(placeholderName, fieldState)

				switch (fieldState.type) {
					case 'field': {
						const marker = fieldState.fieldMarker
						const placeholderName = marker.placeholderName

						if (
							placeholderName === TYPENAME_KEY_NAME
							|| (placeholderName === PRIMARY_KEY_NAME && !(siblingState.entity.id instanceof ClientGeneratedUuid))
						) {
							continue
						}
						if (marker.isNonbearing) {
							nonbearingFields.push({
								type: 'field',
								marker,
								fieldState,
							})
							continue
						}
						const accessor = fieldState.getAccessor()
						const value = accessor.value ?? accessor.defaultValue ?? null
						if (value !== undefined && value !== null) {
							result[marker.fieldName] = value
							this.countCreatedField(fieldState)
						}
						break
					}
					case 'entityRealmStub':
					case 'entityRealm': {
						const marker = getEntityMarker(fieldState)
						if (!(marker instanceof HasOneRelationMarker)) {
							throw new BindingError()
						}
						if (pathBack?.fieldBackToParent === marker.parameters.field) {
							this.droppedRelationReporter.addUnsentBackReference(currentState, fieldState)
							continue
						}
						if (marker.parameters.isNonbearing) {
							nonbearingFields.push({
								type: 'hasOne',
								marker,
								fieldState,
							})
							continue
						}
						const input = this.getCreateOneRelationInput(fieldState, marker)
						if (input !== undefined) {
							const current = result[marker.parameters.field]
							if (Array.isArray(input) && Array.isArray(current)) {
								current.push(...input)
							} else {
								result[marker.parameters.field] = input
							}
						}
						break
					}
					case 'entityList': {
						const marker = fieldState.blueprint.marker
						if (!(marker instanceof HasManyRelationMarker)) {
							throw new BindingError()
						}
						if (pathBack?.fieldBackToParent === marker.parameters.field) {
							this.droppedRelationReporter.addUnsentBackReference(currentState, fieldState)
							continue
						}
						if (marker.parameters.isNonbearing) {
							nonbearingFields.push({
								type: 'hasMany',
								marker,
								fieldState,
							})
							continue
						}
						const input = this.getCreateManyRelationInput(fieldState)
						if (input !== undefined) {
							const current = result[marker.parameters.field]
							if (Array.isArray(current)) {
								current.push(...input)
							} else {
								result[marker.parameters.field] = input
							}
						}
						break
					}
					default: {
						return assertNever(fieldState)
					}
				}
			}

			if ((!isEmptyObject(result)) || !getEntityMarker(siblingState).fields.hasAtLeastOneBearingField) {
				for (const field of nonbearingFields) {
					switch (field.type) {
						case 'field': {
							const accessor = field.fieldState.getAccessor()
							const value = accessor.value ?? accessor.defaultValue ?? null
							if (value !== undefined) {
								result[field.marker.fieldName] = value
								this.countCreatedField(field.fieldState)
							}
							break
						}
						case 'hasOne': {
							const input = this.getCreateOneRelationInput(
								field.fieldState,
								field.marker,
							)
							if (input !== undefined) {
								const current = result[field.marker.parameters.field]
								if (Array.isArray(input) && Array.isArray(current)) {
									current.push(...input)
								} else {
									result[field.marker.parameters.field] = input
								}
							}
							break
						}
						case 'hasMany': {
							const input = this.getCreateManyRelationInput(
								field.fieldState,
							)
							if (input !== undefined) {
								const current = result[field.marker.parameters.field]
								if (Array.isArray(current)) {
									current.push(...input)
								} else {
									result[field.marker.parameters.field] = input
								}
							}
							break
						}
						default:
							assertNever(field)
					}
				}
			}

			const setOnCreate = getEntityMarker(siblingState).parameters.setOnCreate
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

	private countCreatedField(field: FieldState) {
		if (field.hasUnpersistedChanges && field.placeholderName !== PRIMARY_KEY_NAME) {
			this.createdChangesCount++
		}
	}

	private getCreateOneRelationInput(
		fieldState: EntityRealmState | EntityRealmStateStub,
		marker: HasOneRelationMarker,
	): Input.CreateOneRelationInput | Input.CreateManyRelationInput | undefined {
		const reducedBy = marker.parameters.reducedBy
		const runtimeId = fieldState.entity.id

		if (reducedBy === undefined) {
			if (this.shouldConnectInsteadOfCreate(fieldState)) {
				this.createdChangesCount++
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
			this.createdChangesCount++
			// TODO also potentially update
			return [{ connect: { [PRIMARY_KEY_NAME]: runtimeId.value }, alias }]
		}
		const createData = this.getCreateDataInput(fieldState)
		if (createData === undefined) {
			return undefined
		}
		return [{ create: createData, alias }]
	}

	private getCreateManyRelationInput(fieldState: EntityListState): Input.CreateManyRelationInput | undefined {
		const result: Input.CreateManyRelationInput = []
		for (const entityRealm of fieldState.children.values()) {
			const runtimeId = entityRealm.entity.id
			const alias = MutationAlias.encodeEntityId(runtimeId)
			if (this.shouldConnectInsteadOfCreate(entityRealm)) {
				this.createdChangesCount++
				result.push({
					alias,
					connect: { [PRIMARY_KEY_NAME]: runtimeId.value },
				})
			} else {
				const createData = this.getCreateDataInput(entityRealm)
				if (createData === undefined) {
					continue
				}
				if (fieldState.blueprint.marker.parameters.initialEntityCount === 0) {
					this.createdChangesCount++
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
			this.processedPlaceholdersByEntity.set(currentState.entity, processedPlaceholders = new Map())
		}

		const pathBack = this.treeStore.getPathBackToParent(currentState)
		const entityData = this.treeStore.persistedEntityData.get(currentState.entity.id.uniqueValue)

		const result: Input.UpdateDataInput = {}

		for (const siblingState of StateIterator.eachSiblingRealm(currentState)) {
			for (const [placeholderName, fieldState] of siblingState.children) {
				if (placeholderName === PRIMARY_KEY_NAME || placeholderName === TYPENAME_KEY_NAME) {
					continue
				}
				const handledState = processedPlaceholders.get(placeholderName)
				if (handledState !== undefined) {
					this.droppedRelationReporter.addSkipped(handledState, fieldState)
					if (
						fieldState.type === 'entityList' && fieldState.blueprint.marker instanceof HasManyRelationMarker
						&& fieldState.blueprint.marker.parameters.field !== pathBack?.fieldBackToParent
					) {
						this.addUnsentList(currentState, handledState)
					}
					continue
				}
				if (this.isUpdatingSeparateRows && fieldState.type === 'field' && !fieldState.hasUnpersistedChanges) {
					// At most a default value, which is no reason to write to a row that the page has not started from.
					continue
				}
				processedPlaceholders.set(placeholderName, fieldState)

				switch (fieldState.type) {
					case 'field': {
						if (fieldState.persistedValue !== undefined) {
							const accessor = fieldState.getAccessor()
							const resolvedValue = accessor.value ?? accessor.defaultValue ?? null
							if (fieldState.persistedValue !== resolvedValue) {
								result[placeholderName] = resolvedValue
							}
						}
						break
					}
					case 'entityRealmStub':
					case 'entityRealm': {
						const marker = getEntityMarker(fieldState)
						if (!(marker instanceof HasOneRelationMarker)) {
							throw new BindingError()
						}
						const reducedBy = marker.parameters.reducedBy
						const persistedValue = entityData?.get?.(placeholderName)?.value

						if (pathBack?.fieldBackToParent === marker.parameters.field) {
							this.droppedRelationReporter.addUnsentBackReference(currentState, fieldState)
							if (reducedBy !== undefined && persistedValue instanceof ServerId && persistedValue.value === fieldState.entity.id.value) {
								this.addSeparateRow(fieldState)
							}
							continue
						}
						if (this.isUpdatingSeparateRows && !this.canUpdateHasOne(currentState, fieldState, marker.parameters.field, persistedValue)) {
							continue
						}
						if (reducedBy === undefined) {
							const relationData = this.getUpdateOneRelationInput(currentState, fieldState, persistedValue, placeholderName)
							if (relationData !== undefined) {
								result[marker.parameters.field] = relationData
							}
						} else {
							const relationData = this.getUpdateManyRelationForReducedInput(currentState, fieldState, persistedValue, placeholderName, reducedBy)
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
						const marker = fieldState.blueprint.marker
						if (!(marker instanceof HasManyRelationMarker)) {
							throw new BindingError()
						}
						const persistedEntityIds = entityData?.get?.(placeholderName)?.value ?? new Set()

						if (!(persistedEntityIds instanceof Set)) {
							continue
						}
						if (pathBack?.fieldBackToParent === marker.parameters.field) {
							this.listsBackToParent.add(fieldState)
							this.droppedRelationReporter.addUnsentBackReference(currentState, fieldState)
							for (const row of fieldState.children.values()) {
								if (row.entity !== pathBack.parent.entity && persistedEntityIds.has(row.entity.id.value)) {
									this.addSeparateRow(row)
								}
							}
							continue
						}
						const relationData = this.getUpdateManyRelationInput(fieldState, persistedEntityIds)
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

	private canUpdateHasOne(
		parent: EntityRealmState,
		child: EntityRealmState | EntityRealmStateStub,
		field: FieldName,
		persistedValue: EntityFieldPersistedValue | undefined,
	): boolean {
		if (!child.entity.id.existsOnServer && this.processedPlaceholdersByEntity.has(child.entity)) {
			// Already created elsewhere under an id that is not known yet. Going on would just disconnect the persisted one.
			return false
		}
		if (!(persistedValue instanceof ServerId) || !this.isMoved(parent.entity, field, persistedValue)) {
			return true
		}
		if (persistedValue.value === child.entity.id.value) {
			this.addSeparateRow(child)
			return false
		}
		return child.entity.id.existsOnServer
	}

	private isMovedInList(list: EntityListState, id: RuntimeId): boolean {
		const { parent, marker } = list.blueprint
		return parent !== undefined && marker instanceof HasManyRelationMarker && this.isMoved(parent.entity, marker.parameters.field, id)
	}

	/** Is there any place in the tree that takes the child away from the parent? A many-has-many relation is never exclusive. */
	private isMoved(parent: EntityState, field: FieldName, childId: RuntimeId): boolean {
		const { type, ownedBy, inversedBy } = this.treeStore.schema.getEntityRelation(parent.entityName, field)
		const fieldBack = ownedBy ?? inversedBy
		if (type === 'ManyHasMany' || !fieldBack) {
			return false
		}
		if (type !== 'OneHasMany' && this.isHeldByAnother(parent, field, childId)) {
			return true
		}
		const child = this.treeStore.entityStore.get(childId.uniqueValue)
		if (child === undefined) {
			return false
		}
		if (type !== 'ManyHasOne' && this.isHeldByAnother(child, fieldBack, parent.id)) {
			return true
		}
		return Array.from(child.realms.values()).some(realm =>
			realm.type === 'entityRealm' && Array.from(realm.children.values()).some(it => {
				if (it.type === 'entityList') {
					const { marker } = it.blueprint
					return marker instanceof HasManyRelationMarker && marker.parameters.field === fieldBack && it.plannedRemovals?.has(parent.id.value)
				}
				return it.type !== 'field' && it.blueprint.type === 'hasOne' && it.blueprint.marker.parameters.field === fieldBack && it.entity !== parent
			})
		)
	}

	private isHeldByAnother(entity: EntityState, field: FieldName, holderId: RuntimeId): boolean {
		return Array.from(entity.realms.values()).some(realm => {
			const pathBack = this.treeStore.getPathBackToParent(realm)
			return pathBack?.fieldBackToParent === field && pathBack.parent.entity.id.uniqueValue !== holderId.uniqueValue
		})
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
			const createInput = this.getPreparedDataInput(fieldState)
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
			const input = this.getPreparedDataInput(fieldState)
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
			const createInput = this.getPreparedDataInput(fieldState)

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
			const createInput = this.getPreparedDataInput(fieldState)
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
		fieldState: EntityListState,
		persistedEntityIds: Set<EntityId>,
	): Input.UpdateManyRelationInput | undefined {
		const input: Input.UpdateManyRelationInput = []
		const isPrepared = persistedEntityIds.size === 0 && fieldState.blueprint.marker.parameters.initialEntityCount > 0
		for (const childState of fieldState.children.values()) {
			const runtimeId = childState.entity.id
			const alias = MutationAlias.encodeEntityId(runtimeId)

			if (runtimeId.existsOnServer) {
				if (persistedEntityIds.has(runtimeId.value)) {
					if (this.isUpdatingSeparateRows && this.isMovedInList(fieldState, runtimeId)) {
						this.addSeparateRow(childState)
					} else if (childState.type !== 'entityRealmStub') {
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
				const dataInput = isPrepared ? this.getPreparedDataInput(childState) : this.getCreateDataInput(childState)
				if (dataInput !== undefined) {
					input.push({
						alias,
						create: dataInput,
					})
				}
			}
		}
		if (fieldState.plannedRemovals) {
			for (const [removedId, removalType] of fieldState.plannedRemovals) {
				const removedServerId = new ServerId(removedId, fieldState.entityName)
				const alias = MutationAlias.encodeEntityId(removedServerId)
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
					if (this.isUpdatingSeparateRows && this.isMovedInList(fieldState, removedServerId)) {
						continue
					}
					// TODO also potentially update

					input.push({
						alias,
						disconnect: { [PRIMARY_KEY_NAME]: removedId },
					})
				} else {
					assertNever(removalType)
				}
			}
		}

		return input.length === 0 ? undefined : input
	}

	private createAlias(): string {
		return `op_${this.aliasCounter++}`
	}
}
