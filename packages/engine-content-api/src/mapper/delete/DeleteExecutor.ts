import { Acl, Input, Model } from '@contember/schema'
import { assertNever } from '../../utils/index.js'
import { Client, DeleteBuilder, Literal, SelectBuilder } from '@contember/database'
import { PathFactory, WhereBuilder } from '../select/index.js'
import { AclScope, PredicateFactory, PredicatesInjector, ROW_LOOKUP_SCOPE } from '../../acl/index.js'
import { UpdateBuilderFactory } from '../update/index.js'
import {
	ConstraintType,
	MutationConstraintViolationError,
	MutationDeleteOk,
	MutationEntryNotFoundError,
	MutationNoResultError,
	MutationNothingToDo,
	MutationResultList,
	MutationUpdateOk,
	NothingToDoReason,
} from '../Result.js'
import { Mapper } from '../Mapper.js'
import { CheckedPrimary } from '../CheckedPrimary.js'
import { RelatedRowWhere } from '../RelatedRowWhere.js'
import { DeleteState } from './DeleteState.js'
import {
	EntityReferenceRow,
	findOwningRelations,
	findRelationsWithOrphanRemoval,
	formatConstraintViolationMessage,
	OneHasOneOwningRelationTuple,
} from './helpers.js'
import { getEntity } from '@contember/schema-utils'
import { AfterUpdateEvent, BeforeDeleteEvent, BeforeUpdateEvent, EventManager } from '../EventManager.js'
import { ImplementationException } from '../../exception.js'

type DeleteQueue = [entity: Model.Entity, ids: Input.PrimaryValue[]][]

type DeleteInfoRow = { allowed: boolean; id: Input.PrimaryValue } & { [K in `_${string}`]: Input.PrimaryValue }

export class DeleteExecutor {
	constructor(
		private readonly schema: Model.Schema,
		private readonly predicateFactory: PredicateFactory,
		private readonly whereBuilder: WhereBuilder,
		private readonly updateBuilderFactory: UpdateBuilderFactory,
		private readonly pathFactory: PathFactory,
		private readonly predicatesInjector: PredicatesInjector,
	) {
	}

	/**
	 * `scope` belongs to `entity` - the row the caller named. Rows reached by cascade, orphan removal or
	 * set null are reached over a relation, so they always resolve as nested.
	 */
	public async execute(
		mapper: Mapper,
		entity: Model.Entity,
		by: Input.UniqueWhere | CheckedPrimary | RelatedRowWhere,
		scope: AclScope,
		filter?: Input.OptionalWhere,
	): Promise<MutationResultList> {
		return mapper.mutex.execute(async () => {
			const [primaryValue, err] = await mapper.getPrimaryValue(entity, by, ROW_LOOKUP_SCOPE)
			if (err) return [err]

			if (mapper.deletedEntities.isDeleted(entity.name, primaryValue)) {
				return [new MutationNothingToDo([], NothingToDoReason.alreadyDeleted)]
			}

			const primaryWhere = { [entity.primary]: { eq: primaryValue } }
			const where = filter && Object.keys(filter).length > 0
				? { and: [primaryWhere, this.predicatesInjector.inject(entity, filter, ROW_LOOKUP_SCOPE)] }
				: primaryWhere
			const state = new DeleteState(mapper.deletedEntities)
			const deletePrimary = await this.collectDeleteInfo(state, mapper, entity, where, scope)

			const deleteQueue: DeleteQueue = [[entity, deletePrimary]]
			await this.collectOrphanRemovals(state, mapper, deleteQueue)
			if (!state.isOk()) {
				return state.getResult()
			}
			const result = state.getResult()
			const entryToEventMap = new Map<MutationUpdateOk, BeforeUpdateEvent>()
			for (const entry of result) {
				if (entry instanceof MutationDeleteOk) {
					await mapper.eventManager.fire(new BeforeDeleteEvent(entry.entity, entry.primary))
				} else if (entry instanceof MutationUpdateOk) {
					const beforeUpdateEvent = new BeforeUpdateEvent(entry.entity, [{
						columnName: Object.keys(entry.values)[0],
						fieldName: Object.keys(entry.input)[0],
						columnType: 'text',
						value: null,
					}], entry.primary)
					entryToEventMap.set(entry, beforeUpdateEvent)
					await mapper.eventManager.fire(beforeUpdateEvent)
				}
			}

			await this.executeDeletes(deleteQueue, mapper.db)

			for (const entry of result) {
				if (entry instanceof MutationUpdateOk) {
					const beforeEvent = entryToEventMap.get(entry)
					if (!beforeEvent) {
						throw new ImplementationException()
					}
					const data = [{
						columnName: Object.keys(entry.values)[0],
						fieldName: Object.keys(entry.input)[0],
						columnType: 'text',
						value: null,
						old: Object.values(entry.oldValues ?? {})[0],
					}]
					const afterEvent = new AfterUpdateEvent(entry.entity, data, entry.primary)
					beforeEvent.afterEvent = afterEvent
					await mapper.eventManager.fire(afterEvent)
				}
			}

			state.confirmDeleted()

			return state.getResult()
		})
	}

	private async executeDeletes(deleteQueue: DeleteQueue, db: Client): Promise<void> {
		for (const [entity, ids] of deleteQueue) {
			if (ids.length === 0) {
				continue
			}
			await DeleteBuilder.create()
				.from(entity.tableName)
				.where(expr => expr.in(entity.primaryColumn, ids))
				.execute(db)
		}
	}

	private async collectDeleteInfo(
		state: DeleteState,
		mapper: Mapper,
		entity: Model.Entity,
		where: Input.OptionalWhere,
		scope: AclScope,
	): Promise<Input.PrimaryValue[]> {
		const predicate = this.predicateFactory.createDeletePredicate(entity, scope)
		const orphanRemovals = findRelationsWithOrphanRemoval(this.schema, entity)

		const qb = SelectBuilder.create<DeleteInfoRow>()
			.from(entity.tableName, 'root_')
			.select(['root_', entity.primaryColumn], 'id')

		const qbWithOrphanColumns = this.qbOrphanColumns(qb, orphanRemovals)
		const qbWithAllowedFlag = this.qbWithAllowed(entity, predicate, qbWithOrphanColumns)
		const qbWithWhere = this.whereBuilder.build(qbWithAllowedFlag, entity, this.pathFactory.create([]), where)

		const fullResult = await qbWithWhere.getResult(mapper.db)

		if (fullResult.length === 0) {
			state.pushFailResult(new MutationNoResultError([]))
			return []
		}

		const result = this.filterPlannedForDelete(state, entity, fullResult)

		const disallowed: Input.PrimaryValue[] = result.filter(it => !it.allowed).map(it => it.id)
		if (disallowed.length) {
			const readable = await this.filterReadable(mapper, entity, disallowed)
			state.pushFailResult(
				readable.length > 0
					? new MutationEntryNotFoundError([], { [entity.primary]: { in: readable } })
					: new MutationNoResultError([]),
			)
			return []
		}

		return await this.processDeleteResult(state, mapper, entity, result, orphanRemovals)
	}

	private async collectOnDeleteInfo(state: DeleteState, mapper: Mapper, entity: Model.Entity, values: Input.PrimaryValue[]): Promise<void> {
		if (values.length === 0) {
			return
		}
		const owningRelations = findOwningRelations(this.schema, entity)
		for (const [owningEntity, relation] of owningRelations) {
			if (owningEntity.view) {
				continue
			}

			if (relation.joiningColumn.onDelete === Model.OnDelete.restrict) {
				await this.collectRestrictResult(state, mapper, owningEntity, relation, values)
			} else if (relation.joiningColumn.onDelete === Model.OnDelete.cascade) {
				await this.collectCascadeResult(state, mapper, owningEntity, relation, values)
			} else if (relation.joiningColumn.onDelete === Model.OnDelete.setNull) {
				await this.collectSetNullResult(state, mapper, owningEntity, relation, values)
			} else {
				assertNever(relation.joiningColumn.onDelete)
			}
		}
	}

	private async collectCascadeResult(
		state: DeleteState,
		mapper: Mapper,
		entity: Model.Entity,
		relation: Model.ManyHasOneRelation | Model.OneHasOneOwningRelation,
		values: Input.PrimaryValue[],
	): Promise<void> {
		const predicate = this.predicateFactory.createDeletePredicate(entity, 'nested')
		const orphanRemovals = findRelationsWithOrphanRemoval(this.schema, entity)

		const qb = this.createFetchByIdQueryBuilder(entity, relation, values)
		const qbWithOrphanColumns = this.qbOrphanColumns(qb, orphanRemovals)
		const qbWithAllowed = this.qbWithAllowed(entity, predicate, qbWithOrphanColumns)

		const result = this.filterPlannedForDelete(state, entity, await qbWithAllowed.getResult(mapper.db))

		const disallowed = result.filter(it => !it.allowed)

		if (disallowed.length > 0) {
			const message = await this.createViolationMessage(mapper, entity, relation, disallowed)
				+ ' OnDelete behaviour of this relation is set to "cascade". This is possibly caused by ACL denial.'

			state.pushFailResult(new MutationConstraintViolationError([], ConstraintType.foreignKey, message))
			return
		}

		await this.processDeleteResult(state, mapper, entity, result, orphanRemovals)
	}

	private async collectSetNullResult(
		state: DeleteState,
		mapper: Mapper,
		entity: Model.Entity,
		relation: Model.ManyHasOneRelation | Model.OneHasOneOwningRelation,
		values: Input.PrimaryValue[],
	): Promise<void> {
		const predicate = this.predicateFactory.create(entity, Acl.Operation.update, 'nested', [relation.name])

		const qb = this.createFetchByIdQueryBuilder(entity, relation, values)
		const qbWithAllowed = this.qbWithAllowed(entity, predicate, qb)

		const result = this.filterPlannedForDelete(state, entity, await qbWithAllowed.getResult(mapper.db))

		const disallowed = result.filter(it => !it.allowed)

		if (disallowed.length === 0) {
			const input = { [relation.name]: { disconnect: true } }
			const values = { [relation.joiningColumn.columnName]: null }

			state.pushOkResult(result.map(it => new MutationUpdateOk([], entity, it.id, input, values, { [relation.joiningColumn.columnName]: it.ref })))
			return
		}

		const message = await this.createViolationMessage(mapper, entity, relation, disallowed)
			+ ' OnDelete behaviour of this relation is set to "set null". This is possibly caused by ACL denial.'
		state.pushFailResult(new MutationConstraintViolationError([], ConstraintType.foreignKey, message))
	}

	private async collectRestrictResult(
		state: DeleteState,
		mapper: Mapper,
		entity: Model.Entity,
		relation: Model.ManyHasOneRelation | Model.OneHasOneOwningRelation,
		values: Input.PrimaryValue[],
	): Promise<void> {
		if (mapper.constraintHelper.areConstraintsDeferred('foreignKey')) {
			return
		}
		const qb = this.createFetchByIdQueryBuilder(entity, relation, values)
		const result = this.filterPlannedForDelete(state, entity, await qb.getResult(mapper.db))

		if (result.length === 0) {
			return
		}

		const message = await this.createViolationMessage(mapper, entity, relation, result)
			+ ' OnDelete behaviour of this relation is set to "restrict". You might consider changing it to "setNull" or "cascade".'

		state.pushFailResult(new MutationConstraintViolationError([], ConstraintType.foreignKey, message))
	}

	private async createViolationMessage(
		mapper: Mapper,
		entity: Model.Entity,
		relation: Model.ManyHasOneRelation | Model.OneHasOneOwningRelation,
		rows: EntityReferenceRow[],
	): Promise<string> {
		const getReferencedIds = (rows: EntityReferenceRow[]) => [...new Set(rows.map(it => it.ref))]

		const readableIds = await this.fetchReadableIds(mapper, entity, relation.name, relation.joiningColumn.columnName, getReferencedIds(rows))
		const readableRows = readableIds ? rows.filter(it => readableIds.has(it.id)) : rows

		const referencedIds = getReferencedIds(readableRows.length > 0 ? readableRows : rows)
		const readableReferencedIds = await this.filterReadable(mapper, getEntity(this.schema, relation.target), referencedIds)

		return formatConstraintViolationMessage(readableReferencedIds, readableRows.map(it => it.id), entity, relation)
	}

	private async filterReadable(mapper: Mapper, entity: Model.Entity, ids: Input.PrimaryValue[]): Promise<Input.PrimaryValue[]> {
		const readableIds = await this.fetchReadableIds(mapper, entity, entity.primary, entity.primaryColumn, ids)
		return readableIds ? ids.filter(it => readableIds.has(it)) : ids
	}

	/** Ids of the rows whose column has one of the values and whose field the role may read; undefined when it may read every row. */
	private async fetchReadableIds(
		mapper: Mapper,
		entity: Model.Entity,
		fieldName: string,
		columnName: string,
		values: Input.PrimaryValue[],
	): Promise<Set<Input.PrimaryValue> | undefined> {
		if (this.predicateFactory.isReadableOnEveryRow(entity, fieldName)) {
			return undefined
		}
		const predicate = this.predicateFactory.create(entity, Acl.Operation.read, 'root', [entity.primary, fieldName])
		const qb = SelectBuilder.create<{ id: Input.PrimaryValue }>()
			.from(entity.tableName, 'root_')
			.select(['root_', entity.primaryColumn], 'id')
			.where(expr => expr.in(['root_', columnName], values))
		const rows = await this.whereBuilder.build(qb, entity, this.pathFactory.create([]), predicate).getResult(mapper.db)
		return new Set(rows.map(it => it.id))
	}

	private async collectOrphanRemovals(state: DeleteState, mapper: Mapper, deleteQueue: DeleteQueue) {
		do {
			if (!state.isOk()) {
				return
			}

			const orphanRemoval = state.fetchOrphanRemovals()
			if (orphanRemoval === null) {
				break
			}

			const entity = getEntity(this.schema, orphanRemoval[0])
			const orphanResult = await this.collectDeleteInfo(state, mapper, entity, { [entity.primary]: { in: orphanRemoval[1] } }, 'nested')
			deleteQueue.push([entity, orphanResult])
		} while (true)
	}

	private qbWithAllowed<R>(entity: Model.Entity, predicate: Input.OptionalWhere, selectQb: SelectBuilder<R>): SelectBuilder<R & { allowed: boolean }> {
		return this.whereBuilder.buildAdvanced<R & { allowed: boolean }>(entity, this.pathFactory.create([]), predicate, cb => {
			const qb = selectQb.select(expr => expr.selectCondition(cb), 'allowed')
			return (qb === selectQb ? qb.select(new Literal('true'), 'allowed') : qb) as SelectBuilder<R & { allowed: boolean }>
		})
	}

	private qbOrphanColumns<R>(qb: SelectBuilder<R>, orphanRemovals: OneHasOneOwningRelationTuple[]): SelectBuilder<R> {
		const orphanColumns = orphanRemovals.map(([, rel]) => rel.joiningColumn.columnName)
		return orphanColumns.reduce((qb, column) => qb.select(['root_', column], `_${column}`), qb)
	}

	private createFetchByIdQueryBuilder(
		entity: Model.Entity,
		relation: Model.ManyHasOneRelation | Model.OneHasOneOwningRelation,
		values: Input.PrimaryValue[],
	) {
		return SelectBuilder.create<EntityReferenceRow>()
			.from(entity.tableName, 'root_')
			.select(['root_', entity.primaryColumn], 'id')
			.select(['root_', relation.joiningColumn.columnName], 'ref')
			.where(expr => expr.in(['root_', relation.joiningColumn.columnName], values))
	}

	private filterPlannedForDelete<R extends { id: Input.PrimaryValue }>(state: DeleteState, entity: Model.Entity, values: R[]): R[] {
		return values.filter(it => !state.isPlannedDelete(entity.name, it.id))
	}

	private async processDeleteResult(
		state: DeleteState,
		mapper: Mapper,
		entity: Model.Entity,
		result: DeleteInfoRow[],
		orphanRemovals: OneHasOneOwningRelationTuple[],
	): Promise<Input.PrimaryValue[]> {
		const ids = result.map(it => it.id)
		state.markPlannedDelete(entity.name, ids)
		state.pushOkResult(ids.map(id => new MutationDeleteOk([], entity, id)))

		await this.collectOnDeleteInfo(state, mapper, entity, ids)

		for (const [entity, relation] of orphanRemovals) {
			const ids = result.map(it => it[`_${relation.joiningColumn.columnName}`]).filter(it => it !== null)
			if (ids.length) {
				state.addOrphanRemoval(entity.name, ids)
			}
		}
		return ids
	}
}
