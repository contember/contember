import { ASTNode, GraphQLError, GraphQLScalarType, Kind } from 'graphql'

const parseDate = (value: string, node?: ASTNode): Date => {
	const date = new Date(value)
	// An Invalid Date would otherwise reach SQL as "0NaN-NaN-NaN…" and fail there as a database error.
	if (Number.isNaN(date.getTime())) {
		throw new GraphQLError(`DateTime cannot represent an invalid date: ${JSON.stringify(value)}`, { nodes: node })
	}
	return date
}

export const DateTimeType = new GraphQLScalarType<Date | null, string | null>({
	name: 'DateTime',
	description: 'DateTime custom scalar type',
	serialize(value) {
		return value instanceof Date ? value.toISOString() : null
	},
	parseValue(value) {
		if (typeof value !== 'string') {
			throw new GraphQLError('DateTime cannot represent a non string value')
		}
		return parseDate(value)
	},
	parseLiteral(ast) {
		if (ast.kind !== Kind.STRING) {
			throw new GraphQLError('DateTime cannot represent a non string value', { nodes: ast })
		}
		return parseDate(ast.value, ast)
	},
})
