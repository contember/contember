import { beforeAll, describe, expect, test } from 'bun:test'
import { createTester } from '../../src/tester.js'
import { AclDefinition as acl, createSchema, SchemaDefinition as def } from '@contember/schema-definition'

// A row of a view may have no id. It is a row like any other, but no rule about its id holds on it.

namespace CardModel {
	export const ownerOfCard = acl.createRole('ownerOfCard')
	export const cardOfOwner = acl.createRole('cardOfOwner')
	export const cardWithId = acl.createRole('cardWithId')
	export const ownerOfAnyStamp = acl.createRole('ownerOfAnyStamp')
	export const someStamps = acl.createRole('someStamps')
	export const maskedRemark = acl.createRole('maskedRemark')
	export const groupOfAnyStamp = acl.createRole('groupOfAnyStamp')
	const all = [ownerOfCard, cardOfOwner, cardWithId, ownerOfAnyStamp, someStamps, maskedRemark]

	@acl.allow([cardOfOwner, cardWithId, someStamps, groupOfAnyStamp, maskedRemark], { read: true })
	@acl.allow(ownerOfCard, { when: { card: { id: { isNull: false } } }, read: true })
	@acl.allow(ownerOfAnyStamp, { when: { stamps: { id: { notIn: [] } } }, read: true })
	export class Owner {
		name = def.stringColumn().notNull().unique()
		card = def.oneHasOneInverse(Card, 'owner')
		stamps = def.oneHasMany(Stamp, 'owner')
		remarks = def.oneHasMany(Remark, 'owner')
		notes = def.oneHasMany(Note, 'owner')
		group = def.manyHasOne(Group, 'owners')
	}

	@acl.allow(all, { read: true })
	@acl.allow(groupOfAnyStamp, { read: true })
	export class Note {
		text = def.stringColumn().notNull().unique()
		owner = def.manyHasOne(Owner, 'notes')
	}

	@acl.allow([ownerOfAnyStamp, someStamps], { read: true })
	@acl.allow(groupOfAnyStamp, { when: { owners: { stamps: { id: { notIn: [] } } } }, read: true })
	export class Group {
		name = def.stringColumn().notNull().unique()
		owners = def.oneHasMany(Owner, 'group')
	}

	@def.View(`SELECT CASE WHEN name = 'without id' THEN NULL ELSE id END AS id, name AS text, id AS owner_id FROM owner WHERE name <> 'nothing'`)
	@acl.allow([ownerOfCard, ownerOfAnyStamp], { read: true })
	@acl.allow(cardOfOwner, { when: { owner: { id: { isNull: false } } }, read: true })
	@acl.allow(cardWithId, { when: { id: { isNull: false } }, read: true })
	export class Card {
		text = def.stringColumn()
		owner = def.oneHasOne(Owner, 'card')
	}

	@def.View(`SELECT NULL::uuid AS id, name AS text, id AS owner_id FROM owner WHERE name <> 'nothing'`)
	@acl.allow([ownerOfCard, cardOfOwner, cardWithId, ownerOfAnyStamp, groupOfAnyStamp], { read: true })
	@acl.allow(someStamps, { when: { text: { eq: 'with id' } }, read: true })
	export class Stamp {
		text = def.stringColumn()
		owner = def.manyHasOne(Owner, 'stamps')
	}

	@def.View(`SELECT NULL::uuid AS id, name AS text, NULL::text AS state, id AS owner_id FROM owner WHERE name <> 'nothing'`)
	@acl.allow(maskedRemark, { read: ['id', 'state', 'owner'] })
	@acl.allow(maskedRemark, { when: { state: { eq: 'ok' } }, read: ['text'] })
	export class Remark {
		text = def.stringColumn()
		state = def.stringColumn()
		owner = def.manyHasOne(Owner, 'remarks')
	}
}

describe.each([{ useExistsInHasManyFilter: true }, { useExistsInHasManyFilter: false }])(
	'a rule over a view whose row has no id, useExistsInHasManyFilter: $useExistsInHasManyFilter',
	({ useExistsInHasManyFilter }) => {
		let tester: Awaited<ReturnType<typeof createTester>>
		const tokens = new Map<string, string>()

		beforeAll(async () => {
			tester = await createTester({ ...createSchema(CardModel), settings: { content: { useExistsInHasManyFilter } } })
			for (const role of ['ownerOfCard', 'cardOfOwner', 'cardWithId', 'ownerOfAnyStamp', 'someStamps', 'groupOfAnyStamp', 'maskedRemark']) {
				const email = `view-${role.toLowerCase()}-${useExistsInHasManyFilter}-${Date.now()}@example.com`
				const identityId = await tester.tenant.signUp(email)
				tokens.set(role, await tester.tenant.signIn(email))
				await tester.tenant.addProjectMember(identityId, tester.projectSlug, { role, variables: [] })
			}
			for (const name of ['with id', 'without id', 'nothing']) {
				await tester(
					`mutation { createNote(data: { text: "${name}", owner: { create: { name: "${name}", group: { create: { name: "${name}" } } } } }) { ok } }`,
				).expect(200)
			}
		})

		const read = async (role: string, query: string) => (await tester(query, { authorizationToken: tokens.get(role) }).expect(200)).body.data

		test('an owner readable by the id of its card stays hidden behind a card without one', async () => {
			const data = await read(
				'ownerOfCard',
				`{
				owners: listOwner { name }
				cards: listCard(orderBy: [{ text: asc }]) { text owner { name } }
				found: listCard(filter: { owner: { name: { eq: "without id" } } }) { text }
				others: listCard(filter: { not: { owner: { name: { eq: "with id" } } } }) { text }
			}`,
			)
			expect(data).toEqual({
				owners: [{ name: 'with id' }],
				cards: [{ text: 'with id', owner: { name: 'with id' } }, { text: 'without id', owner: null }],
				found: [],
				others: [{ text: 'without id' }],
			})
		})

		test('a card readable for its owner is found also without an id', async () => {
			const data = await read(
				'cardOfOwner',
				`{
				cards: listCard(orderBy: [{ text: asc }]) { text }
				near: listOwner(filter: { card: { text: { eq: "without id" } } }) { name }
				far: listNote(filter: { owner: { card: { text: { eq: "without id" } } } }) { text }
			}`,
			)
			expect(data).toEqual({
				cards: [{ text: 'with id' }, { text: 'without id' }],
				near: [{ name: 'without id' }],
				far: [{ text: 'without id' }],
			})
		})

		test('a card readable only with an id is not found without one', async () => {
			const data = await read(
				'cardWithId',
				`{
				hidden: listNote(filter: { owner: { card: { text: { eq: "without id" } } } }) { text }
				visible: listNote(filter: { owner: { card: { text: { eq: "with id" } } } }) { text }
			}`,
			)
			expect(data).toEqual({ hidden: [], visible: [{ text: 'with id' }] })
		})

		test.each([`{ id: { notIn: [] } }`, `{ text: { notIn: [] } }`, `{ not: { id: { in: [] } } }`])(
			'an owner has any row in a list only if the row is readable, %s',
			async any => {
				const data = await read(
					'someStamps',
					`{
					some: listOwner(filter: { stamps: ${any} }) { name }
					none: listOwner(filter: { not: { stamps: ${any} } }, orderBy: [{ name: asc }]) { name }
					notes: listNote(filter: { owner: { stamps: ${any} } }) { text }
				}`,
				)
				expect(data).toEqual({ some: [{ name: 'with id' }], none: [{ name: 'nothing' }, { name: 'without id' }], notes: [{ text: 'with id' }] })
			},
		)

		test('a list without any row has none also inside another list', async () => {
			const names = async (role: string, filter: string) =>
				(await read(role, `{ listGroup(filter: ${filter}, orderBy: [{ name: asc }]) { name } }`)).listGroup.map((it: { name: string }) => it.name)

			expect(await names('groupOfAnyStamp', '{}')).toEqual(['with id', 'without id'])
			expect(await names('ownerOfAnyStamp', '{ owners: { stamps: { id: { notIn: [] } } } }')).toEqual(['with id', 'without id'])
			expect(await names('someStamps', '{ owners: { stamps: { id: { notIn: [] } } } }')).toEqual(['with id'])
			expect(await names('someStamps', '{ owners: { not: { stamps: { id: { notIn: [] } } } } }')).toEqual(['nothing', 'without id'])
		})

		test('an owner readable for having any row in a list has one also when the row has no id', async () => {
			const data = await read(
				'ownerOfAnyStamp',
				`{
				owners: listOwner(orderBy: [{ name: asc }]) { name }
				stamps: listStamp(orderBy: [{ text: asc }]) { text owner { name } }
				notes: listNote(filter: { owner: { name: { isNull: false } } }, orderBy: [{ text: asc }]) { text }
			}`,
			)
			expect(data).toEqual({
				owners: [{ name: 'with id' }, { name: 'without id' }],
				stamps: [{ text: 'with id', owner: { name: 'with id' } }, { text: 'without id', owner: { name: 'without id' } }],
				notes: [{ text: 'with id' }, { text: 'without id' }],
			})
		})

		test('a value the role may not read is not told by a row without an id', async () => {
			const answers = async (text: string) =>
				await read(
					'maskedRemark',
					`{
					near: listOwner(filter: { remarks: { not: { text: { eq: "${text}" } } } }, orderBy: [{ name: asc }]) { name }
					filled: listOwner(filter: { remarks: { not: { or: [{ text: { eq: "${text}" } }, { text: { isNull: true } }] } } }, orderBy: [{ name: asc }]) { name }
					far: listOwner(filter: { notes: { owner: { not: { remarks: { text: { eq: "${text}" } } } } } }, orderBy: [{ name: asc }]) { name }
				}`,
				)
			const other = await answers('nobody')
			expect(await answers('with id')).toEqual(other)
			expect(await answers('without id')).toEqual(other)
		})
	},
)
