import { WorkloadIdentity } from '../../type/index.js'
import { MAX_CONDITIONS, MAX_IN_VALUES, VERIFIED_CLAIMS } from './trustPolicy.js'

export interface ConditionError {
	readonly index: number | null
	readonly message: string
}

export type ParseConditionsResult =
	| { readonly ok: true; readonly conditions: readonly WorkloadIdentity.Condition[] }
	| { readonly ok: false; readonly errors: readonly ConditionError[] }

const OPERATORS = ['equals', 'in', 'startsWith', 'arrayContains'] as const

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

const parseTarget = (value: Record<string, unknown>): WorkloadIdentity.ConditionTarget | string => {
	const hasClaim = 'claim' in value
	const hasPath = 'path' in value
	if (hasClaim === hasPath) {
		return 'exactly one of `claim` or `path` is required'
	}
	if (hasClaim) {
		return typeof value.claim === 'string' && value.claim !== '' ? { claim: value.claim } : '`claim` must be a non-empty string'
	}
	const path = value.path
	if (!Array.isArray(path) || path.length === 0 || !path.every((it): it is string => typeof it === 'string' && it !== '')) {
		return '`path` must be a non-empty array of non-empty strings'
	}
	return { path }
}

const parseOperator = (value: Record<string, unknown>): WorkloadIdentity.ConditionOperator | string => {
	const present = OPERATORS.filter(it => it in value)
	if (present.length !== 1) {
		return 'exactly one operator of `equals`, `in`, `startsWith`, `arrayContains` is required'
	}
	const [operator] = present
	switch (operator) {
		case 'equals': {
			const operand = value.equals
			if (operand === '') {
				return '`equals` must not be an empty string'
			}
			return typeof operand === 'string' || typeof operand === 'number' || typeof operand === 'boolean'
				? { equals: operand }
				: '`equals` must be a string, a number or a boolean'
		}
		case 'in': {
			const operand = value.in
			if (!Array.isArray(operand) || operand.length === 0 || operand.length > MAX_IN_VALUES) {
				return `\`in\` must be an array of 1 to ${MAX_IN_VALUES} values`
			}
			const values: (string | number)[] = []
			for (const it of operand) {
				if (typeof it !== 'string' && typeof it !== 'number') {
					return '`in` values must be strings or numbers'
				}
				if (it === '') {
					return '`in` values must not be empty strings'
				}
				values.push(it)
			}
			return { in: values }
		}
		case 'startsWith':
			return typeof value.startsWith === 'string' && value.startsWith !== ''
				? { startsWith: value.startsWith }
				: '`startsWith` must be a non-empty string'
		case 'arrayContains':
			return typeof value.arrayContains === 'string' && value.arrayContains !== ''
				? { arrayContains: value.arrayContains }
				: '`arrayContains` must be a non-empty string'
	}
}

/** Parses the untrusted condition list structurally; the anchor rule is {@link validateConditions}. */
export const parseConditions = (input: unknown): ParseConditionsResult => {
	if (!Array.isArray(input) || input.length === 0 || input.length > MAX_CONDITIONS) {
		return { ok: false, errors: [{ index: null, message: `\`conditions\` must be an array of 1 to ${MAX_CONDITIONS} conditions` }] }
	}
	const errors: ConditionError[] = []
	const conditions: WorkloadIdentity.Condition[] = []
	input.forEach((item: unknown, index) => {
		if (!isRecord(item)) {
			errors.push({ index, message: 'a condition must be an object' })
			return
		}
		const extra = Object.keys(item).filter(it => it !== 'claim' && it !== 'path' && !OPERATORS.some(operator => operator === it))
		if (extra.length > 0) {
			errors.push({ index, message: `unknown properties: ${extra.join(', ')}` })
			return
		}
		const target = parseTarget(item)
		const operator = parseOperator(item)
		if (typeof target === 'string' || typeof operator === 'string') {
			errors.push(...[target, operator].filter((it): it is string => typeof it === 'string').map(message => ({ index, message })))
			return
		}
		conditions.push({ ...target, ...operator })
	})
	return errors.length > 0 ? { ok: false, errors } : { ok: true, conditions }
}

const topLevelClaim = (condition: WorkloadIdentity.ConditionTarget): string | undefined =>
	'claim' in condition ? condition.claim : condition.path.length === 1 ? condition.path[0] : undefined

const rootClaim = (condition: WorkloadIdentity.ConditionTarget): string => 'claim' in condition ? condition.claim : condition.path[0]

/**
 * No condition on a claim verification already checks, and at least one exact (`equals` / `in`) condition on an
 * anchor claim, so the trust admits named principals of its issuer and never all of them. Which claims name a
 * principal is the trust's own declaration (`anchorClaims`, `sub` by default); core cannot know an issuer's semantics.
 */
export const validateConditions = (
	conditions: readonly WorkloadIdentity.Condition[],
	anchorClaims: readonly string[],
): readonly ConditionError[] => {
	const errors: ConditionError[] = []
	conditions.forEach((condition, index) => {
		const claim = rootClaim(condition)
		if (VERIFIED_CLAIMS.includes(claim)) {
			errors.push({ index, message: `\`${claim}\` is checked by token verification itself; a condition on it selects no principal` })
		}
	})
	const anchored = conditions.some(it => {
		const claim = topLevelClaim(it)
		// a boolean names no principal, it only splits the issuer's principals in two
		return claim !== undefined && anchorClaims.includes(claim) && (('equals' in it && typeof it.equals !== 'boolean') || 'in' in it)
	})
	if (!anchored) {
		const names = anchorClaims.map(it => `\`${it}\``).join(' or ')
		errors.push({ index: null, message: `a condition on the anchor claim ${names} with a string or number \`equals\`, or \`in\`, is required` })
	}
	return errors
}

export const readClaim = (claims: Readonly<Record<string, unknown>>, target: WorkloadIdentity.ConditionTarget): unknown => {
	if ('claim' in target) {
		return Object.prototype.hasOwnProperty.call(claims, target.claim) ? claims[target.claim] : undefined
	}
	let current: unknown = claims
	for (const segment of target.path) {
		if (!isRecord(current) || !Object.prototype.hasOwnProperty.call(current, segment)) {
			return undefined
		}
		current = current[segment]
	}
	return current
}

/** Strict-typed: a type mismatch between operator and claim value is a non-match, never a coercion. */
export const conditionMatches = (condition: WorkloadIdentity.Condition, value: unknown): boolean => {
	if ('equals' in condition) {
		return typeof value === typeof condition.equals && value === condition.equals
	}
	if ('in' in condition) {
		return (typeof value === 'string' || typeof value === 'number') && condition.in.some(it => typeof it === typeof value && it === value)
	}
	if ('startsWith' in condition) {
		return typeof value === 'string' && value.startsWith(condition.startsWith)
	}
	return Array.isArray(value) && value.some(it => typeof it === 'string' && it === condition.arrayContains)
}

/** Index of the first condition the verified claims fail, or `null` when all match. */
export const findFailingCondition = (
	conditions: readonly WorkloadIdentity.Condition[],
	claims: Readonly<Record<string, unknown>>,
): { readonly index: number; readonly actualValue: unknown } | null => {
	for (const [index, condition] of conditions.entries()) {
		const value = readClaim(claims, condition)
		if (!conditionMatches(condition, value)) {
			return { index, actualValue: value }
		}
	}
	return null
}
