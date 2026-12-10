import { Input, Writable } from '@contember/client'
import { Environment } from '../environment/index.js'
import type { EntityName, FieldName, Filter, OrderBy, UniqueWhere } from '../treeParameters/index.js'
import type {
	ParsedHasManyRelation,
	ParsedHasOneRelation,
	ParsedQualifiedEntityList,
	ParsedQualifiedFieldList,
	ParsedQualifiedSingleEntity,
	ParsedRelativeEntityList,
	ParsedRelativeSingleEntity,
	ParsedRelativeSingleField,
	ParsedTaggedMap,
	ParsedTaggedMapEntry,
	ParsedTaggedMapLiteralValue,
	ParsedTaggedMapVariableValue,
	ParsedUnconstrainedQualifiedEntityList,
	ParsedUnconstrainedQualifiedSingleEntity,
} from './ParserResults.js'
import { CacheStore } from './CacheStore.js'
import { QueryLanguageError } from './QueryLanguageError.js'
import { Token, tokenize, TokenKind } from './Lexer.js'
import { TokenRegExps } from './tokenList.js'
import { BindingError } from '../BindingError.js'

class QuerySyntaxError extends QueryLanguageError {}

const identifierStart: readonly TokenKind[] = ['Identifier', 'EntityIdentifier']
const primaryValueStart: readonly TokenKind[] = ['StringLiteral', 'NumberLiteral', 'Identifier', 'EntityIdentifier', 'DollarSign']
const filterAtomStart: readonly TokenKind[] = ['DollarSign', 'Identifier', 'EntityIdentifier']
const negationStart: readonly TokenKind[] = ['Not', 'LeftParenthesis', ...filterAtomStart]

// Where has no runtime schema, so an object variable in a filter position is trusted to be a filter.
// null passes through unchanged, as it always has.
const isFilterVariable = (value: unknown): value is Filter => typeof value === 'object'

const conditionOperators: { [K in TokenKind]?: Parser.AST.ConditionOperator } = {
	Equals: 'eq',
	NotEquals: 'notEq',
	LowerThan: 'lt',
	LowerEqual: 'lte',
	GreaterThan: 'gt',
	GreaterEqual: 'gte',
}

/**
 * A recursive-descent parser with a single token of lookahead. Every rule decides on the next token only,
 * and semantic checks run as soon as their rule has the data, so errors surface in input order.
 *
 * TODO:
 * 	- collections (objects & lists)
 * 	- collection operators (e.g. 'in', 'notIn', etc.)
 * 	- filtering toOne
 */
class Parser {
	private static cacheStore: CacheStore = new CacheStore()

	private position = 0

	private constructor(
		private readonly rawInput: string,
		private readonly tokens: Token[],
		private readonly environment: Environment,
	) {}

	public static parseQueryLanguageExpression<E extends Parser.EntryPoint>(
		input: string,
		entry: E,
		environment: Environment,
	): Parser.ParserResult[E] {
		const cached = this.cacheStore.get(environment, entry, input)

		if (cached !== undefined) {
			return cached
		}

		const parser = new Parser(input, tokenize(input), environment)
		let expression: Parser.ParserResult[keyof Parser.ParserResult]

		try {
			expression = parser.parseEntry(entry)
			const redundant = parser.peek()
			if (redundant !== undefined) {
				throw new QuerySyntaxError(`Redundant input, expecting EOF but found: ${redundant.image}`)
			}
		} catch (e) {
			if (e instanceof QuerySyntaxError) {
				throw new QueryLanguageError(`Failed to parse '${input}'.\n\n${e.message}`)
			}
			throw e
		}

		this.cacheStore.set(environment, entry, input, expression as Parser.ParserResult[E])

		return expression as Parser.ParserResult[E]
	}

	private parseEntry(entry: Parser.EntryPoint): Parser.ParserResult[keyof Parser.ParserResult] {
		switch (entry) {
			case 'relativeSingleField':
				return this.relativeSingleField()
			case 'relativeSingleEntity':
				return this.relativeSingleEntity()
			case 'relativeEntityList':
				return this.relativeEntityList()
			case 'qualifiedEntityList':
				return this.qualifiedEntityList()
			case 'qualifiedFieldList':
				return this.qualifiedFieldList()
			case 'qualifiedSingleEntity':
				return this.qualifiedSingleEntity()
			case 'unconstrainedQualifiedEntityList':
				return this.unconstrainedQualifiedEntityList()
			case 'unconstrainedQualifiedSingleEntity':
				return this.unconstrainedQualifiedSingleEntity()
			case 'uniqueWhere':
				return this.uniqueWhere()
			case 'filter':
				return this.nonUniqueWhere()
			case 'orderBy':
				return this.orderBy()
			case 'taggedMap':
				return this.taggedMap()
			case 'columnValue':
				return this.columnValue()
			default:
				throw new QueryLanguageError(`Not implemented entry point '${entry}'`)
		}
	}

	private peek(): Token | undefined {
		return this.tokens[this.position]
	}

	private isNext(...kinds: readonly TokenKind[]): boolean {
		const next = this.tokens[this.position]
		return next !== undefined && kinds.includes(next.kind)
	}

	private consumeIf(kind: TokenKind): boolean {
		if (!this.isNext(kind)) {
			return false
		}
		this.position++
		return true
	}

	private consume(kind: TokenKind): Token {
		const next = this.tokens[this.position]
		if (next === undefined || next.kind !== kind) {
			throw this.unexpected(kind)
		}
		this.position++
		return next
	}

	private unexpected(expected: string): QuerySyntaxError {
		const next = this.tokens[this.position]
		const found = next === undefined ? 'end of input' : `'${next.image}' at offset ${next.offset}`
		return new QuerySyntaxError(`Expecting ${expected} but found ${found}.`)
	}

	private qualifiedEntityList(): ParsedQualifiedEntityList {
		const entityName = this.entityIdentifier()
		const filter = this.isNext('LeftBracket') ? this.nonUniqueWhere() : undefined
		const hasOneRelationPath = this.optionalDotRelativeSingleEntity()

		return {
			entityName,
			filter,
			hasOneRelationPath,
		}
	}

	private qualifiedFieldList(): ParsedQualifiedFieldList {
		const entityName = this.entityIdentifier()
		const filter = this.isNext('LeftBracket') ? this.nonUniqueWhere() : undefined

		this.consume('Dot')

		const { hasOneRelationPath, field } = this.relativeSingleField()

		return {
			entityName,
			field,
			filter,
			hasOneRelationPath,
		}
	}

	private qualifiedSingleEntity(): ParsedQualifiedSingleEntity {
		const entityName = this.entityIdentifier()

		// TODO this will probably go away once we support singleton entities
		const where = this.uniqueWhere()
		const filter = this.isNext('LeftBracket') ? this.nonUniqueWhere() : undefined
		const hasOneRelationPath = this.optionalDotRelativeSingleEntity()

		return {
			entityName,
			where,
			hasOneRelationPath,
			filter,
		}
	}

	private unconstrainedQualifiedEntityList(): ParsedUnconstrainedQualifiedEntityList {
		const entityName = this.entityIdentifier()
		const hasOneRelationPath = this.optionalDotRelativeSingleEntity()

		return {
			entityName,
			hasOneRelationPath,
		}
	}

	private unconstrainedQualifiedSingleEntity(): ParsedUnconstrainedQualifiedSingleEntity {
		const entityName = this.entityIdentifier()
		const hasOneRelationPath = this.optionalDotRelativeSingleEntity()

		return {
			entityName,
			hasOneRelationPath,
		}
	}

	private optionalDotRelativeSingleEntity(): ParsedHasOneRelation[] {
		if (!this.consumeIf('Dot')) {
			return []
		}
		return this.relativeSingleEntity().hasOneRelationPath
	}

	private relativeSingleField(): ParsedRelativeSingleField {
		const { hasOneRelationPath } = this.relativeSingleEntity()
		const last = hasOneRelationPath.pop()!

		if (last.reducedBy !== undefined || last.filter !== undefined) {
			throw new QueryLanguageError(
				`Cannot parse '${this.rawInput}': the last field '${last.field}' is being reduced or filtered, which, grammatically, makes it a relation but a single field is expected.`,
			)
		}

		return {
			hasOneRelationPath,
			field: last.field,
		}
	}

	private relativeSingleEntity(): ParsedRelativeSingleEntity {
		const hasOneRelationPath: ParsedHasOneRelation[] = [this.hasOneRelation()]

		while (this.consumeIf('Dot')) {
			hasOneRelationPath.push(this.hasOneRelation())
		}

		return {
			hasOneRelationPath,
		}
	}

	private relativeEntityList(): ParsedRelativeEntityList {
		const { hasOneRelationPath } = this.relativeSingleEntity()
		const last = hasOneRelationPath.pop()!

		if (last.reducedBy !== undefined) {
			throw new QueryLanguageError(
				`Cannot parse '${this.rawInput}': the last field '${last.field}' is being reduced, which, grammatically, makes it a has-one relation but a has-many relation is expected.`,
			)
		}

		const hasManyRelation: ParsedHasManyRelation = {
			field: last.field,
			filter: last.filter,
		}

		return {
			hasOneRelationPath,
			hasManyRelation,
		}
	}

	private hasOneRelation(): ParsedHasOneRelation {
		const fieldName = this.fieldIdentifier()
		const reducedBy = this.isNext('LeftParenthesis') ? this.uniqueWhere() : undefined
		const filter = this.isNext('LeftBracket') ? this.nonUniqueWhere() : undefined

		return {
			field: fieldName,
			filter,
			reducedBy,
		}
	}

	private nonUniqueWhere(): Filter {
		const cnfWhere: Filter[] = []

		do {
			this.consume('LeftBracket')
			cnfWhere.push(this.disjunction())
			this.consume('RightBracket')
		} while (this.isNext('LeftBracket'))

		if (cnfWhere.length === 1) {
			return cnfWhere[0]
		}
		return {
			and: cnfWhere,
		}
	}

	private disjunction(): Filter {
		const conjunctions: Filter[] = [this.conjunction()]

		while (this.consumeIf('Or')) {
			conjunctions.push(this.conjunction())
		}
		if (conjunctions.length === 1) {
			return conjunctions[0]
		}
		return {
			or: conjunctions,
		}
	}

	private conjunction(): Filter {
		const negations: Filter[] = [this.negation()]

		while (this.consumeIf('And')) {
			negations.push(this.negation())
		}
		if (negations.length === 1) {
			return negations[0]
		}
		return {
			and: negations,
		}
	}

	private negation(): Filter {
		if (!this.isNext(...negationStart)) {
			throw this.unexpected('a filter')
		}
		if (this.consumeIf('Not')) {
			return {
				not: this.filterGroup(),
			}
		}
		return this.filterGroup()
	}

	private filterGroup(): Filter {
		if (this.consumeIf('LeftParenthesis')) {
			const subFilter = this.disjunction()
			this.consume('RightParenthesis')
			return subFilter
		}
		return this.filterAtom()
	}

	private filterAtom(): Filter {
		if (this.isNext('DollarSign')) {
			const variable = this.variable()
			if (!isFilterVariable(variable)) {
				throw new QueryLanguageError(`Invalid filter value '${JSON.stringify(variable)}'`)
			}
			return variable
		}
		if (this.isNext(...identifierStart)) {
			return this.fieldWhere()
		}
		throw this.unexpected('a filter')
	}

	private fieldWhere(): Parser.AST.FieldWhere {
		const fields: { name: FieldName; modifier?: string }[] = [this.fieldIdentifierWithOptionalModifier()]

		while (this.consumeIf('Dot')) {
			fields.push(this.fieldIdentifierWithOptionalModifier())
		}

		let value: Parser.AST.Condition | Filter
		if (this.isNext('LeftBracket')) {
			value = this.nonUniqueWhere()
		} else {
			value = this.condition()
		}

		for (let i = fields.length - 1; i >= 0; i--) {
			const field = fields[i]
			if (field.modifier === 'none') {
				value = {
					not: {
						[field.name]: value,
					},
				}
			} else if (field.modifier === 'all') {
				value = {
					not: {
						[field.name]: { not: value },
					},
				}
			} else if (!field.modifier || field.modifier === 'some') {
				value = {
					[field.name]: value,
				}
			} else {
				throw new QueryLanguageError(`Unknown modifier '${field.modifier}', expected 'none', 'some' or 'all'`)
			}
		}
		return value as Parser.AST.FieldWhere
	}

	private condition(): Parser.AST.Condition {
		const operator = this.conditionOperator()
		const columnValue = this.columnValue()
		const condition: Writable<Parser.AST.Condition> = {}

		if (columnValue === null) {
			if (operator === 'eq') {
				condition.null = true
			} else if (operator === 'notEq') {
				condition.null = false
			} else {
				throw new QueryLanguageError(`The null keyword as a right hand operand can only be tested for (in)equality.`)
			}
			return condition
		}
		condition[operator] = columnValue

		return condition
	}

	private conditionOperator(): Parser.AST.ConditionOperator {
		const next = this.peek()
		const operator = next === undefined ? undefined : conditionOperators[next.kind]
		if (operator === undefined) {
			throw this.unexpected('a comparison operator')
		}
		this.position++
		return operator
	}

	private columnValue(): Parser.AST.ColumnValue {
		if (this.consumeIf('Null')) {
			return null
		}
		if (this.consumeIf('True')) {
			return true
		}
		if (this.consumeIf('False')) {
			return false
		}
		return this.primaryValue()
	}

	private uniqueWhere(): UniqueWhere {
		const where: Writable<UniqueWhere> = {}

		this.consume('LeftParenthesis')
		do {
			const nestedFields: string[] = [this.fieldIdentifier()]
			while (this.consumeIf('Dot')) {
				nestedFields.push(this.fieldIdentifier())
			}
			this.consume('Equals')
			const primaryValue = this.primaryValue()

			let nestedWhere = where
			for (let i = 0, len = nestedFields.length; i < len; i++) {
				const nestedField = nestedFields[i]

				const isLast = len - 1 === i

				if (isLast) {
					if (nestedField in nestedWhere) {
						throw new QueryLanguageError(`Duplicate '${nestedFields.slice(0, i + 1).join('.')}' field`)
					}

					nestedWhere[nestedField] = primaryValue
				} else {
					if (nestedField in nestedWhere) {
						const existingWhere = nestedWhere[nestedField]

						if (typeof existingWhere === 'object') {
							nestedWhere = existingWhere
						} else {
							throw new QueryLanguageError(
								`Malformed expression: cannot simultaneously treat the '${
									nestedFields
										.slice(0, i + 1)
										.join('.')
								}' ` + `field as a scalar as well as a relation.`,
							)
						}
					} else {
						const newWhere = {}
						nestedWhere[nestedField] = newWhere
						nestedWhere = newWhere
					}
				}
			}
		} while (this.consumeIf('Comma'))
		this.consume('RightParenthesis')

		return where
	}

	private orderBy(): Input.OrderBy<`${Input.OrderDirection}`>[] {
		const order: Input.OrderBy<`${Input.OrderDirection}`>[] = []

		do {
			const fieldNames: FieldName[] = [this.fieldIdentifier()]
			while (this.consumeIf('Dot')) {
				fieldNames.push(this.fieldIdentifier())
			}
			const literal = this.isNext(...identifierStart) ? this.identifier() : undefined

			let orderDirection: `${Input.OrderDirection}`
			if (literal) {
				if (literal !== 'asc' && literal !== 'desc' && literal !== 'ascNullsFirst' && literal !== 'descNullsLast') {
					throw new QueryLanguageError(`The only valid order directions are 'asc', 'desc', 'ascNullsFirst' and 'descNullsLast'.`)
				}
				orderDirection = literal
			} else {
				orderDirection = 'asc'
			}
			let orderBy: Input.FieldOrderBy<`${Input.OrderDirection}`> = orderDirection

			for (let i = fieldNames.length - 1; i >= 0; i--) {
				orderBy = { [fieldNames[i]]: orderBy }
			}
			order.push(orderBy as Input.OrderBy<`${Input.OrderDirection}`>)
		} while (this.consumeIf('Comma'))

		return order
	}

	private taggedMap(): ParsedTaggedMap {
		const name = this.pageName()
		return {
			name,
			entries: this.isNext('LeftParenthesis') ? this.taggedMapEntries() : [],
		}
	}

	private taggedMapEntries(): ParsedTaggedMapEntry[] {
		this.consume('LeftParenthesis')
		const entries: ParsedTaggedMapEntry[] = []
		do {
			entries.push(this.taggedMapEntry())
		} while (this.consumeIf('Comma'))
		this.consume('RightParenthesis')

		return entries
	}

	private taggedMapEntry(): ParsedTaggedMapEntry {
		const variableName = this.consume('Identifier').image
		this.consume('Colon')
		let value: ParsedTaggedMapLiteralValue | ParsedTaggedMapVariableValue
		if (this.isNext('StringLiteral', 'NumberLiteral')) {
			value = this.taggedMapLiteralValue()
		} else if (this.isNext('DollarSign')) {
			value = this.taggedMapVariableValue()
		} else {
			throw this.unexpected('a string, a number or a variable')
		}

		return {
			key: variableName,
			value,
		}
	}

	private taggedMapLiteralValue(): ParsedTaggedMapLiteralValue {
		return {
			type: 'literal',
			value: this.isNext('StringLiteral') ? this.string() : this.number(),
		}
	}

	private taggedMapVariableValue(): ParsedTaggedMapVariableValue {
		this.consume('DollarSign')
		const start = this.position
		this.relativeSingleField()
		const field = this.tokens.slice(start, this.position).map(it => it.image).join('')

		return {
			type: 'variable',
			value: field,
		}
	}

	private primaryValue(): Input.PrimaryValue {
		if (this.isNext('StringLiteral')) {
			return this.string()
		}
		if (this.isNext('NumberLiteral')) {
			return this.number()
		}
		if (this.isNext(...identifierStart)) {
			return this.identifier()
		}
		if (this.isNext('DollarSign')) {
			const variableValue = this.variable()
			if (typeof variableValue === 'string' || typeof variableValue === 'number') {
				return variableValue
			}
			throw new QueryLanguageError(
				`A variable can resolve to a literal, string or a number, not ${typeof variableValue}`,
			)
		}
		throw this.unexpected(`a value`)
	}

	private fieldIdentifierWithOptionalModifier(): { name: FieldName; modifier?: string } {
		const fieldIdentifier = this.fieldIdentifier()
		let modifier: string | undefined
		if (this.consumeIf('Colon')) {
			modifier = this.identifier()
		}
		return { name: fieldIdentifier, modifier }
	}

	private fieldIdentifier(): FieldName {
		return this.identifier()
	}

	private identifier(): string {
		// Accepting an EntityIdentifier is a temporary hack to allow for literals that start with an uppercase letter… 🙈
		if (this.isNext(...identifierStart)) {
			return this.tokens[this.position++].image
		}
		throw this.unexpected('an identifier')
	}

	private pageName(): string {
		const parts: string[] = [this.consume('Identifier').image]

		while (this.consumeIf('Slash')) {
			parts.push(this.consume('Identifier').image)
		}

		return parts.join('/')
	}

	private entityIdentifier(): EntityName {
		if (this.isNext('EntityIdentifier')) {
			return this.consume('EntityIdentifier').image
		}
		if (this.isNext('DollarSign')) {
			const variable = this.variable()
			if (!(typeof variable === 'string') || !TokenRegExps.entityIdentifier.test(variable)) {
				throw new QueryLanguageError(`The value of the variable $${variable} is not a valid entity identifier.`)
			}
			return variable
		}
		throw this.unexpected('an entity name')
	}

	private string(): string {
		const image = this.consume('StringLiteral').image
		// Only the first occurrence of each escape is unescaped; existing expressions rely on this behaviour.
		return image
			.substring(1, image.length - 1)
			.replace("\\'", "'")
			.replace(`\\"`, `"`)
			.replace('\\b', '\b')
			.replace('\\f', '\f')
			.replace('\\n', '\n')
			.replace('\\r', '\r')
			.replace('\\t', '\t')
			.replace('\\v', '\v')
	}

	private number(): number {
		return parseFloat(this.consume('NumberLiteral').image)
	}

	private variable(): Environment.ResolvedValue {
		this.consume('DollarSign')
		const variableName = this.consume('Identifier').image

		if (import.meta.env.DEV && variableName === 'rootWhereAsFilter') {
			console.warn('$rootWhereAsFilter is deprecated, use $rootFilter')
		}
		switch (variableName) {
			case 'rootWhereAsFilter':
			case 'rootFilter':
				return this.environment.getSubTree().filter
		}

		if (this.environment.hasVariable(variableName)) {
			return this.environment.getVariable(variableName)
		}
		if (this.environment.hasParameter(variableName)) {
			return this.environment.getParameter(variableName)
		}
		if (this.environment.hasDimension(variableName)) {
			const dimensionValue = this.environment.getDimension(variableName)
			if (dimensionValue.length > 1) {
				throw new BindingError(
					`The variable $${variableName} resolved to a dimension which exists but contains ${dimensionValue.length} values. It has to contain exactly one. `
						+ `Perhaps you forgot to set the 'maxItems' prop of your DimensionsSwitcher?`,
				)
			}
			return dimensionValue[0]
		}

		throw new QueryLanguageError(`Undefined variable $${variableName}.`)
	}
}

namespace Parser {
	export namespace AST {
		export type FieldWhere = Input.FieldWhere<Condition>

		export type ColumnValue = Input.ColumnValue

		export type Condition = Input.Condition<ColumnValue>

		export type ConditionOperator = keyof Pick<Condition, 'eq' | 'notEq' | 'lt' | 'lte' | 'gt' | 'gte'>
	}

	export interface ParserResult {
		qualifiedEntityList: ParsedQualifiedEntityList // E.g. Author[age < 123].son.sisters(name = 'Jane')
		qualifiedFieldList: ParsedQualifiedFieldList // E.g. Author[age < 123].son.sister.name
		qualifiedSingleEntity: ParsedQualifiedSingleEntity // E.g. Author(id = 123).son.sister
		unconstrainedQualifiedEntityList: ParsedUnconstrainedQualifiedEntityList // E.g. Author.son.sister
		unconstrainedQualifiedSingleEntity: ParsedUnconstrainedQualifiedSingleEntity // E.g. Author.son.sister
		relativeSingleField: ParsedRelativeSingleField // E.g. authors(id = 123).person.name
		relativeSingleEntity: ParsedRelativeSingleEntity // E.g. localesByLocale(locale.slug = en)
		relativeEntityList: ParsedRelativeEntityList // E.g. genres(slug = 'sciFi').authors[age < 123]
		uniqueWhere: UniqueWhere // E.g. (author.mother.id = 123)
		filter: Filter // E.g. [author.son.age < 123]
		orderBy: OrderBy // E.g. items.order asc, items.content.name asc
		taggedMap: ParsedTaggedMap // E.g editUser(id: $entity.id, foo: 'bar')
		columnValue: AST.ColumnValue
	}

	export type EntryPoint = keyof ParserResult
}

export { Parser }
