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
import { AclScope, PredicateFactory, PredicatesInjector, ROW_LOOKUP_SCOPE } from '../../acl/index.js'
import { getHasOneOperation } from './createKeptRelationPredicate.js'
import { RelatedRowPredicateFactory } from './RelatedRowPredicateFactory.js'

const isRequiredInverseHasOne = (entity: Model.Entity, field: string): boolean => {
	const relation = entity.fields[field]
	return relation.type === Model.RelationType.OneHasOne && 'ownedBy' in relation && !relation.nullable
}

const exchangingOperations = ['connect', 'create', 'connectOrCreate', 'disconnect']

export class Updater {
	constructor(
		private readonly schema: Model.Schema,
		private readonly updateBuilderFactory: UpdateBuilderFactory,
		private readonly predicatesInjector: PredicatesInjector,
		private readonly relatedRowPredicateFactory: RelatedRowPredicateFactory,
		private readonly predicateFactory: PredicateFactory,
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
		updateBuilder.addInputPredicates(data)
		if (filter && Object.keys(filter).length > 0) {
			updateBuilder.addOldWhere(this.predicatesInjector.inject(entity, filter, ROW_LOOKUP_SCOPE))
		}

		const visitor = new UpdateInputVisitor<SqlUpdateInputProcessorResult>(
			new SqlUpdateInputProcessor(primaryValue, data, updateBuilder, mapper, scope),
			this.schema,
			data,
		)
		// One message for both cases: a role could tell from the difference whether a related row it may not read exists.
		const deniedLinks = this.getDeniedLinks(entity, data, scope)
		const refusal = new MutationNoResultError([], ['for input ' + JSON.stringify(input), ...deniedLinks.values()].join('; '))
		const resultList: MutationResultList = []
		const postUpdates: { field: string; run: Exclude<SqlUpdateInputProcessorResult, MutationResultList> }[] = []
		const allowedByRelatedRowOnly = new Set<string>()

		// Asked before the nested writes: a failed one aborts the transaction.
		const mayTellErrors = !predicateFields.some(it => this.isErrorAboutLinkedRow(entity, it, data[it], scope))
			|| await updateBuilder.verifyOldRow(mapper)

		for (const key of Object.keys(data)) {
			const resultSet = await acceptFieldVisitor(
				this.schema,
				entity,
				key,
				visitor,
			)
			for (const result of resultSet) {
				if (typeof result === 'function') {
					postUpdates.push({ field: key, run: result })
				} else {
					for (const resultItem of await result) {
						resultList.push(resultItem)
						if (resultItem.error) {
							// A `connect` that is never allowed is refused the same way for a row that is missing or belongs elsewhere.
							const isDeniedConnect = deniedLinks.has(key) && getHasOneOperation(data[key]) === 'connect'
							return mayTellErrors && !isDeniedConnect ? resultList : [refusal]
						}
					}
				}
			}
		}

		const result = await updateBuilder.execute(mapper)

		if (!result.executed) {
			// direct update was not invoked, so its predicates never reached the database
			if (!(await updateBuilder.verifyPredicates(mapper))) {
				const predicate = this.relatedRowPredicateFactory.create(entity, data, scope)
				if (predicate === undefined || !(await updateBuilder.verifyRow(mapper, predicate))) {
					return [refusal]
				}
				for (const field of predicateFields.filter(it => isRequiredInverseHasOne(entity, it))) {
					if (!(await updateBuilder.verifyPredicates(mapper, [field]))) {
						allowedByRelatedRowOnly.add(field)
					}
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

		for (const { field, run } of postUpdates) {
			const postInsertResult = await run({ primary: primaryValue, isAllowedByRelatedRowOnly: allowedByRelatedRowOnly.has(field) })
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
	private isErrorAboutLinkedRow(entity: Model.Entity, field: string, input: MapperInput.UpdateDataInput[string], scope: AclScope): boolean {
		const operation = getHasOneOperation(input)
		if ((operation === 'connect' || operation === 'connectOrCreate') && this.predicateFactory.isLinkRestricted(entity, field, scope)) {
			return true
		}
		const isUpsert = operation === 'upsert'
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

	/** The refusal of {@link update} for a row that is not there. The same text: the role may read the row only over a relation. */
	public createNotFoundError(
		entity: Model.Entity,
		data: MapperInput.UpdateDataInput,
		scope: AclScope,
		input: Input.UniqueWhere,
	): MutationEntryNotFoundError {
		return new MutationEntryNotFoundError([], input, [...this.getDeniedLinks(entity, data, scope).values()])
	}

	/** Relations the role may exchange in no row, with a text about it. It depends on the input and the permissions only, never on the rows. */
	private getDeniedLinks(entity: Model.Entity, data: MapperInput.UpdateDataInput, scope: AclScope): Map<string, string> {
		const result = new Map<string, string>()
		for (const [field, input] of Object.entries(data)) {
			const operation = getHasOneOperation(input)
			if (
				operation !== undefined && exchangingOperations.includes(operation)
				&& this.predicateFactory.isLinkRestricted(entity, field, scope)
				&& this.predicateFactory.isLinkDenied(entity, field, scope)
			) {
				result.set(field, `"${operation}" can not exchange the row of ${entity.name}.${field}, the role may only edit it`)
			}
		}
		return result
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
