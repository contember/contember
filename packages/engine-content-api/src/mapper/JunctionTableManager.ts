import { getEntity } from '@contember/schema-utils'
import { PathFactory, WhereBuilder } from './select/index.js'
import { AclScope, PredicateFactory } from '../acl/index.js'
import { Client, ConflictActionType, DeleteBuilder, InsertBuilder, Literal, Operator, SelectBuilder } from '@contember/database'
import { Acl, Input, Model } from '@contember/schema'
import {
	MutationJunctionUpdateOk,
	MutationNoResultError,
	MutationNothingToDo,
	MutationResultList,
	MutationResultType,
	NothingToDoReason,
} from './Result.js'
import { ImplementationException } from '../exception.js'
import { AfterJunctionUpdateEvent, BeforeJunctionUpdateEvent } from './EventManager.js'
import { Mapper } from './Mapper.js'

type OkResultFactory = () => MutationJunctionUpdateOk
type NoResultFactory = () => MutationNoResultError

type JunctionMutationResult =
	| MutationJunctionUpdateOk
	| MutationNothingToDo
	| MutationNoResultError

/**
 * A junction write touches two entities, and they do not sit in the same place: the entity the
 * caller named is where the mutation already is - the root, when the mutation is a root one - while
 * the other one is only ever reached over the relation. Resolving both with a single scope is what
 * let a `through`-only grant on the named entity apply at the mutation root.
 */
export interface JunctionScopes {
	owning: AclScope
	inverse: AclScope
}

export class JunctionTableManager {
	constructor(
		private readonly schema: Model.Schema,
		private readonly predicateFactory: PredicateFactory,
		private readonly whereBuilder: WhereBuilder,
		private readonly connectJunctionHandler: JunctionConnectHandler,
		private readonly disconnectJunctionHandler: JunctionDisconnectHandler,
		private readonly pathFactory: PathFactory,
	) {}

	public async connectJunction(
		mapper: Mapper,
		owningEntity: Model.Entity,
		relation: Model.ManyHasManyOwningRelation,
		owningUnique: Input.PrimaryValue,
		inverseUnique: Input.PrimaryValue,
		scopes: JunctionScopes,
	): Promise<MutationResultList> {
		const beforeEvent = new BeforeJunctionUpdateEvent(owningEntity, relation, owningUnique, inverseUnique, 'connect')
		await mapper.eventManager.fire(beforeEvent)
		const result = await this.executeJunctionModification(
			mapper.db,
			owningEntity,
			relation,
			owningUnique,
			inverseUnique,
			this.connectJunctionHandler,
			scopes,
		)
		if (result.result !== MutationResultType.noResultError) {
			const afterEvent = new AfterJunctionUpdateEvent(
				owningEntity,
				relation,
				owningUnique,
				inverseUnique,
				'connect',
				result.result === MutationResultType.ok,
			)
			await mapper.eventManager.fire(afterEvent)
		}
		return [result]
	}

	public async disconnectJunction(
		mapper: Mapper,
		owningEntity: Model.Entity,
		relation: Model.ManyHasManyOwningRelation,
		owningUnique: Input.PrimaryValue,
		inverseUnique: Input.PrimaryValue,
		scopes: JunctionScopes,
	): Promise<MutationResultList> {
		const beforeEvent = new BeforeJunctionUpdateEvent(owningEntity, relation, owningUnique, inverseUnique, 'connect')
		await mapper.eventManager.fire(beforeEvent)
		const result = await this.executeJunctionModification(
			mapper.db,
			owningEntity,
			relation,
			owningUnique,
			inverseUnique,
			this.disconnectJunctionHandler,
			scopes,
		)
		if (result.result !== MutationResultType.noResultError) {
			const afterEvent = new AfterJunctionUpdateEvent(
				owningEntity,
				relation,
				owningUnique,
				inverseUnique,
				'disconnect',
				result.result === MutationResultType.ok,
			)
			beforeEvent.afterEvent = afterEvent
			await mapper.eventManager.fire(afterEvent)
		}
		return [result]
	}

	private async executeJunctionModification(
		db: Client,
		owningEntity: Model.Entity,
		relation: Model.ManyHasManyOwningRelation,
		owningPrimary: Input.PrimaryValue,
		inversePrimary: Input.PrimaryValue,
		handler: JunctionHandler,
		scopes: JunctionScopes,
	): Promise<JunctionMutationResult> {
		const joiningTable = relation.joiningTable
		const inverseEntity = getEntity(this.schema, relation.target)
		if (inverseEntity.view || owningEntity.view) {
			throw new ImplementationException()
		}

		const owningPredicate = this.predicateFactory.create(owningEntity, Acl.Operation.update, scopes.owning, [relation.name])
		let inversePredicate: Input.OptionalWhere = {}
		if (relation.inversedBy) {
			inversePredicate = this.predicateFactory.create(inverseEntity, Acl.Operation.update, scopes.inverse, [relation.inversedBy])
		}

		const hasNoPredicates = Object.keys(owningPredicate).length === 0 && Object.keys(inversePredicate).length === 0

		const okResultFactory = () => new MutationJunctionUpdateOk([], owningEntity, relation, owningPrimary, inversePrimary)
		const junctionInput = { [owningEntity.primary]: owningPrimary, [relation.name]: { [inverseEntity.primary]: inversePrimary } }
		const isInputReadable = [owningEntity, inverseEntity].every(it => this.predicateFactory.isReadableOnEveryRow(it, it.primary))
		const noResultFactory = () => new MutationNoResultError([], isInputReadable ? 'for input ' + JSON.stringify(junctionInput) : undefined)
		if (hasNoPredicates) {
			return await handler.executeSimple({ db, joiningTable, owningPrimary, inversePrimary, okResultFactory })
		} else {
			const owningWhere: Input.OptionalWhere = {
				and: [owningPredicate, { [owningEntity.primary]: { eq: owningPrimary } }],
			}

			const inverseWhere: Input.OptionalWhere = {
				and: [inversePredicate, { [inverseEntity.primary]: { eq: inversePrimary } }],
			}

			const dataCallback: SelectBuilder.Callback = qb => {
				qb = qb
					.select(expr => expr.select(['owning', owningEntity.primaryColumn]), joiningTable.joiningColumn.columnName)
					.select(
						expr => expr.select(['inverse', inverseEntity.primaryColumn]),
						joiningTable.inverseJoiningColumn.columnName,
					)
					.select(expr => expr.raw('true'), 'selected')
					.from(new Literal('(values (null))'), 't')
					.join(owningEntity.tableName, 'owning', condition => condition.raw('true'))
					.join(inverseEntity.tableName, 'inverse', condition => condition.raw('true'))
				qb = this.whereBuilder.build(qb, owningEntity, this.pathFactory.create([], 'owning'), owningWhere)
				qb = this.whereBuilder.build(qb, inverseEntity, this.pathFactory.create([], 'inverse'), inverseWhere)
				return qb
			}

			return await handler.executeComplex({ db, joiningTable, dataCallback, okResultFactory, noResultFactory })
		}
	}
}

interface JunctionSimpleExecutionArgs {
	db: Client
	joiningTable: Model.JoiningTable
	owningPrimary: Input.PrimaryValue
	inversePrimary: Input.PrimaryValue
	okResultFactory: OkResultFactory
}

interface JunctionComplexExecutionArgs {
	db: Client
	joiningTable: Model.JoiningTable
	dataCallback: SelectBuilder.Callback
	okResultFactory: OkResultFactory
	noResultFactory: NoResultFactory
}

interface JunctionHandler {
	executeSimple(args: JunctionSimpleExecutionArgs): Promise<JunctionMutationResult>

	executeComplex(args: JunctionComplexExecutionArgs): Promise<JunctionMutationResult>
}

export class JunctionConnectHandler implements JunctionHandler {
	async executeSimple({
		db,
		joiningTable,
		owningPrimary,
		inversePrimary,
		okResultFactory,
	}: JunctionSimpleExecutionArgs): Promise<JunctionMutationResult> {
		const result = await InsertBuilder.create()
			.into(joiningTable.tableName)
			.values({
				[joiningTable.joiningColumn.columnName]: expr => expr.selectValue(owningPrimary),
				[joiningTable.inverseJoiningColumn.columnName]: expr => expr.selectValue(inversePrimary),
			})
			.onConflict(ConflictActionType.doNothing)
			.execute(db)
		if (result === 0) {
			return new MutationNothingToDo([], NothingToDoReason.alreadyExists)
		}
		return okResultFactory()
	}

	async executeComplex({
		db,
		joiningTable,
		dataCallback,
		okResultFactory,
		noResultFactory,
	}: JunctionComplexExecutionArgs): Promise<JunctionMutationResult> {
		const insert = InsertBuilder.create()
			.into(joiningTable.tableName)
			.values({
				[joiningTable.joiningColumn.columnName]: expr => expr.select(['data', joiningTable.joiningColumn.columnName]),
				[joiningTable.inverseJoiningColumn.columnName]: expr => expr.select(['data', joiningTable.inverseJoiningColumn.columnName]),
			})
			.returning(new Literal('true as inserted'))
			.from(qb => qb.from('data'))
			.onConflict(ConflictActionType.doNothing)

		const qb = SelectBuilder.create()
			.with('data', dataCallback)
			.with('insert', insert)
			.from(new Literal('(values (null))'), 't')
			.leftJoin('data', 'data', condition => condition.raw('true'))
			.leftJoin('insert', 'insert', condition => condition.raw('true'))
			.select(expr => expr.raw('coalesce(data.selected, false)'), 'selected')
			.select(expr => expr.raw('coalesce(insert.inserted, false)'), 'inserted')

		const result = await qb.getResult(db)
		if (result[0]['selected'] === false) {
			return noResultFactory()
		}
		if (result[0]['inserted'] === false) {
			return new MutationNothingToDo([], NothingToDoReason.alreadyExists)
		}
		return okResultFactory()
	}
}

export class JunctionDisconnectHandler implements JunctionHandler {
	public async executeSimple({
		db,
		joiningTable,
		owningPrimary,
		inversePrimary,
		okResultFactory,
	}: JunctionSimpleExecutionArgs): Promise<JunctionMutationResult> {
		const qb = DeleteBuilder.create()
			.from(joiningTable.tableName)
			.where(cond => cond.compare(joiningTable.joiningColumn.columnName, Operator.eq, owningPrimary))
			.where(cond => cond.compare(joiningTable.inverseJoiningColumn.columnName, Operator.eq, inversePrimary))

		const result = await qb.execute(db)
		if (result === 0) {
			return new MutationNothingToDo([], NothingToDoReason.alreadyExists)
		}
		return okResultFactory()
	}

	public async executeComplex({
		db,
		joiningTable,
		dataCallback,
		okResultFactory,
		noResultFactory,
	}: JunctionComplexExecutionArgs): Promise<JunctionMutationResult> {
		const deleteQb = DeleteBuilder.create()
			.from(joiningTable.tableName)
			.using('data')
			.where(cond => {
				cond = cond.compareColumns([joiningTable.tableName, joiningTable.joiningColumn.columnName], Operator.eq, [
					'data',
					joiningTable.joiningColumn.columnName,
				])
				cond = cond.compareColumns(
					[joiningTable.tableName, joiningTable.inverseJoiningColumn.columnName],
					Operator.eq,
					['data', joiningTable.inverseJoiningColumn.columnName],
				)
				return cond
			})
			.returning(new Literal('true as deleted'))

		const qb = SelectBuilder.create()
			.with('data', dataCallback)
			.with('delete', deleteQb)
			.from(new Literal('(values (null))'), 't')
			.leftJoin('data', 'data', condition => condition.raw('true'))
			.leftJoin('delete', 'delete', condition => condition.raw('true'))
			.select(expr => expr.raw('coalesce(data.selected, false)'), 'selected')
			.select(expr => expr.raw('coalesce(delete.deleted, false)'), 'deleted')

		const result = await qb.getResult(db)
		if (result[0]['selected'] === false) {
			return noResultFactory()
		}
		if (result[0]['inserted'] === false) {
			return new MutationNothingToDo([], NothingToDoReason.alreadyExists)
		}
		return okResultFactory()
	}
}
