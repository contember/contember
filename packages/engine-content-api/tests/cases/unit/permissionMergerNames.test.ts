import { Acl } from '@contember/schema'
import { PermissionFactory } from '../../../src/acl/index.js'
import { SchemaBuilder } from '@contember/schema-definition'
import { describe, expect, it } from 'bun:test'
import { emptySchema } from '@contember/schema-utils'

const model = new SchemaBuilder()
	.entity('Document', e => e.column('title').column('owner').column('price').column('state').column('phase'))
	.buildSchema()

type Roles = Record<string, Acl.RolePermissions>

const role = (predicates: Acl.PredicateMap, operations: Acl.EntityOperations, inherits: string[] = []): Acl.RolePermissions => ({
	variables: {},
	stages: '*',
	inherits,
	entities: { Document: { predicates, operations } },
})

/** The rule of every field as written, whatever its name is after the merge. */
const rulesOf = (roles: Roles, operation: 'create' | 'read' | 'update', names: string[]) => {
	const { operations, predicates } = new PermissionFactory().create({ ...emptySchema, model, acl: { roles } }, names).Document
	const { id, ...fields } = operations[operation] ?? {}
	return Object.fromEntries(Object.entries(fields).map(([field, rule]) => [field, typeof rule === 'string' ? predicates[rule] : rule]))
}

describe('Rules of the same name in merged roles', () => {
	const open: Acl.PredicateDefinition = { state: { eq: 'open' } }
	const openAndApproved: Acl.PredicateDefinition = { state: { eq: 'open' }, phase: { eq: 'approved' } }
	// `rule_` is what `rule` of the other role would be renamed to.
	const editor = role({ rule: openAndApproved, rule_: open }, {
		update: { owner: 'rule', title: 'rule_' },
		read: { owner: 'rule', title: 'rule_' },
		create: { owner: 'rule', title: 'rule_' },
	})

	describe.each(['priceReviewer', 'styleReviewer', 'textReviewer'])('%s and editor', reviewer => {
		const review: Acl.PredicateDefinition = { phase: { eq: reviewer } }
		const reviewerRole = role({ rule: review }, { update: { price: 'rule' }, read: { price: 'rule' }, create: { price: 'rule' } })
		const expected = { price: review, owner: openAndApproved, title: open }

		it.each(['create', 'read', 'update'] as const)('keep the rule of every field for %s', operation => {
			const roles = { [reviewer]: reviewerRole, editor }
			expect(rulesOf(roles, operation, [reviewer, 'editor'])).toEqual(expected)
			expect(rulesOf(roles, operation, ['editor', reviewer])).toEqual(expected)
		})

		it('keep the rule of every field when one role inherits both', () => {
			const roles = { [reviewer]: reviewerRole, editor, lead: role({}, {}, [reviewer, 'editor']) }
			expect(rulesOf(roles, 'update', ['lead'])).toEqual(expected)
		})
	})

	it('all give access to the primary key', () => {
		const review: Acl.PredicateDefinition = { phase: { eq: 'review' } }
		const roles = { reviewer: role({ rule: review }, { read: { price: 'rule' } }), editor }
		const { operations, predicates } = new PermissionFactory().create({ ...emptySchema, model, acl: { roles } }, ['reviewer', 'editor']).Document
		expect(predicates[String(operations.read?.id)]).toEqual({ or: [{ or: [review, openAndApproved] }, open] })
	})

	it('are kept for three roles', () => {
		const [a, b, c]: Acl.PredicateDefinition[] = ['a', 'b', 'c'].map(it => ({ state: { eq: it } }))
		const roles: Roles = {
			first: role({ rule: a }, { read: { price: 'rule' } }),
			second: role({ rule: b }, { read: { owner: 'rule' } }),
			third: role({ rule: c, rule_: open, rule__: openAndApproved }, { read: { title: 'rule', state: 'rule_', phase: 'rule__' } }),
		}
		const expected = { price: a, owner: b, title: c, state: open, phase: openAndApproved }
		for (const names of [['first', 'second', 'third'], ['second', 'first', 'third'], ['third', 'first', 'second'], ['first', 'third', 'second']]) {
			expect(rulesOf(roles, 'read', names)).toEqual(expected)
		}
	})

	it('are kept across operations', () => {
		const roles: Roles = {
			first: role({ rule: { phase: { eq: 'first' } } }, { read: { price: 'rule' } }),
			second: role({ rule: openAndApproved, rule_: open }, { read: { owner: 'rule' }, update: { owner: 'rule_' }, delete: 'rule_' }),
		}
		const { operations, predicates } = new PermissionFactory().create({ ...emptySchema, model, acl: { roles } }, ['first', 'second']).Document
		expect(rulesOf(roles, 'read', ['first', 'second'])).toMatchObject({ owner: openAndApproved })
		expect(rulesOf(roles, 'update', ['first', 'second'])).toEqual({ owner: open })
		expect(predicates[String(operations.delete)]).toEqual(open)
	})

	it('are kept when the joined names of two unions read the same', () => {
		const [a, b, c, d]: Acl.PredicateDefinition[] = ['a', 'b', 'c', 'd'].map(it => ({ state: { eq: it } }))
		const roles: Roles = {
			left: role({ x: a, x__y: b }, { read: { owner: 'x', title: 'x__y' } }),
			right: role({ y__z: c, z: d }, { read: { owner: 'y__z', title: 'z' } }),
		}
		expect(rulesOf(roles, 'read', ['left', 'right'])).toEqual({ owner: { or: [a, c] }, title: { or: [b, d] } })
	})
})

describe('A relation the role may update without exchanging its row', () => {
	const mine: Acl.PredicateDefinition = { owner: { eq: 'mine' } }
	const open: Acl.PredicateDefinition = { state: { eq: 'open' } }
	const editor = role({ rule: mine }, { updateExceptLink: { price: 'rule' } })
	const create = (roles: Roles, names: string[]) => new PermissionFactory().create({ ...emptySchema, model, acl: { roles } }, names).Document
	const resolve = ({ operations, predicates }: Acl.EntityPermissions, operation: 'update' | 'updateExceptLink', field: string) => {
		const rule = operations[operation]?.[field]
		return typeof rule === 'string' ? predicates[rule] : rule
	}

	it('gives access to the primary key for an update', () => {
		const permissions = create({ editor }, ['editor'])
		expect(resolve(permissions, 'update', 'id')).toEqual(mine)
		expect(resolve(permissions, 'update', 'price')).toBeUndefined()
		expect(resolve(permissions, 'updateExceptLink', 'price')).toEqual(mine)

		const planner = role({ rule: open }, { update: { title: 'rule' } })
		expect(resolve(create({ editor, planner }, ['editor', 'planner']), 'update', 'id')).toEqual({ or: [open, mine] })
	})

	it.each(['roles', 'inherited roles'])('keeps its rule apart from a full update of other %s', source => {
		const roles = { editor, planner: role({ rule: open }, { update: { price: 'rule' } }), lead: role({}, {}, ['editor', 'planner']) }
		const permissions = create(roles, source === 'roles' ? ['editor', 'planner'] : ['lead'])
		expect(resolve(permissions, 'update', 'price')).toEqual(open)
		expect(resolve(permissions, 'updateExceptLink', 'price')).toEqual(mine)
	})
})
