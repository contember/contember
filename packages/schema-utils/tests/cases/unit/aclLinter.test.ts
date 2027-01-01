import { describe, expect, test } from 'bun:test'
import { c, createSchema } from '@contember/schema-definition'
import { Schema } from '@contember/schema'
import { AclLinter, AclWarning, IntendedAclRule, SchemaValidator } from '../../../src/index.js'

namespace MembersModel {
	export const editorRole = c.createRole('editor')
	export const siteVariable = c.createEntityVariable('site', 'Site', editorRole)

	@c.Allow(editorRole, { when: { id: siteVariable }, read: true })
	export class Site {
		name = c.stringColumn()
	}
}

namespace SecretModel {
	export const baseRole = c.createRole('base')
	export const editorRole = c.createRole('editor', { inherits: ['base'] })
	export const nestedRole = c.createRole('nested')
	export const safeRole = c.createRole('safe')
	export const fullRole = c.createRole('full')

	@c.Allow(baseRole, { when: { name: { eq: 'x' } }, read: ['name', 'apiKey'] })
	@c.Allow(nestedRole, { through: true, read: ['apiKey'] })
	@c.Allow(safeRole, { read: ['name', 'tokens'], update: ['apiKey'] })
	@c.Allow(fullRole, { read: true, update: true })
	export class Integration {
		name = c.stringColumn()
		apiKey = c.stringColumn()
		tokens = c.oneHasMany(Label, 'token')
	}

	@c.Allow(fullRole, { read: true, update: true })
	export class Label {
		token = c.manyHasOne(Integration, 'tokens')
	}
}

namespace FilesModel {
	export const openRole = c.createRole('open')
	export const scopedRole = c.createRole('scoped')
	export const allRole = c.createRole('all')
	export const nestedRole = c.createRole('nested')

	@c.Allow(openRole, { when: { published: { eq: true } }, read: true })
	@c.Allow(scopedRole, { when: { published: { eq: true } }, read: true })
	@c.Allow(allRole, { read: true })
	export class Contract {
		published = c.boolColumn()
		file = c.manyHasOne(File, 'contracts')
	}

	@c.Allow(openRole, { read: true, delete: true })
	@c.Allow(scopedRole, { when: { contracts: { published: { eq: true } } }, read: true })
	@c.Allow(allRole, { read: true })
	@c.Allow(nestedRole, { through: true, read: true })
	export class File {
		url = c.stringColumn()
		contracts = c.oneHasMany(Contract, 'file')
	}

	@c.Allow(openRole, { read: true })
	export class Profile {
		label = c.stringColumn()
	}
}

namespace CycleModel {
	export const aRole = c.createRole('a', { inherits: ['b'] })
	export const bRole = c.createRole('b', { inherits: ['a'] })
	export const managerRole = c.createRole('manager', { tenant: { manage: { a: true } } })

	@c.Allow(aRole, { read: ['password'] })
	export class User {
		password = c.stringColumn()
	}
}

type WarningSummary = Omit<AclWarning, 'message'>

const summarize = (schema: Schema, intendedRules?: IntendedAclRule[]): WarningSummary[] => {
	expect(SchemaValidator.validate(schema)).toStrictEqual([])
	return AclLinter.lint(schema, intendedRules).map(({ code, subject, rules }) => ({ code, subject, rules }))
}

const intend = (warnings: WarningSummary[]): IntendedAclRule[] =>
	warnings.flatMap(({ code, rules }) => rules.map(rule => ({ code, ...rule, reason: 'Agreed with the owner' })))

describe('ACL_UNRESTRICTED_MEMBER_MANAGEMENT', () => {
	const base = createSchema(MembersModel)
	const withManage = (manage: NonNullable<Schema['acl']['roles'][string]['tenant']>['manage']): Schema => ({
		...base,
		acl: { roles: { ...base.acl.roles, manager: { variables: {}, entities: {}, tenant: { manage } } } },
	})
	const code: AclWarning['code'] = 'ACL_UNRESTRICTED_MEMBER_MANAGEMENT'

	test('warns about any value of a variable', () => {
		const expected: WarningSummary[] = [{ code, subject: 'editor', rules: [{ path: 'tenant.manage.editor', roles: ['manager'] }] }]
		expect(summarize(withManage({ editor: true }))).toStrictEqual(expected)
		expect(summarize(withManage({ editor: { variables: true } }))).toStrictEqual(expected)
		expect(summarize(withManage({ editor: { variables: { site: true } } }))).toStrictEqual(expected)
	})

	test('warns about any role, the own role and a full access role, also when the engine adds that role itself', () => {
		expect(summarize(withManage(true))).toStrictEqual([{ code, subject: '*', rules: [{ path: 'tenant.manage', roles: ['manager'] }] }])
		expect(summarize(withManage({ manager: true, admin: true })).map(it => it.subject)).toStrictEqual(['manager', 'admin'])
	})

	test('the message says why the managed role is a risk', () => {
		const messages = AclLinter.lint(withManage({ manager: true, admin: true, editor: true })).map(it => it.message)
		expect(messages[0]).toContain('"manager", which is the same role, with no variable to match')
		expect(messages[1]).toContain('"admin", which has full access')
		expect(messages[2]).toContain('"editor", which can be assigned with any value of its variables')
	})

	test('accepts a role with matched variables', () => {
		expect(summarize(withManage({ editor: { variables: { site: 'site' } } }))).toStrictEqual([])
		expect(summarize(withManage(false))).toStrictEqual([])
	})

	test('ignores a managed role that is not declared', () => {
		expect(summarize(withManage(Object.fromEntries(['ghost', 'constructor'].map((it): [string, true] => [it, true]))))).toStrictEqual([])
	})

	test('accepts a rule marked as intended', () => {
		const schema = withManage({ editor: true })
		expect(summarize(schema, intend(summarize(schema)))).toStrictEqual([])
	})
})

describe('ACL_READABLE_SECRET', () => {
	const schema = createSchema(SecretModel)

	test('warns about direct, inherited and through reads, not about writes, relations or full access', () => {
		expect(summarize(schema)).toStrictEqual([{
			code: 'ACL_READABLE_SECRET',
			subject: 'Integration',
			rules: [{ path: 'entities.Integration.operations.read.apiKey', roles: ['base', 'editor', 'nested'] }],
		}])
	})

	test('the message names the roles, the field and the entity', () => {
		const [{ message }] = AclLinter.lint(schema)
		for (const it of ['"base", "editor", "nested"', 'apiKey', 'Integration']) {
			expect(message).toContain(it)
		}
	})

	test('a mark covers only the roles it names', () => {
		const [warning] = summarize(schema)
		expect(summarize(schema, intend([warning]))).toStrictEqual([])
		expect(summarize(schema, intend([{ ...warning, rules: [{ ...warning.rules[0], roles: ['base', 'nested'] }] }]))).toStrictEqual([
			{ ...warning, rules: [{ ...warning.rules[0], roles: ['editor'] }] },
		])
	})
})

describe('ACL_UNRESTRICTED_FILES', () => {
	const schema = createSchema(FilesModel)

	test('warns only when the role is limited on a referencing entity', () => {
		expect(summarize(schema)).toStrictEqual([{
			code: 'ACL_UNRESTRICTED_FILES',
			subject: 'File',
			rules: [
				{ path: 'entities.File.operations.read', roles: ['open', 'nested'] },
				{ path: 'entities.File.operations.delete', roles: ['open'] },
			],
		}])
	})

	test('a mark covers only the operation it names', () => {
		const [warning] = summarize(schema)
		expect(summarize(schema, intend([warning]))).toStrictEqual([])
		expect(summarize(schema, intend([{ ...warning, rules: warning.rules.slice(0, 1) }]))).toStrictEqual([
			{ ...warning, rules: warning.rules.slice(1) },
		])
	})
})

test('SchemaValidator does not report warnings and inheritance cycles do not hang the linter', () => {
	expect(summarize(createSchema(CycleModel)).flatMap(it => it.rules[0].roles)).toStrictEqual(['a', 'b'])
})
