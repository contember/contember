import {
	ConstraintType,
	MutationConstraintViolationError,
	MutationNothingToDo,
	MutationResultList,
	MutationResultType,
	NothingToDoReason,
} from '../../Result.js'
import { UpdateInputProcessor } from '../../../inputProcessing/index.js'
import { Input, Model } from '@contember/schema'
import { Mapper } from '../../Mapper.js'
import { SqlUpdateInputProcessorResult } from '../SqlUpdateInputProcessor.js'
import { CheckedPrimary } from '../../CheckedPrimary.js'
import { RelatedRowWhere } from '../../RelatedRowWhere.js'
import { MapperInput } from '../../types.js'

type Context = Model.OneHasOneInverseContext

export class OneHasOneInverseUpdateInputProcessor
	implements UpdateInputProcessor.HasOneRelationInputProcessor<Context, SqlUpdateInputProcessorResult>
{
	constructor(
		private readonly primaryValue: Input.PrimaryValue,
		private readonly mapper: Mapper,
	) {
	}

	public async connect({ input, ...ctx }: Model.OneHasOneInverseContext & { input: Input.UniqueWhere | CheckedPrimary }) {
		return async () => {
			const [newOwner, err] = await this.mapper.getPrimaryValue(ctx.targetEntity, input, 'nested')
			if (err) return [err]
			return await this.connectInternal(ctx, newOwner)
		}
	}

	public async connectOrCreate(
		{ input, ...ctx }: Model.OneHasOneInverseContext & { input: MapperInput.ConnectOrCreateInput },
	) {
		return async () => {
			const [newOwner] = await this.mapper.getPrimaryValue(ctx.targetEntity, input.connect, 'nested')
			if (newOwner) {
				return await this.connectInternal(ctx, newOwner)
			}
			return await this.createInternal({ ...ctx, input: input.create })
		}
	}

	public async create(ctx: Model.OneHasOneInverseContext & { input: MapperInput.CreateDataInput }) {
		return async () => {
			return await this.createInternal(ctx)
		}
	}

	public async update({ entity, targetEntity, targetRelation, input }: Model.OneHasOneInverseContext & { input: MapperInput.UpdateDataInput }) {
		return async () => {
			return await this.mapper.update(
				targetEntity,
				new RelatedRowWhere({ [targetRelation.name]: { [entity.primary]: this.primaryValue } }, {}),
				input,
				'nested',
			)
		}
	}

	public async upsert(context: Model.OneHasOneInverseContext & { input: UpdateInputProcessor.UpsertInput }) {
		return async () => {
			const { targetEntity, targetRelation, entity, input: { update, create } } = context
			const result = await this.mapper.update(
				targetEntity,
				new RelatedRowWhere({ [targetRelation.name]: { [entity.primary]: this.primaryValue } }, {}),
				update,
				'nested',
			)
			if (result[0].result === MutationResultType.notFoundError) {
				return await this.createInternal({
					...context,
					input: create,
				})
			}
			return result
		}
	}

	public async disconnect({ entity, targetEntity, relation, targetRelation }: Model.OneHasOneInverseContext & { input: undefined }) {
		return async () => {
			if (!relation.nullable && !targetRelation.orphanRemoval) {
				return [new MutationConstraintViolationError([], ConstraintType.notNull)]
			}
			const [currentOwner] = await this.mapper.getPrimaryValue(targetEntity, {
				[targetRelation.name]: { [entity.primary]: this.primaryValue },
			}, 'nested')
			if (!currentOwner) {
				return [new MutationNothingToDo([], NothingToDoReason.emptyRelation)]
			}
			if (currentOwner && !targetRelation.nullable) {
				return [new MutationConstraintViolationError([], ConstraintType.notNull)]
			}

			const result = await this.mapper.updateInternal(
				targetEntity,
				new CheckedPrimary(currentOwner),
				builder => {
					builder.addPredicates([targetRelation.name])
					builder.addFieldValue(targetRelation.name, null)
				},
				'nested',
			)
			if (targetRelation.orphanRemoval) {
				result.push(...(await this.mapper.delete(entity, { [entity.primary]: this.primaryValue }, 'nested')))
			}
			return result
		}
	}

	public async delete({ entity, targetEntity, relation, targetRelation }: Model.OneHasOneInverseContext & { input: undefined }) {
		return async () => {
			if (!relation.nullable && !targetRelation.orphanRemoval) {
				return [new MutationConstraintViolationError([], ConstraintType.notNull)]
			}
			// orphan removal is handled in mapper.delete
			return await this.mapper.delete(
				targetEntity,
				new RelatedRowWhere({ [targetRelation.name]: { [entity.primary]: this.primaryValue } }, {}),
				'nested',
			)
		}
	}

	private async connectInternal(
		{ entity, targetEntity, targetRelation }: Model.OneHasOneInverseContext,
		newOwner: Input.PrimaryValue,
	) {
		const [currentOwner] = await this.mapper.getPrimaryValue(targetEntity, {
			[targetRelation.name]: { [entity.primary]: this.primaryValue },
		}, 'nested')
		if (newOwner === currentOwner) {
			return [new MutationNothingToDo([], NothingToDoReason.alreadyExists)]
		}
		const result: MutationResultList = []
		if (currentOwner) {
			if (!targetRelation.nullable) {
				// todo cascade delete support?
				return [new MutationConstraintViolationError([], ConstraintType.notNull)]
			}
			const disconnectFromCurrentOwner = await this.mapper.updateInternal(targetEntity, new CheckedPrimary(currentOwner), builder => {
				builder.addPredicates([targetRelation.name])
				builder.addFieldValue(targetRelation.name, null)
			}, 'nested')
			result.push(...disconnectFromCurrentOwner)
		}
		const orphanedInverseSide = targetRelation.orphanRemoval
			? await this.mapper.selectField(targetEntity, { [targetEntity.primary]: newOwner }, targetRelation.name, 'nested')
			: null

		const connectToNewOwner = await this.mapper.updateInternal(targetEntity, new CheckedPrimary(newOwner), builder => {
			builder.addPredicates([targetRelation.name])
			builder.addFieldValue(targetRelation.name, this.primaryValue)
		}, 'nested')
		result.push(...connectToNewOwner)

		if (orphanedInverseSide) {
			const deleteOrphanedInverseSide = await this.mapper.delete(entity, new RelatedRowWhere({ [entity.primary]: orphanedInverseSide }, {}), 'nested')
			result.push(...deleteOrphanedInverseSide)
		}
		return result
	}

	private async createInternal(
		{ entity, targetEntity, targetRelation, input }: Model.OneHasOneInverseContext & { input: MapperInput.CreateDataInput },
	) {
		const [currentOwner] = await this.mapper.getPrimaryValue(targetEntity, {
			[targetRelation.name]: { [entity.primary]: this.primaryValue },
		}, 'nested')
		if (currentOwner && !targetRelation.nullable) {
			// todo cascade delete support?
			return [new MutationConstraintViolationError([], ConstraintType.notNull)]
		}
		const result: MutationResultList = []
		if (currentOwner) {
			const disconnectFromCurrentOwner = await this.mapper.updateInternal(targetEntity, new CheckedPrimary(currentOwner), builder => {
				builder.addPredicates([targetRelation.name])
				builder.addFieldValue(targetRelation.name, null)
			}, 'nested')
			result.push(...disconnectFromCurrentOwner)
		}

		const connectToNewlyCreatedOwner = await this.mapper.insert(targetEntity, input, 'nested', builder => {
			builder.addFieldValue(targetRelation.name, this.primaryValue)
			builder.addPredicates([targetRelation.name])
		})
		result.push(...connectToNewlyCreatedOwner)

		return result
	}
}
