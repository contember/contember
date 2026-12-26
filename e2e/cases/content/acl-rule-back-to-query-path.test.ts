import { beforeAll, describe, expect, test } from 'bun:test'
import { createTester } from '../../src/tester'
import { AclDefinition as acl, createSchema, SchemaDefinition as def } from '@contember/schema-definition'

// The rule of a locale and of a sign leads back over their park to its place. A query that came to the park from that place
// has met the rule of a locale. It has not met the rule of a sign, which leads to the place of another park.
// The rule of a line goes one relation further, the one of a badge as far as the region. The one of an office ends at the park.

namespace ParkModel {
	export const reader = acl.createRole('reader')

	@acl.allow(reader, { read: true })
	export class Region {
		places = def.oneHasMany(Place, 'region')
	}

	@acl.allow(reader, { read: true })
	export class Place {
		region = def.manyHasOne(Region, 'places')
		park = def.oneHasOne(Park, 'place')
	}

	@acl.allow(reader, { read: true })
	export class Tour {
		parks = def.manyHasMany(Park, 'tours')
	}

	@acl.allow(reader, { read: true })
	export class Guide {
		park = def.manyHasOne(Park, 'guides')
	}

	@acl.allow(reader, { read: true })
	export class Park {
		name = def.stringColumn().notNull().unique()
		place = def.oneHasOneInverse(Place, 'park')
		guides = def.oneHasMany(Guide, 'park')
		twin = def.manyHasOne(Park, 'twins')
		twins = def.oneHasMany(Park, 'twin')
		locales = def.oneHasMany(Locale, 'park')
		signs = def.oneHasMany(Sign, 'park')
		tours = def.manyHasManyInverse(Tour, 'parks')
		badges = def.oneHasMany(Badge, 'park')
		remarks = def.oneHasMany(Remark, 'park')
		drafts = def.oneHasMany(Draft, 'park')
		notes = def.oneHasMany(Note, 'park')
		office = def.oneHasOneInverse(Office, 'park')
	}

	@acl.allow(reader, { when: { park: { place: { id: { isNull: false } } } }, read: true })
	export class Locale {
		park = def.manyHasOne(Park, 'locales').notNull()
		text = def.stringColumn()
		lines = def.oneHasMany(Line, 'locale')
	}

	@acl.allow(reader, { when: { locale: { park: { place: { id: { isNull: false } } } } }, read: true })
	export class Line {
		locale = def.manyHasOne(Locale, 'lines').notNull()
	}

	@acl.allow(reader, { when: { park: { place: { region: { id: { isNull: false } } } } }, read: true })
	export class Badge {
		park = def.manyHasOne(Park, 'badges').notNull()
	}

	@acl.allow(reader, { read: ['kind'] })
	@acl.allow(reader, { when: { park: { place: { id: { isNull: false } } } }, read: ['text'] })
	export class Remark {
		park = def.manyHasOne(Park, 'remarks').notNull()
		kind = def.stringColumn()
		text = def.stringColumn()
	}

	@acl.allow(reader, { when: { park: { place: { id: { isNull: false } } }, deletedAt: { isNull: true } }, read: true })
	export class Draft {
		park = def.manyHasOne(Park, 'drafts').notNull()
		deletedAt = def.dateTimeColumn()
		text = def.stringColumn()
	}

	@acl.allow(reader, { when: { text: { eq: 'x' } }, read: true })
	export class Note {
		park = def.manyHasOne(Park, 'notes').notNull()
		text = def.stringColumn()
		lines = def.oneHasMany(NoteLine, 'note')
	}

	@acl.allow(reader, { when: { note: { park: { place: { id: { isNull: false } } } } }, read: true })
	export class NoteLine {
		note = def.manyHasOne(Note, 'lines').notNull()
	}

	@acl.allow(reader, { when: { park: { or: [{ name: { eq: 'other' } }, { id: { isNull: false } }] } }, read: true })
	export class Office {
		park = def.oneHasOne(Park, 'office').notNull()
		text = def.stringColumn()
	}

	@acl.allow(reader, { when: { park: { twin: { place: { id: { isNull: false } } } } }, read: true })
	export class Sign {
		park = def.manyHasOne(Park, 'signs').notNull()
		text = def.stringColumn()
	}
}

describe.each([{ useExistsInHasManyFilter: true }, { useExistsInHasManyFilter: false }])(
	'a rule that leads back to where the query came from, useExistsInHasManyFilter: $useExistsInHasManyFilter',
	({ useExistsInHasManyFilter }) => {
		let tester: Awaited<ReturnType<typeof createTester>>
		let authorizationToken: string

		beforeAll(async () => {
			tester = await createTester({ ...createSchema(ParkModel), settings: { content: { useExistsInHasManyFilter } } })
			const email = `park-${useExistsInHasManyFilter}-${Date.now()}@example.com`
			const identityId = await tester.tenant.signUp(email)
			authorizationToken = await tester.tenant.signIn(email)
			await tester.tenant.addProjectMember(identityId, tester.projectSlug, { role: 'reader', variables: [] })

			const place = 'place: { create: { region: { create: {} } } }'
			const twin = (name: string) => `twin: { connect: { name: "${name}" } }`
			const child = (list: string, text?: string) => `${list}: [{ create: { ${text ? `text: "${text}"` : ''} } }]`
			for (
				const park of [
					['no locale', place],
					['null locale', place, child('locales')],
					['x locale', place, child('notes', 'x'), 'locales: [{ create: { text: "x", lines: [{ create: {} }] } }]'],
					[
						'full',
						place,
						'notes: [{ create: { text: "x", lines: [{ create: {} }] } }]',
						child('badges'),
						child('remarks', 'x'),
						'office: { create: { text: "x" } }',
					],
					['no place, hidden remark', child('remarks', 'x')],
					['deleted draft', place, 'drafts: [{ create: { deletedAt: "2024-01-01T00:00:00Z", text: "x" } }]'],
					['no place', ''],
					['no place, hidden locale', child('locales', 'x')],
					['seen sign', place, twin('no locale'), child('signs', 'x')],
					['hidden sign', place, twin('no place'), child('signs', 'x')],
					['hidden null sign', place, twin('no place'), child('signs')],
					['no sign, placeless twin', place, twin('no place')],
				]
			) {
				const [name, ...content] = park
				const data = [`name: "${name}"`, 'guides: [{ create: {} }], tours: [{ create: {} }]', ...content.filter(it => it)].join(', ')
				const response = await tester(`mutation { createPark(data: { ${data} }) { ok errorMessage } }`).expect(200)
				expect(response.body.data).toEqual({ createPark: { ok: true, errorMessage: null } })
			}
		})

		const ask = async (from: 'Place' | 'Guide', filter: string): Promise<string[]> => {
			const response = await tester(`{ rows: list${from} { park(filter: { ${filter} }) { name } } }`, { authorizationToken }).expect(200)
			const rows: { park: { name: string } | null }[] = response.body.data.rows
			return rows.flatMap(it => it.park === null ? [] : [it.park.name]).sort()
		}

		const askFrom = async (selection: string): Promise<string[]> => {
			const response = await tester(`{ ${selection} }`, { authorizationToken }).expect(200)
			return [...JSON.stringify(response.body.data).matchAll(/"name":"([^"]*)"/g)].map(it => it[1]).sort()
		}

		const withoutLocale = ['deleted draft', 'full', 'hidden null sign', 'hidden sign', 'no locale', 'no sign, placeless twin', 'seen sign']
		const withPlace = [...withoutLocale, 'null locale', 'x locale'].sort()
		const all = [...withPlace, 'no place', 'no place, hidden locale', 'no place, hidden remark'].sort()
		const without = (names: string[], excluded: string) => names.filter(it => it !== excluded)

		test('the way back leads to the row the query came from', async () => {
			expect(await ask('Place', 'locales: { id: { isNull: true } }')).toEqual(withoutLocale)
			expect(await ask('Place', 'not: { locales: { id: { isNull: true } } }')).toEqual(['null locale', 'x locale'])
			expect(await ask('Place', 'locales: { text: { isNull: true } }')).toEqual([...withoutLocale, 'null locale'].sort())
			expect(await ask('Place', 'not: { locales: { text: { isNull: true } } }')).toEqual(['x locale'])
			expect(await ask('Place', 'locales: { text: { eq: "x" } }')).toEqual(['x locale'])
		})

		test('the way back goes over two relations of the filter', async () => {
			// A park without a locale has no locale without a line.
			expect(await ask('Place', 'locales: { lines: { id: { isNull: true } } }')).toEqual(['null locale'])
			expect(await ask('Place', 'locales: { lines: { id: { isNull: false } } }')).toEqual(['x locale'])
			expect(await ask('Guide', 'locales: { lines: { id: { isNull: false } } }')).toEqual(['x locale'])
			expect(await ask('Place', 'not: { locales: { lines: { id: { isNull: true } } } }')).toEqual(without(withPlace, 'null locale'))
		})

		test('the way back goes over a relation whose own rule asks for something else', async () => {
			expect(await ask('Place', 'notes: { lines: { id: { isNull: true } } }')).toEqual(['x locale'])
			expect(await ask('Place', 'notes: { lines: { id: { isNull: false } } }')).toEqual(['full'])
			expect(await ask('Place', 'not: { notes: { lines: { id: { isNull: true } } } }')).toEqual(without(withPlace, 'x locale'))
		})

		test('the way back goes over two nested selections', async () => {
			const parks = (filter: string) => askFrom(`listRegion { places { park(filter: { ${filter} }) { name } } }`)
			expect(await parks('badges: { id: { isNull: true } }')).toEqual(without(withPlace, 'full'))
			expect(await parks('locales: { id: { isNull: true } }')).toEqual(withoutLocale)
			expect(await parks('locales: { lines: { id: { isNull: true } } }')).toEqual(['null locale'])
		})

		test('the way back ends at the queried row, in an alternative of the rule', async () => {
			const filter = 'filter: { office: { id: { isNull: true } } }'
			expect(await askFrom(`listPark(${filter}) { name }`)).toEqual(without(all, 'full'))
			expect(await askFrom(`listTour { parks(${filter}) { name } }`)).toEqual(without(all, 'full'))
			expect(await askFrom(`listPark(filter: { office: { text: { isNull: true } } }) { name }`)).toEqual(without(all, 'full'))
		})

		test('the rule of a column leads back to the row the query came from', async () => {
			expect(await ask('Place', 'remarks: { text: { isNull: true } }')).toEqual(without(withPlace, 'full'))
			expect(await ask('Place', 'remarks: { text: { eq: "x" } }')).toEqual(['full'])
			expect(await ask('Guide', 'remarks: { text: { eq: "x" } }')).toEqual(['full'])
		})

		const conditions = (list: string) => [
			`${list}: { id: { isNull: true } }`,
			`not: { ${list}: { id: { isNull: true } } }`,
			`${list}: { text: { isNull: true } }`,
			`not: { ${list}: { text: { isNull: true } } }`,
			`${list}: { text: { eq: "x" } }`,
			`not: { ${list}: { text: { eq: "x" } } }`,
			`${list}: { id: { isNull: false } }`,
		]

		test.each(conditions('locales'))('a query that came over another relation has not met the rule: %s', async filter => {
			const found = await ask('Guide', filter)
			expect(found.includes('no place, hidden locale')).toBe(found.includes('no place'))
		})

		test.each(conditions('signs'))('the way back leads to another row, whose place may be missing: %s', async filter => {
			const found = await ask('Place', filter)
			const isNoneFound = found.includes('no sign, placeless twin')
			expect(found.includes('hidden sign')).toBe(isNoneFound)
			expect(found.includes('hidden null sign')).toBe(isNoneFound)
		})

		test.each(conditions('drafts'))('a rule that asks for more than the way back stays whole: %s', async filter => {
			const found = await ask('Place', filter)
			expect(found.includes('deleted draft')).toBe(found.includes('no locale'))
		})

		test('a child under another row is found where its rule holds', async () => {
			expect(await ask('Guide', 'locales: { text: { eq: "x" } }')).toEqual(['x locale'])
			expect(await ask('Place', 'signs: { text: { eq: "x" } }')).toEqual(['seen sign'])
		})
	},
)
