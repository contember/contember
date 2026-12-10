import { QueryLanguageError } from './QueryLanguageError.js'
import { TokenRegExps } from './tokenList.js'

export type TokenKind =
	| 'True'
	| 'False'
	| 'Null'
	| 'EntityIdentifier'
	| 'Identifier'
	| 'DollarSign'
	| 'Dot'
	| 'Comma'
	| 'Colon'
	| 'Slash'
	| 'StringLiteral'
	| 'NumberLiteral'
	| 'LeftParenthesis'
	| 'RightParenthesis'
	| 'LeftBracket'
	| 'RightBracket'
	| 'NotEquals'
	| 'Equals'
	| 'Not'
	| 'GreaterEqual'
	| 'GreaterThan'
	| 'LowerEqual'
	| 'LowerThan'
	| 'And'
	| 'Or'

export interface Token {
	kind: TokenKind
	image: string
	offset: number
}

interface TokenDefinition {
	kind: TokenKind | undefined
	pattern: RegExp
	/** A keyword yields to an identifier when the identifier matches a longer image (`trueColor`). */
	yieldsToIdentifier?: true
}

const sticky = (pattern: RegExp): RegExp => new RegExp(pattern.source, 'y')

const identifierPattern = sticky(TokenRegExps.identifier)

// Order matters: at each offset the first matching definition wins.
const definitions: TokenDefinition[] = [
	{ kind: undefined, pattern: /\s+/y },
	{ kind: 'True', pattern: /true/y, yieldsToIdentifier: true },
	{ kind: 'False', pattern: /false/y, yieldsToIdentifier: true },
	{ kind: 'Null', pattern: /null/y, yieldsToIdentifier: true },
	{ kind: 'EntityIdentifier', pattern: sticky(TokenRegExps.entityIdentifier) },
	{ kind: 'Identifier', pattern: identifierPattern },
	{ kind: 'DollarSign', pattern: /\$/y },
	{ kind: 'Dot', pattern: /\./y },
	{ kind: 'Comma', pattern: /,/y },
	{ kind: 'Colon', pattern: /:/y },
	{ kind: 'Slash', pattern: /\//y },
	{
		kind: 'StringLiteral',
		// `(:?` is a historical typo for `(?:`; kept so that existing expressions keep lexing the same way.
		pattern: /'(:?[^\\']|\\(:?[bfnrtv"'\\/]|u[0-9a-fA-F]{4}))*'|"(:?[^\\"]|\\(:?[bfnrtv"'\\/]|u[0-9a-fA-F]{4}))*"/y,
	},
	{ kind: 'NumberLiteral', pattern: /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y },
	{ kind: 'LeftParenthesis', pattern: /\(/y },
	{ kind: 'RightParenthesis', pattern: /\)/y },
	{ kind: 'LeftBracket', pattern: /\[/y },
	{ kind: 'RightBracket', pattern: /]/y },
	{ kind: 'NotEquals', pattern: /!=/y },
	{ kind: 'Equals', pattern: /=/y },
	{ kind: 'Not', pattern: /!/y },
	{ kind: 'GreaterEqual', pattern: />=/y },
	{ kind: 'GreaterThan', pattern: />/y },
	{ kind: 'LowerEqual', pattern: /<=/y },
	{ kind: 'LowerThan', pattern: /</y },
	{ kind: 'And', pattern: /&&/y },
	{ kind: 'Or', pattern: /\|\|/y },
]

const matchAt = (pattern: RegExp, input: string, offset: number): string | undefined => {
	pattern.lastIndex = offset
	return pattern.exec(input)?.[0]
}

export const tokenize = (input: string): Token[] => {
	const tokens: Token[] = []
	let offset = 0

	nextToken: while (offset < input.length) {
		for (const definition of definitions) {
			const image = matchAt(definition.pattern, input, offset)
			if (image === undefined) {
				continue
			}
			let kind = definition.kind
			let tokenImage = image
			if (definition.yieldsToIdentifier) {
				const identifierImage = matchAt(identifierPattern, input, offset)
				if (identifierImage !== undefined && identifierImage.length > image.length) {
					kind = 'Identifier'
					tokenImage = identifierImage
				}
			}
			if (kind !== undefined) {
				tokens.push({ kind, image: tokenImage, offset })
			}
			offset += tokenImage.length
			continue nextToken
		}
		throw new QueryLanguageError(`Failed to tokenize '${input}'.\n\nUnexpected character '${input[offset]}' at offset ${offset}.`)
	}

	return tokens
}
