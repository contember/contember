import { beforeAll, describe, expect, test } from 'bun:test'
import { createTester, rand } from '../../src/tester.js'
import { c, createSchema } from '@contember/schema-definition'

// The examples of "When a rule is checked", "Comparing with the current time" and "What a delete needs" in docs/…/schema/acl.mdx.

namespace AclRuleSemanticsModel {
	export const editor = c.createRole('editor')
	export const manager = c.createRole('manager')
	export const visitor = c.createRole('visitor')
	export const unsupported = c.createRole('unsupported')

	@c.Allow(editor, { read: true })
	@c.Allow(editor, { when: { state: { in: ['draft', 'review'] } }, create: true, update: true })
	export class Article {
		title = c.stringColumn().notNull().unique()
		state = c.stringColumn().notNull()
	}

	@c.Allow(visitor, { when: { publishedAt: { lte: 'now' }, validUntil: { gte: 'now' } }, read: true })
	@c.Allow(unsupported, { when: { publishedAt: { gte: 'now - 7 days' } }, read: true })
	export class Notice {
		title = c.stringColumn().notNull()
		publishedAt = c.dateTimeColumn()
		validUntil = c.dateColumn()
	}

	@c.Allow(editor, { read: true, create: true, delete: true })
	@c.Allow(manager, { read: true, update: ['items'] })
	export class Order {
		number = c.stringColumn().notNull().unique()
		items = c.oneHasMany(OrderItem, 'order')
		notes = c.oneHasMany(OrderNote, 'order')
		payments = c.oneHasMany(Payment, 'order')
		reminders = c.oneHasMany(Reminder, 'order')
	}

	@c.Allow(editor, { read: true, create: true })
	@c.Allow(editor, { through: true, delete: true })
	@c.Allow(manager, { read: true })
	@c.Allow(manager, { through: true, update: ['order'], delete: true })
	export class OrderItem {
		order = c.manyHasOne(Order, 'items').notNull().cascadeOnDelete()
		name = c.stringColumn().notNull()
	}

	@c.Allow(editor, { read: true, create: true })
	@c.Allow(editor, { through: true, update: ['order'] })
	export class OrderNote {
		order = c.manyHasOne(Order, 'notes').setNullOnDelete()
		text = c.stringColumn().notNull().unique()
	}

	@c.Allow(editor, { read: true, create: true })
	export class Payment {
		order = c.manyHasOne(Order, 'payments').notNull().cascadeOnDelete()
		amount = c.intColumn().notNull()
	}

	@c.Allow(editor, { read: true, create: true })
	export class Reminder {
		order = c.manyHasOne(Order, 'reminders').setNullOnDelete()
		text = c.stringColumn().notNull()
	}
}

let tester: Awaited<ReturnType<typeof createTester>>
const tokens: Record<string, string> = {}

beforeAll(async () => {
	tester = await createTester(createSchema(AclRuleSemanticsModel))
	for (const role of ['editor', 'visitor', 'unsupported', 'manager']) {
		const email = `${role}-${rand()}@example.com`
		const identityId = await tester.tenant.signUp(email)
		tokens[role] = await tester.tenant.signIn(email)
		await tester.tenant.addProjectMember(identityId, tester.projectSlug, { role, variables: [] })
	}
})

const mutate = async (mutation: string, role?: string): Promise<unknown> => {
	const response = await tester(`mutation { result: ${mutation} { ok errors { type } } }`, {
		authorizationToken: role === undefined ? undefined : tokens[role],
	}).expect(200)
	return response.body.data.result
}

const ok = { ok: true, errors: [] }
const denied = { ok: false, errors: [{ type: 'NotFoundOrDenied' }] }

describe('a rule of an update', () => {
	const createArticle = (title: string, state: string, role?: string) => mutate(`createArticle(data: { title: "${title}", state: "${state}" })`, role)
	const setState = (title: string, state: string) => mutate(`updateArticle(by: { title: "${title}" }, data: { state: "${state}" })`, 'editor')

	test('holds for the row before the write', async () => {
		expect(await createArticle('before', 'published')).toEqual(ok)
		expect(await setState('before', 'draft')).toEqual(denied)
	})

	test('holds for the row after the write', async () => {
		expect(await createArticle('after', 'draft')).toEqual(ok)
		expect(await setState('after', 'review')).toEqual(ok)
		expect(await setState('after', 'published')).toEqual(denied)
	})

	test('of a create holds for the new row', async () => {
		expect(await createArticle('new draft', 'draft', 'editor')).toEqual(ok)
		expect(await createArticle('new published', 'published', 'editor')).toEqual(denied)
	})
})

describe('a comparison with the current time', () => {
	const day = 24 * 60 * 60 * 1000
	const at = (offset: number) => new Date(Date.now() + offset).toISOString()

	test('is evaluated when the query runs', async () => {
		// Two days: the date of `now` depends on the time zone of the database.
		const notices = [
			{ title: 'current', publishedAt: at(-day), validUntil: at(2 * day) },
			{ title: 'scheduled', publishedAt: at(day), validUntil: at(2 * day) },
			{ title: 'expired', publishedAt: at(-3 * day), validUntil: at(-2 * day) },
		]
		for (const { title, publishedAt, validUntil } of notices) {
			const data = `{ title: "${title}", publishedAt: "${publishedAt}", validUntil: "${validUntil.slice(0, 10)}" }`
			expect(await mutate(`createNotice(data: ${data})`)).toEqual(ok)
		}
		const response = await tester('query { listNotice { title } }', { authorizationToken: tokens.visitor }).expect(200)
		expect(response.body).toEqual({ data: { listNotice: [{ title: 'current' }] } })
	})

	test('is not fixed when the schema is deployed', async () => {
		expect(await mutate('createNotice(data: { title: "just now", publishedAt: "now", validUntil: "tomorrow" })')).toEqual(ok)
		expect(await mutate('createNotice(data: { title: "last day", publishedAt: "yesterday", validUntil: "now" })')).toEqual(ok)
		const response = await tester('query { listNotice(filter: { title: { in: ["just now", "last day"] } }, orderBy: [{ title: asc }]) { title } }', {
			authorizationToken: tokens.visitor,
		}).expect(200)
		expect(response.body).toEqual({ data: { listNotice: [{ title: 'just now' }, { title: 'last day' }] } })
	})

	test('cannot count with it', async () => {
		const response = await tester('query { listNotice { title } }', { authorizationToken: tokens.unsupported })
		expect(response.body.errors).toMatchObject([{ message: 'invalid input syntax for type timestamp with time zone: "now - 7 days"' }])
	})
})

describe('a delete', () => {
	test('takes along the rows the role may delete or empty over a relation', async () => {
		expect(
			await mutate('createOrder(data: { number: "1", items: [{ create: { name: "book" } }], notes: [{ create: { text: "call" } }] })', 'editor'),
		).toEqual(ok)
		expect(await mutate('deleteOrder(by: { number: "1" })', 'editor')).toEqual(ok)

		const response = await tester('query { listOrder { number } listOrderItem { name } listOrderNote { text order { number } } }').expect(200)
		expect(response.body.data).toEqual({ listOrder: [], listOrderItem: [], listOrderNote: [{ text: 'call', order: null }] })
	})

	test.each([
		{ name: 'delete a row that goes with it', number: '2', related: 'payments: [{ create: { amount: 100 } }]' },
		{ name: 'empty a row that refers to it', number: '4', related: 'reminders: [{ create: { text: "pay" } }]' },
	])('is refused as a whole when the role may not $name', async ({ number, related }) => {
		const data = `{ number: "${number}", items: [{ create: { name: "book" } }], ${related} }`
		expect(await mutate(`createOrder(data: ${data})`, 'editor')).toEqual(ok)
		const read = async (): Promise<unknown> => {
			const query = `query { getOrder(by: { number: "${number}" }) { items { name } payments { amount } reminders { text } } }`
			return (await tester(query).expect(200)).body.data.getOrder
		}
		const before = await read()
		expect(before).toMatchObject({ items: [{ name: 'book' }] })
		expect(await mutate(`deleteOrder(by: { number: "${number}" })`, 'editor')).toEqual({
			ok: false,
			errors: [{ type: 'ForeignKeyConstraintViolation' }],
		})
		expect(await read()).toEqual(before)
	})

	test('of a row with only a through rule works over a relation the role may update from both sides', async () => {
		expect(await mutate('createOrder(data: { number: "3", items: [{ create: { name: "pen" } }] })', 'editor')).toEqual(ok)
		const response = await tester('query { getOrder(by: { number: "3" }) { items { id } } }').expect(200)
		const [{ id }] = response.body.data.getOrder.items
		expect(await mutate(`updateOrder(by: { number: "3" }, data: { items: [{ delete: { id: "${id}" } }] })`, 'manager')).toEqual(ok)
	})

	test('of a row with only a through rule has no mutation of its own', async () => {
		const response = await tester('query { __type(name: "Mutation") { fields { name } } }', { authorizationToken: tokens.editor }).expect(200)
		const mutations = response.body.data.__type.fields.map((it: { name: string }) => it.name)
		expect(mutations).toContain('deleteOrder')
		expect(mutations).not.toContain('deleteOrderItem')
	})
})
