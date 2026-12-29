import { NormalizedPersistedData, PersistedEntityDataStore, SubTreeDataStore } from '../accessorTree/index.js'
import type {
	Alias,
	EntityId,
	EntityName,
	EntityRealmKey,
	Environment,
	FieldName,
	PlaceholderName,
	ReceivedDataTree,
	Schema,
	SugaredQualifiedEntityList,
	SugaredQualifiedSingleEntity,
	SugaredUnconstrainedQualifiedEntityList,
	SugaredUnconstrainedQualifiedSingleEntity,
	TreeRootId,
	UniqueEntityId,
} from '@contember/binding-common'
import { BindingError, MarkerComparator, MarkerTreeRoot, PlaceholderGenerator, QueryLanguage } from '@contember/binding-common'
import { assertNever } from '@contember/binding-common'
import { RequestResponseNormalizer } from './RequestResponseNormalizer.js'
import type { EntityListState, EntityRealmState, EntityRealmStateStub, EntityState, RootStateNode } from './state/index.js'
import { SubMutationOperation } from './MutationGenerator.js'

interface TemporaryInitializations {
	entities: EntityState[]
	undo: (() => void)[]
}

const emptyEntityIdSet: ReadonlySet<EntityId> = new Set()

export class TreeStore {
	public readonly entityStore: Map<UniqueEntityId, EntityState> = new Map()
	public readonly entityRealmStore: Map<EntityRealmKey, EntityRealmState | EntityRealmStateStub> = new Map()

	// This is tricky. We allow placeholder name duplicates, only the (TreeRootId, PlaceholderName) tuple is unique.
	// This is useful when the tree is extended to contain a sub-tree with the same placeholder.
	public readonly markerTrees: Map<TreeRootId | undefined, MarkerTreeRoot> = new Map()
	public readonly subTreeStatesByRoot: Map<TreeRootId | undefined, Map<PlaceholderName, RootStateNode>> = new Map()

	public readonly persistedData: NormalizedPersistedData = new NormalizedPersistedData(new Map(), new Map())

	/** Set while whatever gets initialized is only temporary. */
	private temporaryInitializations: TemporaryInitializations | undefined = undefined

	public constructor(
		private readonly _schema: Schema,
	) {}

	public get isInitializingTemporarily(): boolean {
		return this.temporaryInitializations !== undefined
	}

	/**
	 * Lets the callback initialize the parts of the tree that nobody has asked for yet, and then puts the stubs back.
	 * Also returns the entities whose stubs have been initialized, in that order. Some may repeat, as they can get further stubs meanwhile.
	 */
	public initializeTemporarily<Result>(callback: () => Result): { result: Result; entities: readonly EntityState[] } {
		if (this.temporaryInitializations !== undefined) {
			throw new BindingError('Temporary initializations cannot be nested.')
		}
		const initializations: TemporaryInitializations = { entities: [], undo: [] }
		this.temporaryInitializations = initializations
		try {
			return { result: callback(), entities: initializations.entities }
		} finally {
			this.temporaryInitializations = undefined
			for (const step of initializations.undo.reverse()) {
				step()
			}
		}
	}

	public registerEntity(entity: EntityState): void {
		const key = entity.id.uniqueValue
		this.entityStore.set(key, entity)
		this.temporaryInitializations?.undo.push(() => this.entityStore.delete(key))
	}

	public registerRealm(realm: EntityRealmState | EntityRealmStateStub): void {
		const { realmKey, entity } = realm
		const replaced = this.entityRealmStore.get(realmKey)
		this.placeRealm(realm)

		if (this.temporaryInitializations === undefined) {
			return
		}
		if (replaced?.type === 'entityRealmStub') {
			this.temporaryInitializations.entities.push(entity)
			this.temporaryInitializations.undo.push(() => this.placeRealm(replaced))
		} else {
			// The parent has been initialized temporarily too, so there is no need to remove the realm from it.
			this.temporaryInitializations.undo.push(() => {
				this.entityRealmStore.delete(realmKey)
				entity.realms.delete(realmKey)
			})
		}
	}

	private placeRealm(realm: EntityRealmState | EntityRealmStateStub): void {
		const { realmKey, blueprint, entity } = realm

		this.entityRealmStore.set(realmKey, realm)

		if (blueprint.type === 'listEntity') {
			blueprint.parent.children.set(entity.id.value, realm)
		} else if (blueprint.type === 'hasOne') {
			blueprint.parent.children.set(blueprint.marker.placeholderName, realm)
		}
		entity.realms.set(realmKey, realm)
	}

	public mergeInQueryResponse(response: ReceivedDataTree, markerTree: MarkerTreeRoot): void {
		RequestResponseNormalizer.mergeInQueryResponse(this.persistedData, response, markerTree)
	}

	public mergeInMutationResponse(response: ReceivedDataTree, operations: SubMutationOperation[]): void {
		RequestResponseNormalizer.mergeInMutationResponse(this.persistedData, response, operations)
	}

	public get persistedEntityData(): PersistedEntityDataStore {
		return this.persistedData.persistedEntityDataStore
	}

	public get subTreePersistedData(): SubTreeDataStore {
		return this.persistedData.subTreeDataStore
	}

	public get schema(): Schema {
		return this._schema
	}

	public getPathBackToParent(entityRealm: EntityRealmState | EntityRealmStateStub):
		| {
			fieldBackToParent: FieldName
			parent: EntityRealmState
		}
		| undefined
	{
		const blueprint = entityRealm.blueprint
		if (blueprint.parent === undefined) {
			return undefined
		}
		let parentEntityName: EntityName
		let relationFromParent: FieldName
		let parent: EntityRealmState

		if (blueprint.type === 'hasOne') {
			parentEntityName = blueprint.parent.entity.entityName
			relationFromParent = blueprint.marker.parameters.field
			parent = blueprint.parent
		} else if (blueprint.type === 'listEntity') {
			const grandparentBlueprint = blueprint.parent.blueprint

			if (grandparentBlueprint.parent === undefined) {
				return undefined
			}
			parentEntityName = grandparentBlueprint.parent.entity.entityName
			relationFromParent = grandparentBlueprint.marker.parameters.field
			parent = grandparentBlueprint.parent
		} else {
			return assertNever(blueprint)
		}

		const relationSchema = this.schema.getEntityRelation(parentEntityName, relationFromParent)
		const fieldBack = (relationSchema.ownedBy || relationSchema.inversedBy) ?? null

		// console.log(parentEntityName, relationFromParent, entityRealm.entity.entityName, fieldBack)
		if (fieldBack === null) {
			return undefined
		}
		return {
			parent,
			fieldBackToParent: fieldBack,
		}
	}

	public getSubTreeState(
		mode: 'entity',
		treeRootId: TreeRootId | undefined,
		aliasOrParameters: Alias | SugaredQualifiedSingleEntity | SugaredUnconstrainedQualifiedSingleEntity,
		environment: Environment,
	): EntityRealmState
	public getSubTreeState(
		mode: 'entityList',
		treeRootId: TreeRootId | undefined,
		aliasOrParameters: Alias | SugaredQualifiedEntityList | SugaredUnconstrainedQualifiedEntityList,
		environment: Environment,
	): EntityListState
	public getSubTreeState(
		mode: 'entity' | 'entityList',
		treeRootId: TreeRootId | undefined,
		aliasOrParameters:
			| Alias
			| SugaredQualifiedSingleEntity
			| SugaredUnconstrainedQualifiedSingleEntity
			| SugaredQualifiedEntityList
			| SugaredUnconstrainedQualifiedEntityList,
		environment: Environment,
	): RootStateNode {
		const markerRoot = this.markerTrees.get(treeRootId)
		const subTreeStates = this.subTreeStatesByRoot.get(treeRootId)

		if (subTreeStates === undefined || markerRoot === undefined) {
			if (treeRootId) {
				throw new BindingError(
					`Invalid tree id '${treeRootId}'. Make sure you use the one supplied by the correct extendTree call.`,
				)
			}
			throw new BindingError(`Failed to retrieve a sub tree.`)
		}

		let placeholderName: string

		if (typeof aliasOrParameters === 'string') {
			const placeholderByAlias = markerRoot.placeholdersByAliases.get(aliasOrParameters)

			if (placeholderByAlias === undefined) {
				throw new BindingError(`Undefined sub-tree alias '${aliasOrParameters}'.`)
			}
			placeholderName = placeholderByAlias
		} else if (mode === 'entityList') {
			placeholderName = PlaceholderGenerator.getEntityListSubTreePlaceholder(
				aliasOrParameters.isCreating
					? QueryLanguage.desugarUnconstrainedQualifiedEntityList(
						aliasOrParameters as SugaredUnconstrainedQualifiedEntityList,
						environment,
					)
					: QueryLanguage.desugarQualifiedEntityList(aliasOrParameters as SugaredQualifiedEntityList, environment),
				environment,
			)
		} else if (mode === 'entity') {
			placeholderName = PlaceholderGenerator.getEntitySubTreePlaceholder(
				aliasOrParameters.isCreating
					? QueryLanguage.desugarUnconstrainedQualifiedSingleEntity(
						aliasOrParameters as SugaredUnconstrainedQualifiedSingleEntity,
						environment,
					)
					: QueryLanguage.desugarQualifiedSingleEntity(aliasOrParameters as SugaredQualifiedSingleEntity, environment),
				environment,
			)
		} else {
			throw new BindingError()
		}
		const subTreeState = subTreeStates.get(placeholderName)

		if (subTreeState === undefined) {
			throw new BindingError(`Trying to retrieve a non-existent sub-tree '${placeholderName}'.`)
		}
		return subTreeState
	}

	public getEntityListPersistedIds(state: EntityListState): ReadonlySet<EntityId> {
		const blueprint = state.blueprint

		if (blueprint.parent) {
			const entityData = this.persistedEntityData.get(blueprint.parent.entity.id.uniqueValue)
			return (entityData?.get(blueprint.marker.placeholderName)?.value as Set<string> | undefined) ?? emptyEntityIdSet
		} else {
			return (this.subTreePersistedData.get(blueprint.marker.placeholderName) as Set<string>) ?? emptyEntityIdSet
		}
	}

	public disposeOfRealm(realmToDisposeOf: EntityRealmState | EntityRealmStateStub) {
		this.entityRealmStore.delete(realmToDisposeOf.realmKey)
		realmToDisposeOf.entity.realms.delete(realmToDisposeOf.realmKey)

		if (realmToDisposeOf.type === 'entityRealm') {
			realmToDisposeOf.blueprint.parent?.childrenWithPendingUpdates?.delete(realmToDisposeOf)

			for (const child of realmToDisposeOf.children.values()) {
				switch (child.type) {
					case 'field':
						continue
					case 'entityRealm':
					case 'entityRealmStub': {
						this.disposeOfRealm(child)
						break
					}
					case 'entityList': {
						for (const listChild of child.children.values()) {
							this.disposeOfRealm(listChild)
						}
					}
				}
			}
		}

		const entity = realmToDisposeOf.entity
		if (entity.realms.size === 0) {
			this.disposeOfEntity(entity)
		}
	}

	public disposeOfEntity(entity: EntityState) {
		for (const realm of entity.realms.values()) {
			this.disposeOfRealm(realm)
		}
		this.entityStore.delete(entity.id.uniqueValue)
		this.persistedEntityData.delete(entity.id.uniqueValue)
	}

	public effectivelyHasTreeRoot(candidateRoot: MarkerTreeRoot): boolean {
		candidateRoots: for (const candidateSubTree of candidateRoot.subTrees.values()) {
			if (candidateSubTree.parameters.isCreating) {
				// This, by definition, won't trigger a query.
				continue
			}
			for (const root of this.markerTrees.values()) {
				for (const alreadyPresentSubTree of root.subTrees.values()) {
					const isSubset = MarkerComparator.isSubTreeSubsetOf(candidateSubTree, alreadyPresentSubTree)
					if (isSubset) {
						continue candidateRoots
					}
				}
			}
			return false
		}
		return true
	}
}
