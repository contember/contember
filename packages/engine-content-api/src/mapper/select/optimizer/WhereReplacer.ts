import { Input, Writable } from '@contember/schema'
import deepEqual from 'fast-deep-equal'
import { FIELD_GUARD_KEY, NOTHING_HIDDEN_KEY, READ_GUARD_KEY } from '../../../acl/PredicatesInjector'

/** Replaces every part of `subject` equal to `find`, a condition known to be TRUE (or FALSE) on the row, following `and`, `or` and `not`. */
export const replaceWhere = (subject: Input.OptionalWhere, find: Input.OptionalWhere, replace: Input.OptionalWhere): Input.OptionalWhere =>
	hasEmptyPart(find) ? subject : replaceInWhere(subject, find, replace)

/**
 * Replaces `sibling`, another operand of the `and` / `or` that contains `operand`, by TRUE / FALSE.
 * The sibling may also be NULL. The whole keeps its value then as well, but only when no `not` turns the replacement around.
 */
export const replaceSibling = (
	operand: Input.OptionalWhere,
	sibling: Input.OptionalWhere,
	replace: Input.OptionalWhere,
	parent: 'and' | 'or',
): Input.OptionalWhere => hasEmptyPart(sibling) ? operand : replaceInWhere(operand, sibling, replace, parent)

// Every pair of operands asks again, and an `in` may hold thousands of values.
const emptyPartCache = new WeakMap<object, boolean>()

/**
 * Whether a part of `value` is an empty condition, e.g. `{ status: {} }`, or a relation with guards only. Most of them
 * compile to no SQL, so nothing enforces them. A relation `{ comments: {} }` compiles to EXISTS, but it is safe to count it too.
 */
export const hasEmptyPart = (value: unknown): boolean => {
	if (value === null || value === undefined) {
		return true
	}
	if (typeof value !== 'object') {
		return false
	}
	const cached = emptyPartCache.get(value)
	if (cached !== undefined) {
		return cached
	}
	const entries = Object.entries(value)
	const result = entries.every(([key]) => [READ_GUARD_KEY, FIELD_GUARD_KEY, NOTHING_HIDDEN_KEY].includes(key))
		|| entries.some(([, part]) => hasEmptyPart(part))
	emptyPartCache.set(value, result)
	return result
}

/** Whether a proven part of the operator `key` may be replaced. With an empty part beside it, nothing of an `or` or a `not` might be left. */
export const isReplaceable = (key: string, value: unknown): boolean => (key !== 'or' && key !== 'not') || !hasEmptyPart(value)

const replaceInWhere = (
	subject: Input.OptionalWhere,
	find: Input.OptionalWhere,
	replace: Input.OptionalWhere,
	siblingsOf?: 'and' | 'or',
): Input.OptionalWhere => {
	if (deepEqual(subject, find)) {
		return replace
	}
	let result: Writable<Input.OptionalWhere> = subject
	let copied = false
	// copy on write to preserve referential integrity, when nothing has changed
	const write = <T extends string>(key: T, value: Input.OptionalWhere[T]) => {
		if (!copied) {
			result = { ...result }
			copied = true
		}
		result[key] = value
	}

	for (const key in subject) {
		const value = subject[key]
		if (!isReplaceable(key, value)) {
			continue
		}
		if (key === 'not') {
			if (siblingsOf !== undefined) {
				continue
			}
			const newNot = replaceInWhere(value as Input.OptionalWhere, find, replace)
			if (newNot !== value) {
				write('not', newNot)
			}
		} else if (key === 'and' || key === 'or') {
			const operands = value as Input.OptionalWhere[]
			// `a or b` implies `a or b or c`, and `a and b` being FALSE implies the same of `a and b and c`. Not the other way round.
			const canFindSubOperands = siblingsOf !== undefined && siblingsOf !== key && Object.keys(find).length === 1 && find[key]
			const subOperandsToFind = canFindSubOperands ? (find[key] as Input.OptionalWhere[]) : null
			if (subOperandsToFind !== null && containsAllOperands(operands, subOperandsToFind)) {
				write(key, [replace])
			} else {
				const items: Input.OptionalWhere[] = []
				let itemChanged = false
				for (const el of operands) {
					const newEl = replaceInWhere(el, find, replace, siblingsOf)
					if (newEl !== el) {
						itemChanged = true
					}
					items.push(newEl)
				}
				if (itemChanged) {
					write(key, items)
				}
			}
		}
	}
	return result
}

const containsAllOperands = (subjectOperands: Input.OptionalWhere[], findOperands: Input.OptionalWhere[]): boolean => {
	for (const op1 of findOperands) {
		let found = false
		for (const op2 of subjectOperands) {
			if (deepEqual(op1, op2)) {
				found = true
				break
			}
		}
		if (!found) {
			return false
		}
	}
	return true
}
