import { beforeAll, describe, expect, test } from 'bun:test'
import { createTester } from '../../src/tester.js'
import { AclDefinition as acl, createSchema, SchemaDefinition as def } from '@contember/schema-definition'

// A person may be readable for being a doctor. A filter that comes to the person from the doctor meets that rule on its way,
// so the query does not ask for it again. Any other rule, and any other way to the person, must still be asked.

namespace ReceptionModel {
	export const doctors = acl.createRole('doctors')
	export const readyDoctors = acl.createRole('readyDoctors')
	export const notDoctors = acl.createRole('notDoctors')
	export const substitutes = acl.createRole('substitutes')
	const all = [doctors, readyDoctors, notDoctors, substitutes]

	@acl.allow(doctors, { when: { or: [{ status: { eq: 'ok' } }, { doctor: { id: { isNull: false } } }] }, read: true })
	@acl.allow(readyDoctors, { when: { and: [{ status: { eq: 'ok' } }, { doctor: { id: { isNull: false } } }] }, read: true })
	@acl.allow(notDoctors, { when: { or: [{ status: { eq: 'ok' } }, { not: { doctor: { id: { isNull: false } } } }] }, read: true })
	@acl.allow(substitutes, { when: { or: [{ status: { eq: 'ok' } }, { substitute: { id: { isNull: false } } }] }, read: true })
	export class Person {
		name = def.stringColumn().notNull().unique()
		status = def.stringColumn()
		doctor = def.oneHasOneInverse(Doctor, 'person')
		substitute = def.oneHasOneInverse(Doctor, 'substitute')
	}

	@acl.allow(all, { read: true })
	export class Doctor {
		person = def.oneHasOne(Person, 'doctor')
		substitute = def.oneHasOne(Person, 'substitute')
	}

	@acl.allow(all, { read: true })
	export class Room {
		label = def.stringColumn().notNull().unique()
		visits = def.oneHasMany(Visit, 'room')
	}

	@acl.allow(all, { read: true })
	export class Visit {
		label = def.stringColumn().notNull().unique()
		room = def.manyHasOne(Room, 'visits')
		doctor = def.manyHasOne(Doctor)
		author = def.manyHasOne(Person)
	}
}

namespace ContactModel {
	export const reader = acl.createRole('reader')

	@acl.allow(reader, { read: true })
	export class Customer {
		name = def.stringColumn().notNull().unique()
		contacts = def.oneHasMany(Contact, 'customer')
	}

	@def.View(`SELECT CASE WHEN name = 'hidden' THEN NULL ELSE id END AS id, name, id AS customer_id FROM customer`)
	@acl.allow(reader, { when: { id: { isNull: false } }, read: true })
	export class Contact {
		name = def.stringColumn()
		customer = def.manyHasOne(Customer, 'contacts')
	}
}

const readable: Record<string, string[]> = {
	doctors: ['a doctor ok', 'b doctor no', 'c plain ok'],
	readyDoctors: ['a doctor ok'],
	notDoctors: ['a doctor ok', 'c plain ok', 'd plain no'],
	substitutes: ['a doctor ok', 'c plain ok'],
}
const ways: Record<string, { filter: (person: string) => string; people: Record<string, string> }> = {
	'over the doctor': { filter: person => `{ doctor: { person: ${person} } }`, people: { '4': 'a doctor ok', '3': 'b doctor no' } },
	'over the author': {
		filter: person => `{ author: ${person} }`,
		people: { '4': 'a doctor ok', '3': 'b doctor no', '2': 'c plain ok', '1': 'd plain no' },
	},
}
const cases = Object.keys(readable).flatMap(role => Object.keys(ways).map(way => [role, way] as const))

describe.each([{ useExistsInHasManyFilter: true }, { useExistsInHasManyFilter: false }])(
	'a rule met by the way to the row, useExistsInHasManyFilter: $useExistsInHasManyFilter',
	({ useExistsInHasManyFilter }) => {
		let tester: Awaited<ReturnType<typeof createTester>>
		const tokens = new Map<string, string>()

		beforeAll(async () => {
			tester = await createTester({ ...createSchema(ReceptionModel), settings: { content: { useExistsInHasManyFilter } } })
			for (const role of Object.keys(readable)) {
				const email = `way-${role.toLowerCase()}-${useExistsInHasManyFilter}-${Date.now()}@example.com`
				const identityId = await tester.tenant.signUp(email)
				tokens.set(role, await tester.tenant.signIn(email))
				await tester.tenant.addProjectMember(identityId, tester.projectSlug, { role, variables: [] })
			}
			const visit = (label: string, name: string, isDoctor: boolean) => `
				p${label}: createPerson(data: { name: "${name}", status: "${name.slice(-2)}" ${isDoctor ? ', doctor: { create: {} }' : ''} }) { ok }
				v${label}: createVisit(data: { label: "${label}", room: { create: { label: "${label}" } }, author: { connect: { name: "${name}" } } }) { ok }`
			const response = await tester(`mutation {
				${visit('4', 'a doctor ok', true)} ${visit('3', 'b doctor no', true)} ${visit('2', 'c plain ok', false)} ${visit('1', 'd plain no', false)}
				d4: updateVisit(by: { label: "4" }, data: { doctor: { connect: { person: { name: "a doctor ok" } } } }) { ok errorMessage }
				d3: updateVisit(by: { label: "3" }, data: { doctor: { connect: { person: { name: "b doctor no" } } } }) { ok errorMessage }
			}`).expect(200)
			expect(response.body.data.d3).toEqual({ ok: true, errorMessage: null })
		})

		const read = async (role: string, query: string) => {
			const response = await tester(query, { authorizationToken: tokens.get(role) }).expect(200)
			return response.body.data
		}
		const labels = (rows: { label: string }[]) => rows.map(it => it.label).sort()

		test.each(cases)('a filter tests only a readable person, %s, %s', async (role, way) => {
			const { filter, people } = ways[way]
			for (const name of ['a doctor ok', 'b doctor no', 'c plain ok', 'd plain no']) {
				const where = filter(`{ name: { eq: "${name}" } }`)
				const matching = Object.keys(people).filter(it => people[it] === name && readable[role].includes(name))
				const others = Object.keys(people).filter(it => !matching.includes(it))
				const data = await read(
					role,
					`{
						visits: listVisit(filter: ${where}) { label }
						count: paginateVisit(filter: ${where}) { pageInfo { totalCount } }
						others: listVisit(filter: { and: [${filter('{ id: { isNull: false } }')}, { not: ${where} }] }) { label }
						rooms: listRoom(filter: { visits: ${where} }) { label }
						nested: listRoom(orderBy: [{ label: asc }]) { visits(filter: ${where}) { label } }
						nestedCount: listRoom(orderBy: [{ label: asc }]) { paginateVisits(filter: ${where}) { pageInfo { totalCount } } }
					}`,
				)
				expect(labels(data.visits)).toEqual(matching)
				expect(data.count.pageInfo.totalCount).toBe(matching.length)
				expect(labels(data.others)).toEqual(others.filter(it => readable[role].includes(people[it])))
				expect(labels(data.rooms)).toEqual(matching)
				expect(data.nested.flatMap((it: { visits: { label: string }[] }) => labels(it.visits))).toEqual(matching)
				expect(
					data.nestedCount.reduce(
						(sum: number, it: { paginateVisits: { pageInfo: { totalCount: number } } }) => sum + it.paginateVisits.pageInfo.totalCount,
						0,
					),
				)
					.toBe(matching.length)
			}
		})

		test.each(cases)('an unreadable person has no place in the order, %s, %s', async (role, way) => {
			const { filter, people } = ways[way]
			const name = (label: string) => readable[role].includes(people[label]) ? people[label] : 'z'
			const order = (all: string[]) => [...all].sort((a, b) => name(a).localeCompare(name(b)) || a.localeCompare(b))
			const orderBy = `[${filter('{ name: asc }')}, { label: asc }]`
			const data = await read(
				role,
				`{
				all: listVisit(orderBy: ${orderBy}) { label }
				page: paginateVisit(orderBy: ${orderBy}, first: 2) { edges { node { label } } }
			}`,
			)
			expect(data.all.map((it: { label: string }) => it.label)).toEqual(order(['1', '2', '3', '4']))
			expect(data.page.edges.map((it: { node: { label: string } }) => it.node.label)).toEqual(order(['1', '2', '3', '4']).slice(0, 2))
		})
	},
)

test.each([{ useExistsInHasManyFilter: true }, { useExistsInHasManyFilter: false }])(
	'a rule that only needs a row still hides a row of a view without an id, useExistsInHasManyFilter: $useExistsInHasManyFilter',
	async ({ useExistsInHasManyFilter }) => {
		const tester = await createTester({ ...createSchema(ContactModel), settings: { content: { useExistsInHasManyFilter } } })
		const email = `contact-${useExistsInHasManyFilter}-${Date.now()}@example.com`
		const identityId = await tester.tenant.signUp(email)
		const authorizationToken = await tester.tenant.signIn(email)
		await tester.tenant.addProjectMember(identityId, tester.projectSlug, { role: 'reader', variables: [] })
		await tester(`mutation { a: createCustomer(data: { name: "hidden" }) { ok } b: createCustomer(data: { name: "visible" }) { ok } }`).expect(200)

		const response = await tester(
			`{
				hidden: listCustomer(filter: { contacts: { name: { eq: "hidden" } } }) { name }
				visible: listCustomer(filter: { contacts: { name: { eq: "visible" } } }) { name }
			}`,
			{ authorizationToken },
		).expect(200)
		expect(response.body.data).toEqual({ hidden: [], visible: [{ name: 'visible' }] })
	},
)
