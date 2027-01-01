import { tuple } from '../../utils/index.js'
import { Acl, Input, Model, Value } from '@contember/schema'
import { acceptEveryFieldVisitor, getColumnName, getColumnType, getEntity, hasJoiningColumn } from '@contember/schema-utils'
import { Operator, QueryBuilder, SelectBuilder, UpdateBuilder as DbUpdateBuilder, Value as DbValue } from '@contember/database'
import { PathFactory, WhereBuilder } from '../select/index.js'
import { ColumnValue, normalizeDbValue } from '../ColumnValue.js'
import { AclScope, PredicateFactory } from '../../acl/index.js'
import { AfterUpdateEvent, BeforeUpdateEvent } from '../EventManager.js'
import { Mapper } from '../Mapper.js'
import { ImplementationException } from '../../exception.js'
import { MapperInput } from '../types.js'
import { createKeptRelationPredicate } from './createKeptRelationPredicate.js'

export interface UpdateResult {
	values: ColumnValue[]
	executed: boolean
	affectedRows: number | null
}

interface RestrictedRelation {
	/** What the row has to satisfy when the write keeps the related row. */
	predicate: Input.OptionalWhere
	/** Set by a write that may keep the related row. It does when the relation pointed to this row before the write, null is an empty relation. */
	keptRow?: { primary: Input.PrimaryValue | null }
}

export class UpdateBuilder {
	private rowData: Map<string, ColumnValue> = new Map()

	private newWhere: { and: Input.OptionalWhere[] } = { and: [] }
	private oldWhere: { and: Input.OptionalWhere[] } = { and: [] }
	private predicateFields: string[] = []
	private readonly restrictedRelations = new Map<string, RestrictedRelation>()

	constructor(
		private readonly schema: Model.Schema,
		private readonly entity: Model.Entity,
		private readonly whereBuilder: WhereBuilder,
		private readonly primary: Input.PrimaryValue,
		private readonly pathFactory: PathFactory,
		private readonly predicateFactory: PredicateFactory,
		private readonly scope: AclScope,
	) {}

	public addFieldValue(
		fieldName: string,
		value: Value.FieldValue | undefined,
	): void {
		if (value === undefined) {
			return
		}
		const columnName = getColumnName(this.schema, this.entity, fieldName)
		const columnType = getColumnType(this.schema, this.entity, fieldName)

		this.rowData.set(columnName, { columnName, value, columnType, fieldName })
	}

	/** Sets a relation to another row, or to null. Only `isNewRow`, or the row it already points to, is not an exchange of the row. */
	public addRelationValue(relation: string, value: Input.PrimaryValue | null, { isNewRow = false }: { isNewRow?: boolean } = {}): void {
		this.addFieldValue(relation, value)
		const restricted = this.restrictedRelations.get(relation)
		if (restricted && (isNewRow || value !== null)) {
			restricted.keptRow = { primary: isNewRow ? null : value }
		}
	}

	public addNewWhere(where: Input.OptionalWhere): void {
		this.newWhere.and.push(where)
	}

	public addOldWhere(where: Input.OptionalWhere): void {
		this.oldWhere.and.push(where)
	}

	/** Predicates for a mutation input. Those of a relation the role may not exchange in every row wait until it is known what is written. */
	public addInputPredicates(data: MapperInput.UpdateDataInput): void {
		const fields = Object.keys(data)
		for (const field of fields) {
			if (this.predicateFactory.isLinkRestricted(this.entity, field, this.scope)) {
				this.restrictedRelations.set(field, {
					predicate: createKeptRelationPredicate(this.predicateFactory, this.entity, this.scope, field, data[field]),
				})
			}
		}
		this.addPredicates(fields.filter(it => !this.restrictedRelations.has(it)))
	}

	public addPredicates(fields: string[]): void {
		const predicate = this.predicateFactory.create(this.entity, Acl.Operation.update, this.scope, fields)
		this.predicateFields.push(...fields)
		this.addNewWhere(predicate)
		this.addOldWhere(predicate)
	}

	/**
	 * Checks the row against the predicates of the written fields. {@link execute} skips the statement when there is no
	 * column to set. It has to run before any relation is written: a relation write may change what the predicates read.
	 */
	public async verifyPredicates(
		mapper: Mapper,
		fields: string[] = [...this.predicateFields, ...this.restrictedRelations.keys()],
	): Promise<boolean> {
		if (fields.length === 0) {
			return true
		}
		const unrestricted = fields.filter(it => !this.restrictedRelations.has(it))
		return await this.verifyConditions(mapper, [
			this.predicateFactory.create(this.entity, Acl.Operation.update, this.scope, unrestricted),
			...this.getRestrictedPredicates(fields),
		])
	}

	private getRestrictedPredicates(fields: string[] = [...this.restrictedRelations.keys()]): Input.OptionalWhere[] {
		return [...this.restrictedRelations].filter(([relation]) => fields.includes(relation)).map(([, { predicate }]) => predicate)
	}

	/** Whether {@link execute} would find the row as it is now. */
	public async verifyOldRow(mapper: Mapper): Promise<boolean> {
		return await this.verifyConditions(mapper, [...this.oldWhere.and, ...this.getRestrictedPredicates()])
	}

	private async verifyConditions(mapper: Mapper, conditions: Input.OptionalWhere[]): Promise<boolean> {
		const restricting = conditions.filter(it => Object.keys(it).length > 0)
		return await this.verifyRow(mapper, restricting.length > 1 ? { and: restricting } : restricting[0] ?? {})
	}

	public async verifyRow(mapper: Mapper, predicate: Input.OptionalWhere): Promise<boolean> {
		if (Object.keys(predicate).length === 0) {
			return true
		}
		const path = this.pathFactory.create([])
		const qb = SelectBuilder.create()
			.from(this.entity.tableName, path.alias)
			.select([path.alias, this.entity.primaryColumn])
		const where: Input.OptionalWhere = { and: [predicate, { [this.entity.primary]: { eq: this.primary } }] }
		const result = await this.whereBuilder.build(qb, this.entity, path, where).getResult(mapper.db)

		return result.length > 0
	}

	/** Decides whether the written relations keep their row, and adds the predicates for that. */
	private async addRestrictedPredicates(mapper: Mapper): Promise<void> {
		for (const [relation, { predicate, keptRow }] of this.restrictedRelations) {
			const isWritten = this.rowData.has(getColumnName(this.schema, this.entity, relation))
			if (isWritten) {
				const keptRowWhere = keptRow && this.createKeptRowWhere(relation, predicate, keptRow.primary)
				if (!keptRowWhere || !(await this.verifyRow(mapper, keptRowWhere))) {
					this.addPredicates([relation])
					continue
				}
				this.addOldWhere(keptRowWhere)
			} else {
				this.addOldWhere(predicate)
			}
			this.addNewWhere(predicate)
		}
	}

	private createKeptRowWhere(relation: string, predicate: Input.OptionalWhere, keptRow: Input.PrimaryValue | null): Input.OptionalWhere {
		const field = this.entity.fields[relation]
		if (!hasJoiningColumn(field)) {
			throw new ImplementationException(`UpdateBuilder: ${this.entity.name}.${relation} has no joining column`)
		}
		const { primary } = getEntity(this.schema, field.target)
		const isKept = { [relation]: { [primary]: keptRow === null ? { isNull: true } : { eq: keptRow } } }
		return Object.keys(predicate).length === 0 ? isKept : { and: [predicate, isKept] }
	}

	public async execute(mapper: Mapper): Promise<UpdateResult> {
		const resolvedData = [...this.rowData.values()]
		if (Object.keys(resolvedData).length === 0) {
			return { values: [], affectedRows: null, executed: false }
		}
		await this.addRestrictedPredicates(mapper)
		const oldColSuffix = '_old__'

		const qb = DbUpdateBuilder.create()
			.with('newData_', qb => {
				qb = resolvedData.reduce(
					(qb, value) =>
						qb
							.select(
								expr =>
									expr.selectValue(
										normalizeDbValue(value.value, value.columnType),
										value.columnType,
									),
								value.columnName,
							)
							.select(['root_', value.columnName], value.columnName + oldColSuffix),
					qb,
				)
				const columns = new Set(resolvedData.map(it => it.columnName))
				const allColumns: string[] = Object.values(
					acceptEveryFieldVisitor(this.schema, this.entity, {
						visitColumn: ({ column }) => column.columnName,
						visitManyHasOne: ({ relation }) => relation.joiningColumn.columnName,
						visitOneHasOneOwning: ({ relation }) => relation.joiningColumn.columnName,
						visitManyHasManyInverse: () => null,
						visitManyHasManyOwning: () => null,
						visitOneHasOneInverse: () => null,
						visitOneHasMany: () => null,
					}),
				).filter((it): it is string => it !== null)

				const remainingColumns = allColumns.filter(it => !columns.has(it))
				qb = qb.from(this.entity.tableName, 'root_')

				qb = remainingColumns.reduce((qb, columnName) => qb.select(['root_', columnName]), qb)

				qb = this.whereBuilder.build(qb, this.entity, this.pathFactory.create([]), {
					and: [{
						[this.entity.primary]: { eq: this.primary },
					}, this.oldWhere],
				})

				return qb
			})
			.table(this.entity.tableName)
			.values(
				resolvedData.reduce<QueryBuilder.ColumnExpressionMap>(
					(result: object, item) => ({
						...result,
						[item.columnName]: expr => expr.select(['newData_', item.columnName]),
					}),
					{},
				),
			)
			.returning(...resolvedData.map(it => it.columnName + oldColSuffix))
			.from(qb => {
				qb = qb.from('newData_')
				const col1 = tuple(this.entity.tableName, this.entity.primaryColumn)
				const col2 = tuple('newData_', this.entity.primaryColumn)
				qb = qb.where(expr => expr.compareColumns(col1, Operator.eq, col2))
				qb = this.whereBuilder.build(qb, this.entity, this.pathFactory.create([], 'newData_'), this.newWhere)
				return qb
			})

		const beforeEvent = new BeforeUpdateEvent(this.entity, resolvedData, this.primary)
		await mapper.eventManager.fire(beforeEvent)

		const result = await qb.execute(mapper.db)

		if (result.length === 1) {
			const eventData = resolvedData.map(it => ({
				...it,
				old: result[0][it.columnName + oldColSuffix],
			}))
			const afterUpdateEvent = new AfterUpdateEvent(this.entity, eventData, this.primary)
			beforeEvent.afterEvent = afterUpdateEvent
			await mapper.eventManager.fire(afterUpdateEvent)
		}

		return { values: resolvedData, affectedRows: result.length, executed: true }
	}
}
