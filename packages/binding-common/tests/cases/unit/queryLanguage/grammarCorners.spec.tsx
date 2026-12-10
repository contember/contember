import { describe, expect, it } from 'bun:test'
import { Environment } from '../../../../src/environment/index.js'
import { Parser, QueryLanguageError } from '../../../../src/queryLanguage/index.js'

const env = Environment.create().withVariables({
	num: 42,
	str: 'Author',
	lower: 'author',
	filter: { id: { eq: 1 } },
})

const parse = <E extends Parser.EntryPoint>(input: string, entry: E) => Parser.parseQueryLanguageExpression(input, entry, env)

describe('query language lexer', () => {
	it('prefers an identifier over a keyword it starts with', () => {
		expect(parse('[trueColor = true && nullable = null && falsey != false]', 'filter')).toEqual({
			and: [{ trueColor: { eq: true } }, { nullable: { null: true } }, { falsey: { notEq: false } }],
		})
	})

	it('accepts uppercase and underscore identifiers as field names and values', () => {
		expect(parse('[Foo = Bar && _x = _y]', 'filter')).toEqual({ and: [{ Foo: { eq: 'Bar' } }, { _x: { eq: '_y' } }] })
	})

	it('reads numbers with sign, fraction and exponent', () => {
		expect(parse('-1.5e2', 'columnValue')).toBe(-150)
		expect(parse('0', 'columnValue')).toBe(0)
		expect(parse('2E-3', 'columnValue')).toBe(0.002)
	})

	it('unescapes only the first occurrence of each escape sequence', () => {
		expect(parse(`'a\\nb\\nc'`, 'columnValue')).toBe('a\nb\\nc')
		expect(parse(`'\\u0041'`, 'columnValue')).toBe('\\u0041')
	})

	it('skips any whitespace between tokens', () => {
		expect(parse('\n\tfoo\t.\n bar  ', 'relativeSingleField')).toEqual({
			field: 'bar',
			hasOneRelationPath: [{ field: 'foo', filter: undefined, reducedBy: undefined }],
		})
	})

	it('rejects characters outside of the language', () => {
		expect(() => parse('foo @ bar', 'relativeSingleField')).toThrow(/^Failed to tokenize 'foo @ bar'/)
		expect(() => parse('názov', 'relativeSingleField')).toThrow(QueryLanguageError)
		expect(() => parse(`'unterminated`, 'columnValue')).toThrow(/^Failed to tokenize/)
	})
})

describe('query language syntax errors', () => {
	it.each(
		[
			['', 'relativeSingleField'],
			['foo.', 'relativeSingleField'],
			['foo bar', 'relativeSingleField'],
			['[a = 1', 'filter'],
			['[a = 1]]', 'filter'],
			['[a 1]', 'filter'],
			['[(a = 1]', 'filter'],
			['[a = 1 ||]', 'filter'],
			['[]', 'filter'],
			['(a = 1', 'uniqueWhere'],
			['(a = 1,)', 'uniqueWhere'],
			['(a = true)', 'uniqueWhere'],
			['author', 'qualifiedEntityList'],
			['Author', 'qualifiedFieldList'],
			['Author.name', 'qualifiedSingleEntity'],
			['a,', 'orderBy'],
			['a desc desc', 'orderBy'],
			['Page', 'taggedMap'],
			['page(Id: 1)', 'taggedMap'],
			['page(id: true)', 'taggedMap'],
			['007', 'columnValue'],
		] as const,
	)('rejects %p as %s', (input, entry) => {
		expect(() => parse(input, entry)).toThrow(`Failed to parse '${input}'`)
	})
})

describe('query language semantics', () => {
	it('binds && tighter than || and applies ! to a single group', () => {
		expect(parse('[a = 1 || b = 2 && !c = 3]', 'filter')).toEqual({
			or: [{ a: { eq: 1 } }, { and: [{ b: { eq: 2 } }, { not: { c: { eq: 3 } } }] }],
		})
		expect(parse('[!(a = 1 || b = 2)][c = 3]', 'filter')).toEqual({
			and: [{ not: { or: [{ a: { eq: 1 } }, { b: { eq: 2 } }] } }, { c: { eq: 3 } }],
		})
	})

	it('expands has-many modifiers', () => {
		expect(parse('[items:none.x = 1]', 'filter')).toEqual({ not: { items: { x: { eq: 1 } } } })
		expect(parse('[items:all.x = 1]', 'filter')).toEqual({ not: { items: { not: { x: { eq: 1 } } } } })
		expect(parse('[items:some.x = 1]', 'filter')).toEqual({ items: { x: { eq: 1 } } })
		expect(parse('[items[x = 1 || y = 2]]', 'filter')).toEqual({ items: { or: [{ x: { eq: 1 } }, { y: { eq: 2 } }] } })
		expect(() => parse('[items:any.x = 1]', 'filter')).toThrow("Unknown modifier 'any', expected 'none', 'some' or 'all'")
	})

	it('tests null only for (in)equality', () => {
		expect(parse('[a != null]', 'filter')).toEqual({ a: { null: false } })
		expect(() => parse('[a < null]', 'filter')).toThrow('The null keyword as a right hand operand can only be tested for (in)equality.')
	})

	it('resolves variables by their use', () => {
		expect(parse('[$filter && a = $num]', 'filter')).toEqual({ and: [{ id: { eq: 1 } }, { a: { eq: 42 } }] })
		expect(parse('$str', 'unconstrainedQualifiedEntityList')).toEqual({ entityName: 'Author', hasOneRelationPath: [] })
		expect(() => parse('[$num]', 'filter')).toThrow(`Invalid filter value '42'`)
		expect(() => parse('[a = $filter]', 'filter')).toThrow('A variable can resolve to a literal, string or a number, not object')
		expect(() => parse('$lower', 'unconstrainedQualifiedEntityList')).toThrow('The value of the variable $author is not a valid entity identifier.')
		expect(() => parse('[a = $missing]', 'filter')).toThrow('Undefined variable $missing.')
	})

	it('rejects a reduced or filtered relation where a field or a has-many relation is expected', () => {
		expect(() => parse('a.b[x = 1]', 'relativeSingleField')).toThrow(
			"Cannot parse 'a.b[x = 1]': the last field 'b' is being reduced or filtered, which, grammatically, makes it a relation but a single field is expected.",
		)
		expect(() => parse('a.b(id = 1)', 'relativeEntityList')).toThrow(
			"Cannot parse 'a.b(id = 1)': the last field 'b' is being reduced, which, grammatically, makes it a has-one relation but a has-many relation is expected.",
		)
	})

	it('validates order directions', () => {
		expect(parse('a.b desc, c ascNullsFirst, d', 'orderBy')).toEqual([{ a: { b: 'desc' } }, { c: 'ascNullsFirst' }, { d: 'asc' }])
		expect(() => parse('a up', 'orderBy')).toThrow("The only valid order directions are 'asc', 'desc', 'ascNullsFirst' and 'descNullsLast'.")
	})

	it('keeps a tagged map variable as its source without whitespace', () => {
		expect(parse(`edit/user(id: $ a ( id = 1 ) . b, title: 'x', n: -2)`, 'taggedMap')).toEqual({
			name: 'edit/user',
			entries: [
				{ key: 'id', value: { type: 'variable', value: 'a(id=1).b' } },
				{ key: 'title', value: { type: 'literal', value: 'x' } },
				{ key: 'n', value: { type: 'literal', value: -2 } },
			],
		})
	})
})
