import { expect, test } from 'bun:test'
import { getRoleVariables, MembershipResolver, MembershipValidationErrorType } from '../../../src/index.js'
import { Acl } from '@contember/schema'

const id1 = 'bff057b3-11f7-4bc7-abe3-1f2ef266824d'
const id2 = '1cdb828f-62f0-4ae5-9b2c-e53b3e7584ef'
test('read membership with entity variable', () => {
	const reader = new MembershipResolver()
	const result = reader.resolve(
		{
			roles: {
				editor: {
					variables: {
						localeID: { type: Acl.VariableType.entity, entityName: 'Locale' },
					},
					entities: {},
				},
			},
		},
		[
			{ role: 'editor', variables: [{ name: 'localeID', values: [id1] }] },
		],
		MembershipResolver.UnknownIdentity,
		false,
	)
	expect(result.errors).toStrictEqual([])
	expect(result.memberships).toStrictEqual([
		{ role: 'editor', variables: [{ name: 'localeID', condition: { in: [id1] } }] },
	])
})

test('read fails when variable is not provided', () => {
	const reader = new MembershipResolver()
	const result = reader.resolve(
		{
			roles: {
				editor: {
					variables: {
						localeID: { type: Acl.VariableType.entity, entityName: 'Locale' },
					},
					entities: {},
				},
			},
		},
		[
			{ role: 'editor', variables: [] },
		],
		MembershipResolver.UnknownIdentity,
		false,
	)
	expect(result.errors).toEqual([{
		error: MembershipValidationErrorType.VARIABLE_EMPTY,
		role: 'editor',
		variable: 'localeID',
	}])

	expect(result.memberships).toStrictEqual([
		{ role: 'editor', variables: [{ name: 'localeID', condition: { never: true } }] },
	])
})

test('read membership with predefined variable', () => {
	const reader = new MembershipResolver()
	const result = reader.resolve({
		roles: {
			editor: {
				variables: {
					self: { type: Acl.VariableType.predefined, value: 'identityID' },
				},
				entities: {},
			},
		},
	}, [
		{ role: 'editor', variables: [] },
	], {
		identityId: id1,
	}, false)
	expect(result.errors).toStrictEqual([])
	expect(result.memberships).toStrictEqual([
		{ role: 'editor', variables: [{ name: 'self', condition: { in: [id1] } }] },
	])
})

test('uses the fallback of a predefined person variable when the identity has no person', () => {
	const acl: Acl.Schema = {
		roles: {
			editor: {
				variables: {
					person: { type: Acl.VariableType.predefined, value: 'personID', fallback: { eq: id2 } },
				},
				entities: {},
			},
		},
	}
	const withoutPerson = new MembershipResolver().resolve(acl, [{ role: 'editor', variables: [] }], { identityId: id1 }, false)
	expect(withoutPerson.errors).toStrictEqual([])
	expect(withoutPerson.memberships).toStrictEqual([
		{ role: 'editor', variables: [{ name: 'person', condition: { eq: id2 } }] },
	])

	const withPerson = new MembershipResolver().resolve(acl, [{ role: 'editor', variables: [] }], { identityId: id1, personId: id1 }, false)
	expect(withPerson.memberships).toStrictEqual([
		{ role: 'editor', variables: [{ name: 'person', condition: { in: [id1] } }] },
	])
})

test('matches no person when a predefined person variable has no fallback', () => {
	const result = new MembershipResolver().resolve(
		{
			roles: {
				editor: {
					variables: {
						person: { type: Acl.VariableType.predefined, value: 'personID' },
					},
					entities: {},
				},
			},
		},
		[{ role: 'editor', variables: [] }],
		{ identityId: id1 },
		false,
	)
	expect(result.memberships).toStrictEqual([
		{ role: 'editor', variables: [{ name: 'person', condition: { in: [] } }] },
	])
})

test('read membership with condition variable', () => {
	const reader = new MembershipResolver()
	const result = reader.resolve(
		{
			roles: {
				editor: {
					variables: {
						cond: { type: Acl.VariableType.condition },
					},
					entities: {},
				},
			},
		},
		[
			{ role: 'editor', variables: [{ name: 'cond', values: [JSON.stringify({ eq: 'foo' })] }] },
		],
		MembershipResolver.UnknownIdentity,
		false,
	)
	expect(result.errors).toStrictEqual([])
	expect(result.memberships).toStrictEqual([
		{ role: 'editor', variables: [{ name: 'cond', condition: { eq: 'foo' } }] },
	])
})

test('matches no row when a condition variable has no values', () => {
	const acl: Acl.Schema = {
		roles: {
			editor: {
				variables: {
					cond: { type: Acl.VariableType.condition, fallback: { always: true } },
				},
				entities: {},
			},
		},
	}
	for (const isAssumed of [false, true]) {
		const result = new MembershipResolver().resolve(
			acl,
			[{ role: 'editor', variables: [{ name: 'cond', values: [] }] }],
			MembershipResolver.UnknownIdentity,
			isAssumed,
		)
		expect(result.errors).toStrictEqual([])
		expect(result.memberships).toStrictEqual([
			{ role: 'editor', variables: [{ name: 'cond', condition: { never: true } }] },
		])
	}
})

test('fails when trying to override predefined variable with stored', () => {
	const reader = new MembershipResolver()
	const result = reader.resolve({
		roles: {
			editor: {
				variables: {
					self: { type: Acl.VariableType.predefined, value: 'identityID' },
				},
				entities: {},
			},
		},
	}, [
		{
			role: 'editor',
			variables: [
				{ name: 'self', values: [id2] },
			],
		},
	], {
		identityId: id1,
	}, false)
	expect(result.errors).toEqual([{
		error: MembershipValidationErrorType.VARIABLE_NOT_FOUND,
		role: 'editor',
		variable: 'self',
	}])
	expect(result.memberships).toStrictEqual([
		{ role: 'editor', variables: [{ name: 'self', condition: { in: [id1] } }] },
	])
})

test('read overridden predefined variable with assume', () => {
	const reader = new MembershipResolver()
	const result = reader.resolve({
		roles: {
			editor: {
				variables: {
					self: { type: Acl.VariableType.predefined, value: 'identityID' },
				},
				entities: {},
			},
		},
	}, [
		{
			role: 'editor',
			variables: [
				{ name: 'self', values: [id2] },
			],
		},
	], {
		identityId: id1,
	}, true)
	expect(result.errors).toEqual([])
	expect(result.memberships).toStrictEqual([
		{ role: 'editor', variables: [{ name: 'self', condition: { in: [id2] } }] },
	])
})

test('fails on invalid condition', () => {
	const reader = new MembershipResolver()
	const result = reader.resolve(
		{
			roles: {
				editor: {
					variables: {
						cond: { type: Acl.VariableType.condition },
					},
					entities: {},
				},
			},
		},
		[
			{ role: 'editor', variables: [{ name: 'cond', values: [JSON.stringify('abcd')] }] },
		],
		MembershipResolver.UnknownIdentity,
		false,
	)

	expect(result.errors).toEqual([{
		error: MembershipValidationErrorType.VARIABLE_INVALID,
		role: 'editor',
		variable: 'cond',
	}])

	expect(result.memberships).toStrictEqual([
		{ role: 'editor', variables: [{ name: 'cond', condition: { never: true } }] },
	])
})

test('fails on undefined role', () => {
	const reader = new MembershipResolver()
	const result = reader.resolve({
		roles: {},
	}, [
		{ role: 'editor', variables: [{ name: 'cond', values: [JSON.stringify('abcd')] }] },
	], {
		identityId: id1,
	}, false)

	expect(result.errors).toEqual([{
		error: MembershipValidationErrorType.ROLE_NOT_FOUND,
		role: 'editor',
		variable: undefined,
	}])

	expect(result.memberships).toStrictEqual([])
})

test('fails on undefined variable', () => {
	const reader = new MembershipResolver()
	const result = reader.resolve(
		{
			roles: {
				editor: {
					variables: {},
					entities: {},
				},
			},
		},
		[
			{ role: 'editor', variables: [{ name: 'cond', values: [JSON.stringify('abcd')] }] },
		],
		MembershipResolver.UnknownIdentity,
		false,
	)

	expect(result.errors).toEqual([{
		error: MembershipValidationErrorType.VARIABLE_NOT_FOUND,
		role: 'editor',
		variable: 'cond',
	}])

	expect(result.memberships).toStrictEqual([
		{ role: 'editor', variables: [] },
	])
})

test('use fallback value', () => {
	const reader = new MembershipResolver()
	const result = reader.resolve(
		{
			roles: {
				editor: {
					variables: {
						localeID: { type: Acl.VariableType.condition, fallback: { always: true } },
					},
					entities: {},
				},
			},
		},
		[
			{ role: 'editor', variables: [] },
		],
		MembershipResolver.UnknownIdentity,
		false,
	)
	expect(result.errors).toStrictEqual([])

	expect(result.memberships).toStrictEqual([
		{ role: 'editor', variables: [{ name: 'localeID', condition: { always: true } }] },
	])
})

// Own-property hardening: a role / variable named after an inherited Object.prototype member must resolve
// to "not found" rather than the inherited member (which would otherwise throw on `role.inherits` /
// `role.variables`, or pass as a defined variable). Exercised here in schema-utils itself because these
// helpers are shared cross-package (the direct add-member path and the A09 IdP claim mapping both use them).
test('a role named after a prototype member resolves to ROLE_NOT_FOUND (own-property, no throw)', () => {
	const reader = new MembershipResolver()
	for (const role of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
		const result = reader.resolve({ roles: {} }, [{ role, variables: [] }], MembershipResolver.UnknownIdentity, false)
		expect(result.errors).toEqual([{ error: MembershipValidationErrorType.ROLE_NOT_FOUND, role, variable: undefined }])
		expect(result.memberships).toStrictEqual([])
	}
})

test('a variable named after a prototype member resolves to VARIABLE_NOT_FOUND (own-property)', () => {
	const reader = new MembershipResolver()
	const acl: Acl.Schema = { roles: { editor: { variables: {}, entities: {} } } }
	for (const name of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
		const result = reader.resolve(acl, [{ role: 'editor', variables: [{ name, values: ['x'] }] }], MembershipResolver.UnknownIdentity, false)
		expect(result.errors).toEqual([{ error: MembershipValidationErrorType.VARIABLE_NOT_FOUND, role: 'editor', variable: name }])
	}
})

test('getRoleVariables: a prototype-named role, and an `inherits` pointing at a missing role, resolve to {} (own-property, no throw)', () => {
	for (const role of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
		expect(getRoleVariables(role, { roles: {} })).toEqual({})
	}
	// an `inherits` entry naming a role absent from the schema must resolve to no variables, not throw
	const acl: Acl.Schema = {
		roles: {
			editor: { variables: { a: { type: Acl.VariableType.entity, entityName: 'A' } }, entities: {}, inherits: ['ghost'] },
		},
	}
	expect(getRoleVariables('editor', acl)).toEqual({ a: { type: Acl.VariableType.entity, entityName: 'A' } })
})
