import { beforeAll, describe, expect, test } from 'bun:test'
import { createTester } from '../../src/tester.js'
import { AclDefinition as acl, createSchema, SchemaDefinition as def } from '@contember/schema-definition'

// The permission of a related row does not allow taking it from another row that requires it, as the write sent for the related row is refused too.

namespace RequiredRowModel {
	export const editor = acl.createRole('editor')
	export const placer = acl.createRole('placer')
	export const visitor = acl.createRole('visitor')
	export const follower = acl.createRole('follower')

	@acl.allow([editor, placer], { read: true, update: true })
	export class City {
		name = def.stringColumn().notNull().unique()
		parks = def.oneHasMany(Park, 'city')
	}

	// The editor may not update a park, so only the permission of the location allows its writes. The visitor may update neither.
	@acl.allow([editor, placer, follower], { read: true })
	@acl.allow(visitor, { when: { name: { endsWith: '-empty' } }, read: true })
	@acl.allow([editor, visitor, follower], { when: { id: { never: true } }, update: true })
	@acl.allow(placer, { update: ['location'] })
	export class Park {
		name = def.stringColumn().notNull().unique()
		city = def.manyHasOne(City, 'parks')
		// Written before the location, as the fields are written in this order.
		twin = def.manyHasOne(Park)
		location = def.oneHasOneInverse(Location, 'park').notNull()
		sign = def.oneHasOneInverse(Sign, 'park')
	}

	@acl.allow([editor, placer, visitor], { read: true, create: true })
	@acl.allow([editor, placer], { when: { branch: { eq: 'own' } }, update: true })
	@acl.allow(visitor, { when: { id: { never: true } }, update: true })
	@acl.allow(follower, { create: true, update: true })
	// The follower sees a location only through the key location of the twin of its park.
	@acl.allow(follower, { when: { or: [{ branch: { eq: 'key' } }, { park: { twin: { location: { branch: { eq: 'key' } } } } }] }, read: true })
	export class Location {
		name = def.stringColumn().notNull().unique()
		branch = def.stringColumn()
		park = def.oneHasOne(Park, 'location')
	}

	@acl.allow([editor, placer], { read: true, update: true })
	export class Sign {
		name = def.stringColumn().notNull().unique()
		park = def.oneHasOne(Park, 'sign')
	}

	@acl.allow(editor, { read: true, delete: true })
	@acl.allow(editor, { when: { id: { never: true } }, update: true })
	export class Member {
		name = def.stringColumn().notNull().unique()
		card = def.oneHasOneInverse(Card, 'member').notNull()
	}

	@acl.allow(editor, { read: true, update: true })
	export class Card {
		name = def.stringColumn().notNull().unique()
		member = def.oneHasOne(Member, 'card').removeOrphan()
	}
}

let tester: Awaited<ReturnType<typeof createTester>>
let authorizationToken: string
let placerToken: string
let visitorToken: string
let followerToken: string
let counter = 0

const signIn = async (role: string): Promise<string> => {
	const email = `${role}-${Date.now()}@example.com`
	const identityId = await tester.tenant.signUp(email)
	const token = await tester.tenant.signIn(email)
	await tester.tenant.addProjectMember(identityId, tester.projectSlug, { role, variables: [] })
	return token
}

beforeAll(async () => {
	tester = await createTester(createSchema(RequiredRowModel))
	authorizationToken = await signIn('editor')
	placerToken = await signIn('placer')
	visitorToken = await signIn('visitor')
	followerToken = await signIn('follower')
})

/** The park `<id>-full` has the location `<id>-taken` and a sign, `<id>-empty` has neither, `<id>-free` is a location without a park. */
const createParks = async (): Promise<string> => {
	const id = `p${counter++}`
	const response = await tester(`mutation {
		city: createCity(data: { name: "${id}" }) { ok }
		full: createPark(data: {
			name: "${id}-full", city: { connect: { name: "${id}" } }
			location: { create: { name: "${id}-taken", branch: "own" } }, sign: { create: { name: "${id}" } }
		}) { ok }
		empty: createPark(data: { name: "${id}-empty", city: { connect: { name: "${id}" } }, location: { create: { name: "${id}-gone" } } }) { ok }
		gone: deleteLocation(by: { name: "${id}-gone" }) { ok }
		free: createLocation(data: { name: "${id}-free", branch: "own" }) { ok }
	}`).expect(200)
	const ok = { ok: true }
	expect(response.body.data).toEqual({ city: ok, full: ok, empty: ok, gone: ok, free: ok })
	return id
}

const send = async (mutation: string, token?: string): Promise<string> => {
	const response = await tester(`mutation { result: ${mutation} { ok errors { type } } }`, token === undefined ? {} : { authorizationToken: token })
	expect(response.body.errors).toBeUndefined()
	const { ok, errors } = response.body.data.result
	return ok ? 'ok' : errors.map((it: { type: string }) => it.type).join()
}

const parks = async (id: string): Promise<Record<string, string | undefined>> => {
	const response = await tester(`query {
		full: getPark(by: { name: "${id}-full" }) { location { name } sign { name } }
		empty: getPark(by: { name: "${id}-empty" }) { location { name } sign { name } }
	}`).expect(200)
	const { full, empty } = response.body.data
	return { full: full.location?.name, empty: empty.location?.name, sign: full.sign ? 'full' : 'empty' }
}

const connect = (name: string) => `location: { connect: { name: "${name}" } }`
const connectOrCreate = (name: string) =>
	`location: { connectOrCreate: { connect: { name: "${name}" }, create: { name: "${name}", branch: "own" } } }`
const overPark = (id: string, park: string, data: string) => `updatePark(by: { name: "${id}-${park}" }, data: { ${data} })`
const overCity = (id: string, park: string, data: string) =>
	`updateCity(by: { name: "${id}" }, data: { parks: [{ update: { by: { name: "${id}-${park}" }, data: { ${data} } } }] })`

describe.each([{ operation: 'connect', input: connect }, { operation: 'connectOrCreate', input: connectOrCreate }])('$operation', ({ input }) => {
	describe.each([{ way: 'a park', over: overPark }, { way: 'a park of a city', over: overCity }])('over $way', ({ over }) => {
		test('a location another park requires is refused', async () => {
			const id = await createParks()
			expect(await send(over(id, 'empty', input(`${id}-taken`)), authorizationToken)).toBe('NotFoundOrDenied')
			expect(await parks(id)).toEqual({ full: `${id}-taken`, empty: undefined, sign: 'full' })
		})

		test('a park that has a location takes a free one, not one another park requires', async () => {
			const id = await createParks()
			await tester(`mutation { createLocation(data: { name: "${id}-old", branch: "own", park: { connect: { name: "${id}-empty" } } }) { ok } }`)
				.expect(200)
			expect(await send(over(id, 'empty', input(`${id}-taken`)), authorizationToken)).toBe('NotFoundOrDenied')
			expect(await parks(id)).toEqual({ full: `${id}-taken`, empty: `${id}-old`, sign: 'full' })
			expect(await send(over(id, 'empty', input(`${id}-free`)), authorizationToken)).toBe('ok')
			expect(await parks(id)).toEqual({ full: `${id}-taken`, empty: `${id}-free`, sign: 'full' })
		})

		test('a location without a park is connected', async () => {
			const id = await createParks()
			expect(await send(over(id, 'empty', input(`${id}-free`)), authorizationToken)).toBe('ok')
			expect(await parks(id)).toEqual({ full: `${id}-taken`, empty: `${id}-free`, sign: 'full' })
		})

		test('the location the park already has changes nothing', async () => {
			const id = await createParks()
			expect(await send(over(id, 'full', input(`${id}-taken`)), authorizationToken)).toBe('ok')
			expect(await parks(id)).toEqual({ full: `${id}-taken`, empty: undefined, sign: 'full' })
		})
	})

	test('a role that may update the park is not asked', async () => {
		const id = await createParks()
		expect(await send(overPark(id, 'empty', input(`${id}-taken`)))).toBe('ok')
		expect(await parks(id)).toEqual({ full: undefined, empty: `${id}-taken`, sign: 'full' })
	})
})

test('connectOrCreate of a location that does not exist creates it', async () => {
	const id = await createParks()
	expect(await send(overPark(id, 'empty', connectOrCreate(`${id}-new`)), authorizationToken)).toBe('ok')
	expect(await parks(id)).toEqual({ full: `${id}-taken`, empty: `${id}-new`, sign: 'full' })
})

test('one taken location refuses the whole update, an unused operation sent as null does not', async () => {
	const id = await createParks()
	const sign = `sign: { connect: { name: "${id}" } }`
	expect(await send(overPark(id, 'empty', `${sign}, ${connect(`${id}-taken`)}`), authorizationToken)).toBe('NotFoundOrDenied')
	expect(await parks(id)).toEqual({ full: `${id}-taken`, empty: undefined, sign: 'full' })
	const unused = `location: { connect: null, connectOrCreate: { connect: { name: "${id}-free" }, create: { name: "${id}-free", branch: "own" } } }`
	expect(await send(overPark(id, 'empty', `sign: null, ${unused}`), authorizationToken)).toBe('ok')
	expect(await parks(id)).toEqual({ full: `${id}-taken`, empty: `${id}-free`, sign: 'full' })
})

test('a row no park requires is moved, as when sent for that row', async () => {
	const id = await createParks()
	expect(await send(overPark(id, 'empty', `sign: { connect: { name: "${id}" } }`), authorizationToken)).toBe('ok')
	expect(await parks(id)).toEqual({ full: `${id}-taken`, empty: undefined, sign: 'empty' })
})

test('sent for the location, a taken one is refused and a free one is connected', async () => {
	const id = await createParks()
	const direct = (name: string) => `updateLocation(by: { name: "${name}" }, data: { park: { connect: { name: "${id}-empty" } } })`
	expect(await send(direct(`${id}-taken`), authorizationToken)).toBe('NotNullConstraintViolation')
	expect(await send(direct(`${id}-free`), authorizationToken)).toBe('ok')
})

test('a write before the refused one is rolled back', async () => {
	const id = await createParks()
	const item = (data: string) => `{ update: { by: { name: "${id}-empty" }, data: { ${data} } } }`
	const items = [item(`sign: { connect: { name: "${id}" } }`), item(connect(`${id}-taken`))]
	expect(await send(`updateCity(by: { name: "${id}" }, data: { parks: [${items.join()}] })`, authorizationToken)).toBe('NotFoundOrDenied')
	expect(await parks(id)).toEqual({ full: `${id}-taken`, empty: undefined, sign: 'full' })
})

test('a location the same update gave to another park is refused', async () => {
	const id = await createParks()
	await tester(`mutation { updatePark(by: { name: "${id}-empty" }, data: { twin: { connect: { name: "${id}-full" } } }) { ok } }`).expect(200)
	const free = connect(`${id}-free`)
	expect(await send(overPark(id, 'empty', `twin: { update: { ${free} } }, ${free}`), authorizationToken)).toBe('NotFoundOrDenied')
	expect(await parks(id)).toEqual({ full: `${id}-taken`, empty: undefined, sign: 'full' })
})

test('a role that may update the location of the park takes it also with another relation in the update', async () => {
	const id = await createParks()
	const data = `sign: { connect: { name: "${id}" } }, ${connect(`${id}-taken`)}`
	expect(await send(overPark(id, 'empty', data), placerToken)).toBe('ok')
	expect(await parks(id)).toEqual({ full: undefined, empty: `${id}-taken`, sign: 'empty' })
})

test.each([connect, connectOrCreate])('a role that may not update a location does not learn whether it is taken', async input => {
	const id = await createParks()
	const answer = async (name: string) => {
		const response = await tester(
			`mutation { updatePark(by: { name: "${id}-empty" }, data: { ${input(name)} }) {
				ok errorMessage errors { type message paths { ... on _FieldPathFragment { field } } }
			} }`,
			{ authorizationToken: visitorToken },
		)
		expect(response.body.data.updatePark.ok).toBe(false)
		return JSON.stringify(response.body).replaceAll(name, 'name')
	}
	expect(await answer(`${id}-taken`)).toBe(await answer(`${id}-free`))
})

test('a card is taken from a member that is removed without it, as when sent for the card', async () => {
	const id = `m${counter++}`
	const create = (name: string) => `${name}: createMember(data: { name: "${id}-${name}", card: { create: { name: "${id}-${name}" } } }) { ok }`
	await tester(`mutation { ${['a', 'b', 'c', 'd'].map(create).join(' ')} }`).expect(200)
	expect(await send(`updateMember(by: { name: "${id}-b" }, data: { card: { connect: { name: "${id}-a" } } })`, authorizationToken)).toBe('ok')
	expect(await send(`updateCard(by: { name: "${id}-c" }, data: { member: { connect: { name: "${id}-d" } } })`, authorizationToken)).toBe('ok')
	const response = await tester(`query { listMember(filter: { name: { startsWith: "${id}" } }, orderBy: [{ name: asc }]) { name card { name } } }`)
	expect(response.body.data.listMember).toEqual([
		{ name: `${id}-b`, card: { name: `${id}-a` } },
		{ name: `${id}-d`, card: { name: `${id}-c` } },
	])
})

test.each([connect, connectOrCreate])('a taken location the role sees only through the one it replaces is refused', async input => {
	const id = await createParks()
	const response = await tester(`mutation {
		key: createLocation(data: { name: "${id}-key", branch: "key", park: { connect: { name: "${id}-empty" } } }) { ok }
		twin: updatePark(by: { name: "${id}-full" }, data: { twin: { connect: { name: "${id}-empty" } } }) { ok }
	}`).expect(200)
	expect(response.body.data).toEqual({ key: { ok: true }, twin: { ok: true } })
	expect(await send(overPark(id, 'empty', input(`${id}-taken`)), followerToken)).toBe('NotFoundOrDenied')
	expect(await parks(id)).toEqual({ full: `${id}-taken`, empty: `${id}-key`, sign: 'full' })
})
