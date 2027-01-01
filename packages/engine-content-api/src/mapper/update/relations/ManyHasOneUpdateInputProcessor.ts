import { UpdateInputProcessor } from '../../../inputProcessing/index.js'
import { Input, Model } from '@contember/schema'
import {
	ConstraintType,
	getInsertPrimary,
	MutationConstraintViolationError,
	MutationEntryNotFoundError,
	MutationNothingToDo,
	NothingToDoReason,
} from '../../Result.js'
import { Mapper } from '../../Mapper.js'
import { SqlUpdateInputProcessorResult } from '../SqlUpdateInputProcessor.js'
import { UpdateBuilder } from '../UpdateBuilder.js'
import { CheckedPrimary } from '../../CheckedPrimary.js'
import { RelatedRowWhere } from '../../RelatedRowWhere.js'
import { MapperInput } from '../../types.js'
import { refuseHiddenRow } from './refuseHiddenRow.js'

type Context = Model.ManyHasOneContext

export class ManyHasOneUpdateInputProcessor implements UpdateInputProcessor.HasOneRelationInputProcessor<Context, SqlUpdateInputProcessorResult> {
	constructor(
		private readonly mapper: Mapper,
		private readonly builder: UpdateBuilder,
		private readonly primary: Input.PrimaryValue,
	) {
	}

	public async connect(
		{ targetEntity, relation, input }: Context & { input: Input.UniqueWhere | CheckedPrimary },
	) {
		const [value, err] = await this.mapper.getPrimaryValue(targetEntity, input, 'nested')
		if (err) return [err]
		this.builder.addRelationValue(relation.name, value)
		return []
	}

	public async create(
		{ relation, targetEntity, input }: Context & { input: MapperInput.CreateDataInput },
	) {
		const insertResult = await this.mapper.insert(targetEntity, input, 'nested')
		const value = getInsertPrimary(insertResult)
		if (!value) {
			return insertResult
		}
		this.builder.addRelationValue(relation.name, value, { isNewRow: true })
		return []
	}

	public async connectOrCreate(
		{ input: { connect, create }, relation, targetEntity }: Context & { input: MapperInput.ConnectOrCreateInput },
	) {
		const [value] = await this.mapper.getPrimaryValue(targetEntity, connect, 'nested')
		if (value) {
			this.builder.addRelationValue(relation.name, value)
		} else {
			const insertResult = await this.mapper.insert(targetEntity, create, 'nested')
			const primary = getInsertPrimary(insertResult)
			if (!primary) {
				return insertResult
			}

			this.builder.addRelationValue(relation.name, primary, { isNewRow: true })
		}
		return []
	}

	public async update(
		{ entity, relation, targetEntity, targetRelation, input }: Context & { input: MapperInput.UpdateDataInput },
	) {
		if (await this.mapper.isRelatedRowHidden(entity, this.primary, relation, targetEntity)) {
			return refuseHiddenRow
		}
		return async ({ primary }: { primary: Input.PrimaryValue }) => {
			const inversePrimary = await this.mapper.selectField(
				entity,
				{ [entity.primary]: primary },
				relation.name,
				'nested',
			)
			if (!inversePrimary) {
				return [new MutationNothingToDo([], NothingToDoReason.emptyRelation)]
			}
			return await this.mapper.update(targetEntity, new CheckedPrimary(inversePrimary), input, 'nested')
		}
	}

	public async upsert(
		{ entity, relation, targetEntity, input: { create, update } }: Context & { input: UpdateInputProcessor.UpsertInput },
	) {
		if (await this.mapper.isRelatedRowHidden(entity, this.primary, relation, targetEntity)) {
			return refuseHiddenRow
		}
		const inversePrimary = await this.mapper.selectField(entity, { [entity.primary]: this.primary }, relation.name, 'nested')
		if (!inversePrimary) {
			const insertResult = await this.mapper.insert(targetEntity, create, 'nested')
			const insertPrimary = getInsertPrimary(insertResult)
			if (insertPrimary) {
				this.builder.addRelationValue(relation.name, insertPrimary, { isNewRow: true })
			}
			return insertResult
		}

		return async () => await this.mapper.update(targetEntity, new CheckedPrimary(inversePrimary), update, 'nested')
	}

	public async disconnect(
		{ entity, targetEntity, relation, targetRelation }: Context & { input: undefined },
	) {
		if (!relation.nullable) {
			return [new MutationConstraintViolationError([], ConstraintType.notNull)]
		}
		this.builder.addRelationValue(relation.name, null)
		return []
	}

	public async delete(
		{ entity, targetEntity, relation, targetRelation }: Context & { input: undefined },
	) {
		if (!relation.nullable && relation.joiningColumn.onDelete !== Model.OnDelete.cascade) {
			return [new MutationConstraintViolationError([], ConstraintType.notNull)]
		}
		return async ({ primary }: { primary: Input.PrimaryValue }) => {
			const inversePrimary = await this.mapper.selectField(
				entity,
				{ [entity.primary]: primary },
				relation.name,
				'nested',
			)
			return await this.mapper.delete(targetEntity, new RelatedRowWhere({ [targetEntity.primary]: inversePrimary }, {}), 'nested')
		}
	}
}
