import { SqlUpdateInputProcessor, SqlUpdateInputProcessorResult } from './SqlUpdateInputProcessor.js'
import { UpdateInputVisitor } from '../../inputProcessing/index.js'
import { Input, Model } from '@contember/schema'
import { UpdateBuilderFactory } from './UpdateBuilderFactory.js'
import { Mapper } from '../Mapper.js'
import { acceptFieldVisitor } from '@contember/schema-utils'
import {
	MutationEntryNotFoundError,
	MutationNoResultError,
	MutationNothingToDo,
	MutationResultList,
	MutationUpdateOk,
	NothingToDoReason,
} from '../Result.js'
import { UpdateBuilder } from './UpdateBuilder.js'
import { rowDataToFieldValues } from '../ColumnValue.js'
import { MapperInput } from '../types.js'
import { AclScope, PredicatesInjector, ROW_LOOKUP_SCOPE } from '../../acl/index.js'
import { RelatedRowPredicateFactory } from './RelatedRowPredicateFactory.js'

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
		scope: AclScope,
		filter?: Input.OptionalWhere,
		/** What the request has sent to find the row. An error names only that, the role may not know the id. */
		input: Input.UniqueWhere = {},
	): Promise<MutationResultList> {
		const updateBuilder = this.updateBuilderFactory.create(entity, primaryValue, scope)

		const predicateFields = Object.keys(data)
		updateBuilder.addPredicates(predicateFields)
		if (filter && Object.keys(filter).length > 0) {
			updateBuilder.addOldWhere(this.predicatesInjector.inject(entity, filter, ROW_LOOKUP_SCOPE))
		}

		const visitor = new UpdateInputVisitor<SqlUpdateInputProcessorResult>(
			new SqlUpdateInputProcessor(primaryValue, data, updateBuilder, mapper, scope),
			this.schema,
			data,
		)
		const resultList: MutationResultList = []
		const postUpdates: Exclude<SqlUpdateInputProcessorResult, MutationResultList>[] = []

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
							return resultList
						}
					}
				}
			}
		}

		const result = await updateBuilder.execute(mapper)
		// One message for both cases: a role could tell from the difference whether a related row it may not read exists.
		const refusal = new MutationNoResultError([], 'for input ' + JSON.stringify(input))

		if (!result.executed) {
			// direct update was not invoked, so its predicates never reached the database
			if (!(await updateBuilder.verifyPredicates(mapper))) {
				const predicate = this.relatedRowPredicateFactory.create(entity, data, scope)
				if (predicate === undefined || !(await updateBuilder.verifyRow(mapper, predicate))) {
					return [refusal]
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
				const count = await mapper.count(entity, where, ROW_LOOKUP_SCOPE)
				if (!count) {
					return [new MutationEntryNotFoundError([], where)]
				}
			}
			resultList.unshift(new MutationNothingToDo([], NothingToDoReason.noData))
		} else if (result.affectedRows !== 1) {
			return [refusal]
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

	public async updateCb(
		mapper: Mapper,
		entity: Model.Entity,
		primaryValue: Input.PrimaryValue,
		builderCb: (builder: UpdateBuilder) => void,
		scope: AclScope,
	): Promise<MutationResultList> {
		const updateBuilder = this.updateBuilderFactory.create(entity, primaryValue, scope)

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
