import { beforeAll, describe, expect, test } from 'bun:test'
import { createTester } from '../../src/tester.js'
import { AclDefinition as acl, createSchema, SchemaDefinition as def } from '@contember/schema-definition'

// A nested write over a relation whose key is in the written row asks the read rule of the related row. A role without any read
// rule on the related entity writes blindly, decided by the rule of the write alone.

namespace HiddenRowModel {
	export const reader = acl.createRole('reader')
	export const blind = acl.createRole('blind')
	export const never = acl.createRole('never')
	export const hiddenLink = acl.createRole('hiddenLink')
	export const closed = acl.createRole('closed')
	export const behind = acl.createRole('behind')
	export const roles = [reader, blind, never, hiddenLink, closed, behind]

	@acl.allow([reader, blind, never, behind], { read: true, update: true, create: true })
	@acl.allow(hiddenLink, { read: ['title'], update: true })
	@acl.allow(closed, { read: ['title'] })
	@acl.allow(closed, { when: { status: { eq: 'open' } }, update: true })
	export class Note {
		title = def.stringColumn().notNull().unique()
		status = def.stringColumn()
		client = def.manyHasOne(Client, 'notes').setNullOnDelete()
		detail = def.oneHasOne(Detail, 'note').setNullOnDelete()
		draft = def.oneHasOne(Draft).setNullOnDelete().removeOrphan()
		card = def.oneHasOne(Card, 'note').setNullOnDelete()
	}

	@acl.allow(reader, { when: { or: [{ isPublic: { eq: true } }, { notes: { status: { eq: 'opens client' } } }] }, read: true })
	@acl.allow(never, { when: { id: { never: true } }, read: true })
	@acl.allow([hiddenLink, closed], { when: { isPublic: { eq: true } }, read: true })
	@acl.allow(behind, { when: { isPublic: { eq: true } }, through: true, read: true })
	@acl.allow(roles, { update: true })
	@acl.allow([reader, blind, never, hiddenLink, behind], { create: true })
	@acl.allow(closed, { when: { isPublic: { eq: true } }, create: true })
	export class Client {
		name = def.stringColumn().notNull().unique()
		isPublic = def.boolColumn().notNull()
		text = def.stringColumn()
		notes = def.oneHasMany(Note, 'client')
	}

	@acl.allow([reader, closed], { when: { isPublic: { eq: true } }, read: true })
	@acl.allow(never, { when: { id: { never: true } }, read: true })
	@acl.allow(roles, { update: true, create: true, delete: true })
	export class Detail {
		name = def.stringColumn().notNull().unique()
		isPublic = def.boolColumn().notNull()
		text = def.stringColumn()
		note = def.oneHasOneInverse(Note, 'detail')
	}

	@acl.allow([reader, closed], { when: { isPublic: { eq: true } }, read: true })
	@acl.allow(roles, { delete: true })
	export class Draft {
		name = def.stringColumn().notNull().unique()
		isPublic = def.boolColumn().notNull()
	}

	@acl.allow(closed, { when: { isPublic: { eq: true } }, read: true, create: true })
	export class Card {
		name = def.stringColumn().notNull().unique()
		isPublic = def.boolColumn().notNull()
		note = def.oneHasOneInverse(Note, 'card').notNull()
	}
}

describe('nested write to a related row the role may not read', () => {
	let tester: Awaited<ReturnType<typeof createTester>>
	const tokens = new Map<string, string>()
	let counter = 0

	beforeAll(async () => {
		tester = await createTester(createSchema(HiddenRowModel))
		for (const roles of [['reader'], ['blind'], ['never'], ['hiddenLink'], ['closed'], ['behind'], ['reader', 'blind']]) {
			const response = await tester(
				`mutation($project: String!, $memberships: [MembershipInput!]!) {
					createApiKey(projectSlug: $project, memberships: $memberships, description: "test") { ok result { apiKey { token } } }
				}`,
				{ path: '/tenant', variables: { project: tester.projectSlug, memberships: roles.map(role => ({ role, variables: [] })) } },
			)
			tokens.set(roles.join('+'), response.body.data.createApiKey.result.apiKey.token)
		}
	})

	/** A note with one row behind each relation; returns what the role gets for the update and what is stored after it. */
	const updateNote = async (role: string, isPublic: boolean, data: (name: string) => string, note = '') => {
		const name = `n${counter++}`
		const related = `name: "${name}", isPublic: ${isPublic}`
		const created = await tester(`mutation {
			createNote(data: {
				title: "${name}", ${note}
				client: { create: { ${related} } }, detail: { create: { ${related} } }, draft: { create: { ${related} } }
			}) { ok errorMessage }
		}`)
		expect(created.body.data.createNote).toEqual({ ok: true, errorMessage: null })

		const response = await tester(
			`mutation { updateNote(by: { title: "${name}" }, data: { ${data(name)} }) { ok errors { type } } }`,
			{ authorizationToken: tokens.get(role) },
		)
		expect(response.body.errors ?? []).toEqual([])
		const stored = await tester(`{
			getNote(by: { title: "${name}" }) { client { name text } detail { name text } draft { name } }
			detail: getDetail(by: { name: "${name}" }) { name }
			draft: getDraft(by: { name: "${name}" }) { name }
		}`)
		const { getNote, detail, draft } = stored.body.data
		const { ok, errors } = response.body.data.updateNote
		return { ok, errors: errors.map((it: { type: string }) => it.type), stored: { ...getNote, isDetailStored: !!detail, isDraftStored: !!draft }, name }
	}
	const refused = (name: string) => ({
		ok: false,
		errors: ['NotFoundOrDenied'],
		name,
		stored: { client: { name, text: null }, detail: { name, text: null }, draft: { name }, isDetailStored: true, isDraftStored: true },
	})
	const upsert = (name: string) => `{ upsert: { update: { text: "changed" }, create: { name: "${name} new", isPublic: true, text: "created" } } }`

	describe.each(['client', 'detail'])('update and upsert of "%s"', relation => {
		const update = () => `${relation}: { update: { text: "changed" } }`

		test.each(['reader', 'never', 'reader+blind'])('role "%s" with a read rule that does not hold is refused and nothing changes', async role => {
			const updated = await updateNote(role, false, update)
			expect(updated).toEqual(refused(updated.name))

			const upserted = await updateNote(role, false, name => `${relation}: ${upsert(name)}`)
			expect(upserted).toEqual(refused(upserted.name))
		})

		test('a role that reads the row writes to it', async () => {
			for (const role of ['reader', 'reader+blind']) {
				expect(await updateNote(role, true, update)).toMatchObject({ ok: true, stored: { [relation]: { text: 'changed' } } })
				const upserted = await updateNote(role, true, name => `${relation}: ${upsert(name)}`)
				expect(upserted).toMatchObject({ ok: true, stored: { [relation]: { name: upserted.name, text: 'changed' } } })
			}
		})

		test('a role without any read rule writes to it', async () => {
			expect(await updateNote('blind', false, update)).toMatchObject({ ok: true, stored: { [relation]: { text: 'changed' } } })
			const upserted = await updateNote('blind', false, name => `${relation}: ${upsert(name)}`)
			expect(upserted).toMatchObject({ ok: true, stored: { [relation]: { name: upserted.name, text: 'changed' } } })
		})

		test('a role may create a row it can not read', async () => {
			const updated = await updateNote('reader', false, name => `${relation}: { create: { name: "${name} new", isPublic: false } }`)
			expect(updated).toMatchObject({ ok: true, stored: { [relation]: { name: `${updated.name} new` } } })
		})
	})

	test('a role that may not read the link writes over it to a row it reads', async () => {
		expect(await updateNote('hiddenLink', true, () => 'client: { update: { text: "changed" } }')).toMatchObject({
			ok: true,
			stored: { client: { text: 'changed' } },
		})
	})

	test('a read rule that applies only behind relations counts', async () => {
		const update = () => 'client: { update: { text: "changed" } }'
		expect(await updateNote('behind', true, update)).toMatchObject({ ok: true, stored: { client: { text: 'changed' } } })
		const hidden = await updateNote('behind', false, update)
		expect(hidden).toEqual(refused(hidden.name))
	})

	test('the read rule is asked before the same save changes the row that opens it', async () => {
		const save = () => 'status: "closed", client: { update: { text: "changed" } }'
		expect(await updateNote('reader', false, save, 'status: "opens client",')).toMatchObject({ ok: true, stored: { client: { text: 'changed' } } })

		const openAndWrite = () => 'status: "opens client", client: { update: { text: "changed" } }'
		const opened = await updateNote('reader', false, openAndWrite)
		expect(opened).toEqual(refused(opened.name))
	})

	test('delete of a related row and removal of an orphan ask the read rule too', async () => {
		for (const operation of ['detail: { delete: true }', 'draft: { disconnect: true }', 'draft: { delete: true }']) {
			const hidden = await updateNote('reader', false, () => operation)
			expect(hidden).toEqual(refused(hidden.name))
		}
		expect(await updateNote('reader', true, () => 'detail: { delete: true }')).toMatchObject({ ok: true, stored: { isDetailStored: false } })
		expect(await updateNote('reader', true, () => 'draft: { disconnect: true }')).toMatchObject({ ok: true, stored: { isDraftStored: false } })
		expect(await updateNote('blind', false, () => 'detail: { delete: true }')).toMatchObject({ ok: true, stored: { isDetailStored: false } })
		expect(await updateNote('blind', false, () => 'draft: { delete: true }')).toMatchObject({ ok: true, stored: { isDraftStored: false } })
	})

	test.each([
		'client: { update: { text: "changed" } }',
		'client: { upsert: { update: { text: "changed" }, create: { name: "NEW", isPublic: true } } }',
		'detail: { update: { text: "changed" } }',
		'detail: { upsert: { update: { text: "changed" }, create: { name: "NEW", isPublic: true } } }',
		'detail: { delete: true }',
		'draft: { disconnect: true }',
		'draft: { delete: true }',
		// a create that fails: on a name that is taken, on its own rule
		'client: { upsert: { update: { text: "changed" }, create: { name: "TAKEN", isPublic: true } } }',
		'client: { upsert: { update: { text: "changed" }, create: { name: "NEW", isPublic: false } } }',
		'detail: { upsert: { update: { text: "changed" }, create: { name: "TAKEN", isPublic: true } } }',
		// the related row has to have a note, so it can not be left without one
		'card: { disconnect: true }',
		'card: { create: { name: "NEW", isPublic: true } }',
		'card: { create: { name: "TAKEN", isPublic: true } }',
	])('a role that may not write the link gets the same refusal with a hidden row as without any, %s', async operation => {
		const send = async (related: string) => {
			const name = `n${counter++}`
			const relation = operation.split(':')[0]
			await tester(
				`mutation { createNote(data: { title: "${name}" ${related && `, ${relation}: { create: { name: "${name}", ${related} } }`} }) { ok } }`,
			).expect(200)
			await tester(
				`mutation { createNote(data: { title: "${name} other", ${relation}: { create: { name: "${name} taken", isPublic: true } } }) { ok } }`,
			)
				.expect(200)
			const response = await tester(
				`mutation { updateNote(by: { title: "${name}" }, data: { ${operation.replace('NEW', `${name} new`).replace('TAKEN', `${name} taken`)} }) {
					ok errorMessage errors { type message path { __typename } }
				} }`,
				{ authorizationToken: tokens.get('closed') },
			).expect(200)
			return JSON.parse(JSON.stringify(response.body).replaceAll(name, 'NAME'))
		}
		const none = await send('')
		expect(none.data.updateNote.ok).toBe(false)
		expect(await send('isPublic: false')).toEqual(none)
	})
})
