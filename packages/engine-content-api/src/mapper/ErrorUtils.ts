import {
	ConstraintType,
	InputErrorKind,
	MutationConstraintViolationError,
	MutationInputError,
	MutationResult,
	MutationResultHint,
	MutationResultList,
	MutationSqlError,
} from './Result.js'
import * as Database from '@contember/database'
import { UniqueWhereError } from '../inputProcessing/index.js'
import { InvalidConditionValueError } from './select/ConditionBuilder.js'
import { Model } from '@contember/schema'
import { acceptFieldVisitor, getEntity, isRelation, tryGetColumnName } from '@contember/schema-utils'
import { logger } from '@contember/logger'
import { DatabaseMetadata } from '@contember/database'
import { PredicateFactory } from '../acl/index.js'

type UniqueConstraintResult = {
	entity: Model.Entity
	fields: string[]
}

const getEntityByTableName = (model: Model.Schema, tableName: string) => Object.values(model.entities).find(it => it.tableName === tableName)

const findUniqueConstraint = (
	model: Model.Schema,
	databaseMetadata: DatabaseMetadata,
	tableName: string,
	constraintName: string,
): UniqueConstraintResult | null => {
	const constraint = databaseMetadata.uniqueConstraints.filter({ tableName, constraintName }).first()
	if (!constraint) {
		return null
	}
	const entity = getEntityByTableName(model, constraint.tableName)
	if (!entity) {
		return null
	}
	const fieldsInConstraint: string[] = []
	for (const field of Object.values(entity.fields)) {
		const columnName = tryGetColumnName(model, entity, field.name)
		if (columnName && constraint.columnNames.includes(columnName)) {
			fieldsInConstraint.push(field.name)
		}
	}
	if (fieldsInConstraint.length === constraint.columnNames.length) {
		return { entity, fields: fieldsInConstraint }
	}
	return null
}

type RelationInfo = {
	owningEntity: Model.Entity
	owningRelation: Model.Relation
	targetEntity: Model.Entity
}

const findForeignConstraint = (
	model: Model.Schema,
	databaseMetadata: DatabaseMetadata,
	tableName: string,
	constraintName: string,
): RelationInfo | null => {
	const constraint = databaseMetadata.foreignKeys.filter({ fromTable: tableName, constraintName }).first()
	if (!constraint) {
		return null
	}
	const owningEntity = getEntityByTableName(model, constraint.fromTable)
	if (!owningEntity) {
		// todo m:n
		return null
	}

	const targetEntity = getEntityByTableName(model, constraint.toTable)
	if (!targetEntity) {
		return null
	}
	for (const field of Object.values(owningEntity.fields)) {
		const relation = acceptFieldVisitor<(Model.Relation & Model.JoiningColumnRelation) | null>(model, owningEntity, field, {
			visitColumn: () => null,
			visitOneHasOneInverse: () => null,
			visitManyHasManyInverse: () => null,
			visitManyHasManyOwning: () => null,
			visitOneHasMany: () => null,
			visitOneHasOneOwning: ({ relation }) => relation,
			visitManyHasOne: ({ relation }) => relation,
		})
		if (relation && relation.joiningColumn.columnName === constraint.fromColumn) {
			return {
				owningEntity,
				owningRelation: relation,
				targetEntity,
			}
		}
	}
	return null
}

const canReadOnEveryRow = (schema: Model.Schema, predicateFactory: PredicateFactory, entity: Model.Entity, fieldName: string): boolean => {
	const field = entity.fields[fieldName]
	if (!predicateFactory.isReadableOnEveryRow(entity, fieldName)) {
		return false
	}
	// the value of a relation is the id of the related row
	if (!isRelation(field)) {
		return true
	}
	const targetEntity = getEntity(schema, field.target)
	return predicateFactory.isReadableOnEveryRow(targetEntity, targetEntity.primary)
}

const unquoteIdentifier = (identifier: string): string => identifier.startsWith('"') ? identifier.slice(1, -1).replaceAll('""', '"') : identifier

/**
 * A composite key also contains values of the row that the request did not send, so a value is left out unless the role
 * may read its field on every row.
 */
const formatUniqueKeyValue = (
	schema: Model.Schema,
	predicateFactory: PredicateFactory,
	{ entity, fields }: UniqueConstraintResult,
	violationDetail: string,
): string => {
	const unknown = 'Unknown value'
	const [, columns, value] = violationDetail.match(/^Key \((.+?)\)=\((.+)\) already exists\.$/) ?? []
	if (!value) {
		return unknown
	}
	const isReadable = (fieldName: string) => canReadOnEveryRow(schema, predicateFactory, entity, fieldName)
	const isSentByRequest = fields.length === 1 && !isRelation(entity.fields[fields[0]])
	if (isSentByRequest || fields.every(isReadable)) {
		return `Value (${value})`
	}
	const readableColumns = fields.filter(isReadable).map(it => tryGetColumnName(schema, entity, it))
	const values = value.split(', ')
	const columnNames = columns.split(', ').map(unquoteIdentifier)
	// a value containing the separator makes it impossible to tell the values apart
	if (readableColumns.length === 0 || values.length !== columnNames.length) {
		return unknown
	}
	return `Value (${values.map((it, index) => readableColumns.includes(columnNames[index]) ? it : '<hidden>').join(', ')})`
}

export const convertError = (
	schema: Model.Schema,
	databaseMetadata: DatabaseMetadata,
	predicateFactory: PredicateFactory,
	e: any,
): MutationResult => {
	if (e instanceof Database.NotNullViolationError) {
		return new MutationConstraintViolationError([], ConstraintType.notNull, e.originalMessage, [
			MutationResultHint.sqlError,
		])
	}
	if (e instanceof Database.ForeignKeyViolationError) {
		const relationInfo = e.constraint && e.table ? findForeignConstraint(schema, databaseMetadata, e.table, e.constraint) : null
		const violationDetail: string = 'detail' in e.previous ? e.previous.detail : ''
		const matchResult = violationDetail.match(/^Key \(.+\)=\((.+)\) is still referenced from table/)
		const isIdReadable = relationInfo && predicateFactory.isReadableOnEveryRow(relationInfo.targetEntity, relationInfo.targetEntity.primary)
		const message = relationInfo
			? `Cannot delete ${matchResult && isIdReadable ? `row ${matchResult[1]}` : 'unknown row'}`
				+ ` of entity ${relationInfo.targetEntity.name},`
				+ ` because it is still referenced from ${relationInfo.owningEntity.name}::${relationInfo.owningRelation.name}.`
				+ ' This is possibly caused by ACL denial or by missing "on delete cascade"'
			: e.originalMessage
		return new MutationConstraintViolationError([], ConstraintType.foreignKey, message, [MutationResultHint.sqlError])
	}
	if (e instanceof Database.UniqueViolationError) {
		const constraint = e.constraint && e.table ? findUniqueConstraint(schema, databaseMetadata, e.table, e.constraint) : null
		const violationDetail: string = 'detail' in e.previous ? e.previous.detail : ''
		const message = constraint
			? formatUniqueKeyValue(schema, predicateFactory, constraint, violationDetail)
				+ ` already exists in unique columns (${constraint.fields.join(', ')}) on entity ${constraint.entity.name}`
			: e.originalMessage
		const paths = constraint ? constraint.fields.map(it => [{ field: it }]) : []
		return new MutationConstraintViolationError(paths, ConstraintType.uniqueKey, message, [MutationResultHint.sqlError])
	}
	if (e instanceof Database.CheckViolationError) {
		const entity = e.table ? getEntityByTableName(schema, e.table) : undefined
		const check = entity && e.constraint ? entity.checks?.find(it => it.name === e.constraint) : undefined
		if (entity && check) {
			const message = `Check constraint "${check.name}" on entity ${entity.name} violated`
			return new MutationConstraintViolationError([], ConstraintType.check, message, [MutationResultHint.sqlError])
		}
		// a DOMAIN check (enum or custom column type) or a check created outside the schema
		logger.warn(e, { loc: 'convertError' })
		return new MutationConstraintViolationError([], ConstraintType.check, e.originalMessage, [MutationResultHint.sqlError])
	}
	if (e instanceof UniqueWhereError) {
		return new MutationInputError([], InputErrorKind.nonUniqueWhere, e.message)
	}
	if (e instanceof InvalidConditionValueError) {
		return new MutationInputError([], InputErrorKind.invalidData, e.message)
	}
	if (e instanceof Database.InvalidDataError) {
		return new MutationInputError([], InputErrorKind.invalidData, e.originalMessage, [MutationResultHint.sqlError])
	}
	if (e instanceof Database.SerializationFailureError) {
		throw e
	}
	if (e instanceof Database.TransactionAbortedError) {
		return new MutationSqlError([], e.originalMessage, [MutationResultHint.subSequentSqlError])
	}
	if (e instanceof Database.CannotCommitError) {
		logger.error(e, { loc: 'convertError' })
		return new MutationSqlError([], e.originalMessage, [MutationResultHint.sqlError])
	}
	if (e instanceof Database.QueryError) {
		logger.error(e, { loc: 'convertError' })
		const message = hasClientFacingMessage(e.code) ? e.originalMessage : 'Database query failed'
		return new MutationSqlError([], message, [MutationResultHint.sqlError])
	}
	throw e
}

// Data (22) and integrity (23) errors and project trigger exceptions (P0001) carry messages clients act on. Other
// messages (e.g. class 42) can quote internal SQL identifiers, which embed ACL predicate names.
const hasClientFacingMessage = (code: string | undefined): boolean =>
	code !== undefined && (code.startsWith('22') || code.startsWith('23') || code === 'P0001')

export const tryMutation = async (
	schema: Model.Schema,
	databaseMetadata: DatabaseMetadata,
	predicateFactory: PredicateFactory,
	cb: () => Promise<MutationResultList>,
): Promise<MutationResultList> => {
	try {
		return await cb()
	} catch (e) {
		return [convertError(schema, databaseMetadata, predicateFactory, e)]
	}
}
