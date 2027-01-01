import { beforeAll, describe, expect, test } from 'bun:test'
import { createTester } from '../../src/tester'
import { AclDefinition as acl, createSchema, SchemaDefinition as def } from '@contember/schema-definition'

// A condition on something the role cannot read does not hold, so its negation does. The articles come in pairs that
// differ only in an unreadable value ("x" or "m"): the answer has to be the same for both of a pair.

namespace NegationModel {
	export const reader = acl.createRole('reader')

	@acl.allow(reader, { read: ['slug', 'status', 'detail', 'places', 'links'] })
	@acl.allow(reader, { when: { status: { eq: 'yes' } }, read: ['secret', 'cover'] })
	export class Article {
		slug = def.stringColumn().notNull().unique()
		status = def.stringColumn()
		secret = def.stringColumn()
		detail = def.manyHasOne(Detail)
		cover = def.manyHasOne(Detail)
		places = def.oneHasMany(Place, 'article')
		links = def.oneHasMany(Link, 'article')
	}

	@acl.allow(reader, { when: { visible: { eq: 'yes' } }, read: true })
	export class Detail {
		name = def.stringColumn()
		visible = def.stringColumn()
		image = def.manyHasOne(Image)
		label = def.manyHasOne(Label)
	}

	@acl.allow(reader, { read: true })
	export class Label {
		name = def.stringColumn()
	}

	@acl.allow(reader, { when: { visible: { eq: 'yes' } }, read: true })
	export class Image {
		name = def.stringColumn()
		visible = def.stringColumn()
	}

	@acl.allow(reader, { when: { visible: { eq: 'yes' } }, read: true })
	export class Place {
		article = def.manyHasOne(Article, 'places')
		name = def.stringColumn()
		visible = def.stringColumn()
		areas = def.oneHasMany(Area, 'place')
	}

	@acl.allow(reader, { when: { visible: { eq: 'yes' } }, read: true })
	export class Area {
		place = def.manyHasOne(Place, 'areas')
		name = def.stringColumn()
		visible = def.stringColumn()
	}

	@acl.allow(reader, { read: true })
	export class Link {
		article = def.manyHasOne(Article, 'links')
		name = def.stringColumn()
		owner = def.manyHasOne(Detail)
	}
}

describe.each([{ useExistsInHasManyFilter: true }, { useExistsInHasManyFilter: false }])(
	'negation over unreadable values, useExistsInHasManyFilter: $useExistsInHasManyFilter',
	({ useExistsInHasManyFilter }) => {
		let tester: Awaited<ReturnType<typeof createTester>>
		let authorizationToken: string

		beforeAll(async () => {
			tester = await createTester({ ...createSchema(NegationModel), settings: { content: { useExistsInHasManyFilter } } })
			const email = `reader-${useExistsInHasManyFilter}-${Date.now()}@example.com`
			const identityId = await tester.tenant.signUp(email)
			authorizationToken = await tester.tenant.signIn(email)
			await tester.tenant.addProjectMember(identityId, tester.projectSlug, { role: 'reader', variables: [] })

			// The rule holds, does not hold, or has no answer.
			const rules = { yes: 'visible: "yes"', no: 'visible: "no"', unknown: '' }
			const articles = Object.entries(rules).flatMap(([rule, visible]) =>
				['m', 'x'].map(name => {
					const row = `name: "${name}" ${visible}`
					return `${rule}_${name}: createArticle(data: {
						slug: "${rule}_${name}" ${rule === 'unknown' ? '' : `status: "${rule}"`} secret: "${name}"
						cover: { create: { name: "${name}", visible: "yes" } }
						detail: { create: { ${row}, image: { create: { name: "x", visible: "yes" } }, label: { create: { name: "x" } } } }
						places: [{ create: { ${row} } }, { create: { name: "areas", visible: "yes", areas: [{ create: { ${row} } }] } }]
						links: [{ create: { name: "link", owner: { create: { ${row} } } } }]
					}) { ok errorMessage }`
				})
			)
			const response = await tester(`mutation { ${articles.join('\n')} missing: createArticle(data: { slug: "missing" }) { ok errorMessage } }`)
				.expect(200)
			expect(Object.values(response.body.data)).toEqual(Array(7).fill({ ok: true, errorMessage: null }))
		})

		const listSlugs = async (filter: string): Promise<string[]> => {
			const response = await tester(`query { result: listArticle(filter: ${filter}, orderBy: [{ slug: asc }]) { slug } }`, { authorizationToken })
				.expect(200)
			expect(response.body.errors).toBeUndefined()
			return response.body.data.result.map((it: { slug: string }) => it.slug)
		}

		const unreadable = ['no_m', 'no_x', 'unknown_m', 'unknown_x']

		test.each([
			['not around a related record', '{ not: { detail: { name: { eq: "x" } } } }', ['missing', ...unreadable, 'yes_m']],
			['not inside a related record', '{ detail: { not: { name: { eq: "x" } } } }', ['missing', ...unreadable, 'yes_m']],
			['not inside a readable record behind an unreadable one', '{ detail: { image: { not: { name: { eq: "x" } } } } }', ['missing', ...unreadable]],
			['not over the id of a record behind an unreadable one', '{ detail: { label: { not: { id: { isNull: false } } } } }', ['missing', ...unreadable]],
			['two nots over the id of a record behind an unreadable one', '{ detail: { not: { label: { not: { id: { isNull: false } } } } } }', [
				'yes_m',
				'yes_x',
			]],
			['not around an unreadable relation', '{ not: { cover: { name: { eq: "x" } } } }', ['missing', ...unreadable, 'yes_m']],
			['not inside an unreadable relation', '{ cover: { not: { name: { eq: "x" } } } }', ['missing', ...unreadable, 'yes_m']],
			['two nested nots', '{ not: { not: { detail: { name: { eq: "x" } } } } }', ['yes_x']],
			['two nots on both sides of the relation', '{ not: { detail: { not: { name: { eq: "x" } } } } }', ['yes_x']],
			['not around or', '{ not: { or: [{ detail: { name: { eq: "x" } } }, { slug: { eq: "no_m" } }] } }', [
				'missing',
				'no_x',
				'unknown_m',
				'unknown_x',
				'yes_m',
			]],
			['or next to a not', '{ or: [{ not: { detail: { name: { eq: "x" } } } }, { slug: { eq: "yes_x" } }] }', [
				'missing',
				...unreadable,
				'yes_m',
				'yes_x',
			]],
			['not around and', '{ not: { and: [{ detail: { name: { eq: "x" } } }, { slug: { startsWith: "yes" } }] } }', ['missing', ...unreadable, 'yes_m']],
			['and next to a not', '{ and: [{ not: { detail: { name: { eq: "x" } } } }, { slug: { endsWith: "x" } }] }', ['no_x', 'unknown_x']],
			['not over two conditions on one record', '{ not: { detail: { name: { eq: "x" }, visible: { eq: "yes" } } } }', [
				'missing',
				...unreadable,
				'yes_m',
			]],
			['isNull of an unreadable value', '{ detail: { name: { isNull: true } } }', []],
			['no related record', '{ not: { detail: { id: { isNull: false } } } }', ['missing', ...unreadable]],
			['not around a readable record behind an unreadable one', '{ not: { detail: { image: { name: { eq: "x" } } } } }', ['missing', ...unreadable]],
			['not around an unreadable column', '{ not: { secret: { eq: "x" } } }', ['missing', ...unreadable, 'yes_m']],
			['two nested nots over an unreadable column', '{ not: { not: { secret: { eq: "x" } } } }', ['yes_x']],
			['isNull of an unreadable column under not', '{ not: { secret: { isNull: false } } }', ['missing', ...unreadable]],
			['some', '{ places: { name: { eq: "x" } } }', ['yes_x']],
			['none', '{ not: { places: { name: { eq: "x" } } } }', ['missing', ...unreadable, 'yes_m']],
			['some that does not', '{ places: { not: { name: { in: ["x", "areas"] } } } }', ['yes_m']],
			['every', '{ not: { places: { not: { name: { in: ["x", "areas"] } } } } }', ['missing', ...unreadable, 'yes_x']],
			['some of some', '{ places: { areas: { name: { eq: "x" } } } }', ['yes_x']],
			['none of some', '{ not: { places: { areas: { name: { eq: "x" } } } } }', ['missing', ...unreadable, 'yes_m']],
			['some of some that does not', '{ places: { areas: { not: { name: { eq: "x" } } } } }', ['yes_m']],
			['not around an unreadable record of a readable list row', '{ links: { not: { owner: { name: { eq: "x" } } } } }', [...unreadable, 'yes_m']],
			[
				'not next to isNull in a list',
				'{ links: { or: [{ name: { eq: "other" } }, { name: { isNull: true } }, { not: { owner: { name: { eq: "x" } } } }] }, not: { slug: { eq: "missing" } } }',
				[...unreadable, 'yes_m'],
			],
			[
				'a list without rows',
				'{ links: { or: [{ name: { isNull: false } }, { not: { owner: { name: { eq: "x" } } } }] } }',
				[...unreadable, 'yes_m', 'yes_x'],
			],
			// An empty condition, or one that always holds, does so on a readable record and column only.
			['an empty condition on a related record', '{ or: [{ detail: { name: {} } }, { slug: { eq: "missing" } }] }', ['missing', 'yes_m', 'yes_x']],
			['an empty condition inside a relation', '{ detail: { or: [{ name: {} }, { name: { eq: "none" } }] } }', ['yes_m', 'yes_x']],
			['an empty condition on a column', '{ or: [{ secret: {} }, { slug: { eq: "missing" } }] }', ['missing', 'yes_m', 'yes_x']],
			['a condition that always holds', '{ detail: { name: { notIn: [] } } }', ['yes_m', 'yes_x']],
			// A list inside a list is joined unless the setting is on. An unreadable row must not match as "a row that is not x" then.
			[
				'a list row without a list row',
				'{ places: { name: { eq: "areas" }, not: { areas: { name: { eq: "x" } } } } }',
				useExistsInHasManyFilter ? [...unreadable, 'yes_m'] : ['yes_m'],
			],
		])('%s', async (_, filter, expected) => {
			expect(await listSlugs(filter)).toEqual(expected)
		})

		// A filter that excludes an unreadable id answers as for an id that does not exist.
		describe.each(['detail', 'cover'])('the id of an unreadable record of %s', relation => {
			const withId: [string, (id: string) => string][] = [
				['eq', id => `{ id: { eq: "${id}" } }`],
				['in', id => `{ id: { in: ["${id}"] } }`],
				['notEq', id => `{ id: { notEq: "${id}" } }`],
				['notIn', id => `{ id: { notIn: ["${id}"] } }`],
				['not eq', id => `{ id: { not: { eq: "${id}" } } }`],
				['eq or isNull', id => `{ id: { or: [{ eq: "${id}" }, { isNull: true }] } }`],
				['not isNull and in', id => `{ id: { and: [{ not: { isNull: true } }, { in: ["${id}"] }] } }`],
			]
			const wheres: [string, (condition: string) => string][] = [
				['alone', it => `{ ${relation}: ${it} }`],
				['not around the relation', it => `{ not: { ${relation}: ${it} } }`],
				['not inside the relation', it => `{ ${relation}: { not: ${it} } }`],
				['two nots', it => `{ not: { ${relation}: { not: ${it} } } }`],
			]

			test.each(wheres.flatMap(([place, where]) => withId.map(([name, condition]) => ({ place, name, where, condition }))))(
				'$name, $place',
				async ({ where, condition }) => {
					const response = await tester(`query { result: listArticle { slug ${relation} { id } } }`).expect(200)
					const rows: { slug: string; [relation]: { id: string } | null }[] = response.body.data.result
					const hidden = rows.filter(it => unreadable.includes(it.slug))
					expect(hidden).toHaveLength(4)
					const answers = await Promise.all(
						['00000000-0000-4000-8000-000000000000', ...hidden.map(it => it[relation]?.id ?? '')].map(id => listSlugs(where(condition(id)))),
					)
					expect(answers).toEqual(answers.map(() => answers[0]))
				},
			)

			test.each(wheres.slice(1, 3).flatMap(([place, where]) => withId.slice(0, 2).map(([name, condition]) => ({ place, name, where, condition }))))(
				'$name, $place, returns every unreadable record',
				async ({ where, condition }) => {
					expect(await listSlugs(where(condition('00000000-0000-4000-8000-000000000000')))).toEqual(['missing', ...unreadable, 'yes_m', 'yes_x'])
				},
			)

			test.each(wheres.flatMap(([place, where]) => ['{ isNull: true }', '{ isNull: false }'].map(it => ({ place, it, where }))))(
				'$it, $place, does not tell an unreadable record from a missing one',
				async ({ where, it }) => {
					const found = await listSlugs(where(`{ id: ${it} }`))
					expect(unreadable.map(slug => found.includes(slug))).toEqual(unreadable.map(() => found.includes('missing')))
				},
			)
		})
	},
)
