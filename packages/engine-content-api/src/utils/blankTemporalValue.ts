import { Model } from '@contember/schema'

const TEMPORAL_TYPES: ReadonlySet<Model.ColumnType> = new Set([Model.ColumnType.DateTime, Model.ColumnType.Date])

const isBlankString = (value: unknown): boolean => typeof value === 'string' && value.trim() === ''

/**
 * True for a blank string (or a list containing one) given for a DateTime or Date column. PostgreSQL refuses it with
 * an error that does not name the field, so it is refused before the query is built.
 */
export const isBlankTemporalValue = (column: Pick<Model.AnyColumn, 'type'>, value: unknown): boolean =>
	TEMPORAL_TYPES.has(column.type) && (Array.isArray(value) ? value.some(isBlankString) : isBlankString(value))

export const blankTemporalValueMessage = (column: Pick<Model.AnyColumn, 'type'>): string => `${column.type} value must not be empty`
