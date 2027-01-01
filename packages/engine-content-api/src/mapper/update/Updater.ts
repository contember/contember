import { SqlUpdateInputProcessor, SqlUpdateInputProcessorResult } from './SqlUpdateInputProcessor'
import { UpdateInputVisitor } from '../../inputProcessing'
import { Input, Model } from '@contember/schema'
import { UpdateBuilderFactory } from './UpdateBuilderFactory'
import { Mapper } from '../Mapper'
import { acceptFieldVisitor } from '@contember/schema-utils'
import {
	MutationEntryNotFoundError,
	MutationNoResultError,
	MutationNothingToDo,
	MutationResultList,
	MutationUpdateOk,
	NothingToDoReason,
} from '../Result'
import { UpdateBuilder } from './UpdateBuilder'
import { rowDataToFieldValues } from '../ColumnValue'
import { MapperInput } from '../types'
import { PredicatesInjector } from '../../acl'
import { RelatedRowPredicateFactory } from './RelatedRowPredicateFactory'

export class Updater {
	constructor(
		private readonly schema: Model.Schema,
		private readonly updateBuilderFactory: UpdateBuilderFactory,
		private readonly predicatesInjector: PredicatesInjector,
		private readonly relatedRowPredicateFactory: RelatedRowPredicateFactory,
	) {}

	public async update(
		mapper: Mapper,
		entity: Model.Entity,
		primaryValue: Input.PrimaryValue,
		data: MapperInput.UpdateDataInput,
		isRoot: boolean,
		filter?: Input.OptionalWhere,
	): Promise<MutationResultList> {
		const updateBuilder = this.updateBuilderFactory.create(entity, primaryValue)

		const predicateFields = Object.keys(data)
		updateBuilder.addPredicates(predicateFields)
		if (filter && Object.keys(filter).length > 0) {
			updateBuilder.addOldWhere(this.predicatesInjector.inject(entity, filter))
		}

		const visitor = new UpdateInputVisitor<SqlUpdateInputProcessorResult>(
			new SqlUpdateInputProcessor(primaryValue, data, updateBuilder, mapper),
			this.schema,
			data,
		)
		const resultList: MutationResultList = []
		const postUpdates: Exclude<SqlUpdateInputProcessorResult, MutationResultList>[] = []

		// Asked before the nested writes: a failed one aborts the transaction.
		const mayTellErrors = !predicateFields.some(it => this.isErrorAboutLinkedRow(entity, it, data[it])) || await updateBuilder.verifyOldRow(mapper)

		for (const key of Object.keys(data)) {
			const resultSet = await acceptFieldVisitor(
				this.schema,
				entity,
				key,
				visitor,
			)
			for (const result of resultSet) {
				if (typeof result === 'function') {
					postUpdates.push(result)
				} else {
					for (const resultItem of await result) {
						resultList.push(resultItem)
						if (resultItem.error) {
							return mayTellErrors ? resultList : [new MutationNoResultError([])]
						}
					}
				}
			}
		}

		const result = await updateBuilder.execute(mapper)

		if (!result.executed) {
			// direct update was not invoked, so its predicates never reached the database
			if (!(await updateBuilder.verifyPredicates(mapper, isRoot))) {
				const predicate = this.relatedRowPredicateFactory.create(entity, data, isRoot)
				if (predicate === undefined || !(await updateBuilder.verifyRow(mapper, predicate))) {
					return [new MutationNoResultError([])]
				}
			}
			if (filter && Object.keys(filter).length > 0) {
				// direct update was not invoked, but we still need to check if the row matches the filter
				const where: Input.OptionalWhere = {
					and: [
						filter,
						{
							[entity.primary]: { eq: primaryValue },
						},
					],
				}
				const count = await mapper.count(entity, where)
				if (!count) {
					return [new MutationEntryNotFoundError([], where)]
				}
			}
			resultList.unshift(new MutationNothingToDo([], NothingToDoReason.noData))
		} else if (result.affectedRows !== 1) {
			return [new MutationNoResultError([])]
		} else {
			const okResult = new MutationUpdateOk([], entity, primaryValue, data, rowDataToFieldValues(result.values))
			resultList.unshift(okResult)
		}

		for (const postUpdate of postUpdates) {
			const postInsertResult = await postUpdate({ primary: primaryValue })
			for (const result of postInsertResult) {
				resultList.push(result)
				if (result.error) {
					return resultList
				}
			}
		}

		return resultList
	}

	/**
	 * Whether a failed write over a relation tells what the relation points to, as an operation that differs by it does.
	 * A role that may not write the relation is refused the same way whatever is there.
	 */
	private isErrorAboutLinkedRow(entity: Model.Entity, field: string, input: MapperInput.UpdateDataInput[string]): boolean {
		const isUpsert = typeof input === 'object' && input !== null && 'upsert' in input
		return acceptFieldVisitor<boolean>(this.schema, entity, field, {
			visitColumn: () => false,
			visitManyHasOne: () => isUpsert,
			visitOneHasOneOwning: ({ relation, targetRelation }) => isUpsert || (!!targetRelation && !targetRelation.nullable && !relation.orphanRemoval),
			visitOneHasMany: () => false,
			visitOneHasOneInverse: () => false,
			visitManyHasManyOwning: () => false,
			visitManyHasManyInverse: () => false,
		})
	}

	public async updateCb(
		mapper: Mapper,
		entity: Model.Entity,
		primaryValue: Input.PrimaryValue,
		builderCb: (builder: UpdateBuilder) => void,
	): Promise<MutationResultList> {
		const updateBuilder = this.updateBuilderFactory.create(entity, primaryValue)

		builderCb(updateBuilder)

		const result = await updateBuilder.execute(mapper)

		if (!result.executed) {
			return [new MutationNothingToDo([], NothingToDoReason.noData)]
		}
		if (result.affectedRows !== 1) {
			return [new MutationNoResultError([])]
		}
		return [new MutationUpdateOk([], entity, primaryValue, {}, rowDataToFieldValues(result.values))]
	}
}
