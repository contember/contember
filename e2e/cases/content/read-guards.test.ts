import { beforeAll, describe, expect, test } from 'bun:test'
import { createTester } from '../../src/tester'
import { AclDefinition as acl, createSchema, SchemaDefinition as def } from '@contember/schema-definition'

// The two articles look the same to the role. They differ only in what it cannot read, so no filter and no order may tell them apart.

namespace ReadGuardsModel {
	export const reader = acl.createRole('reader')

	@acl.allow(reader, { read: ['slug', 'title', 'status', 'section', 'detail', 'notes', 'tags'] })
	@acl.allow(reader, { when: { status: { eq: 'open' } }, read: ['secret', 'author', 'labels'] })
	export class Article {
		slug = def.stringColumn().notNull().unique()
		title = def.stringColumn()
		status = def.stringColumn()
		secret = def.stringColumn()
		author = def.manyHasOne(Author, 'articles')
		section = def.manyHasOne(Section, 'articles')
		detail = def.oneHasOne(Detail, 'article')
		notes = def.oneHasMany(Note, 'article')
		tags = def.manyHasMany(Tag, 'articles')
		labels = def.oneHasMany(Label, 'article')
	}

	@acl.allow(reader, { read: true })
	export class Author {
		name = def.stringColumn()
		articles = def.oneHasMany(Article, 'author')
	}

	@acl.allow(reader, { read: true })
	export class Section {
		name = def.stringColumn()
		articles = def.oneHasMany(Article, 'section')
	}

	@acl.allow(reader, { when: { visible: { eq: 'yes' } }, read: true })
	export class Detail {
		article = def.oneHasOneInverse(Article, 'detail')
		name = def.stringColumn()
		visible = def.stringColumn()
	}

	@acl.allow(reader, { when: { visible: { eq: 'yes' } }, read: true })
	export class Note {
		article = def.manyHasOne(Article, 'notes')
		text = def.stringColumn()
		kind = def.stringColumn()
		visible = def.stringColumn()
	}

	@acl.allow(reader, { when: { visible: { eq: 'yes' } }, read: true })
	export class Tag {
		articles = def.manyHasManyInverse(Article, 'tags')
		name = def.stringColumn()
		visible = def.stringColumn()
	}

	@acl.allow(reader, { read: true })
	@def.Unique('article', 'code')
	export class Label {
		article = def.manyHasOne(Article, 'labels').notNull()
		code = def.stringColumn().notNull()
	}
}

// The setting decides whether a to-many relation inside another one is tested by EXISTS or joined.
describe.each([{ useExistsInHasManyFilter: true }, { useExistsInHasManyFilter: false }])(
	'useExistsInHasManyFilter: $useExistsInHasManyFilter',
	({ useExistsInHasManyFilter }) => {
		let tester: Awaited<ReturnType<typeof createTester>>
		let authorizationToken: string

		beforeAll(async () => {
			tester = await createTester({ ...createSchema(ReadGuardsModel), settings: { content: { useExistsInHasManyFilter } } })
			const email = `reader-${useExistsInHasManyFilter}-${Date.now()}@example.com`
			const identityId = await tester.tenant.signUp(email)
			authorizationToken = await tester.tenant.signIn(email)
			await tester.tenant.addProjectMember(identityId, tester.projectSlug, { role: 'reader', variables: [] })

			// status is NULL on "a" and "b": a permission that evaluates to NULL denies the same way as one that is false.
			const response = await tester(`mutation {
		a: createArticle(data: { slug: "a", title: "same" }) { ok errorMessage }
		b: createArticle(data: {
			slug: "b", title: "same", secret: "x",
			author: { create: { name: "x" } },
			detail: { create: { name: "x" } },
			notes: [{ create: { text: "x" } }],
			tags: [{ create: { name: "x" } }],
			labels: [{ create: { code: "x" } }]
		}) { ok errorMessage }
		open: createArticle(data: {
			slug: "open", title: "open", status: "open", secret: "m",
			author: { create: { name: "m" } },
			detail: { create: { name: "m", visible: "yes" } },
			notes: [{ create: { text: "m", visible: "yes" } }],
			tags: [{ create: { name: "m", visible: "yes" } }],
			labels: [{ create: { code: "m" } }]
		}) { ok errorMessage }
	}`).expect(200)
			const ok = { ok: true, errorMessage: null }
			expect(response.body.data).toEqual({ a: ok, b: ok, open: ok })
		})

		const read = async (query: string) => {
			const response = await tester(`query { result: ${query} }`, { authorizationToken }).expect(200)
			expect(response.body.errors).toBeUndefined()
			return response.body.data.result
		}

		const listSlugs = async (args: string): Promise<string[]> => (await read(`listArticle(${args}) { slug }`)).map((it: { slug: string }) => it.slug)

		describe('filter', () => {
			test.each([
				['a negated condition on an unreadable column', '{ not: { secret: { eq: "x" } } }', ['a', 'b', 'open']],
				['a negated condition through an unreadable relation', '{ not: { author: { name: { eq: "x" } } } }', ['a', 'b', 'open']],
				['a negation inside a relation to an unreadable row', '{ detail: { not: { name: { eq: "y" } } } }', ['a', 'b', 'open']],
				['a negation inside a has-many of unreadable rows', '{ notes: { not: { text: { eq: "y" } } } }', ['open']],
				['a negation inside a many-has-many of unreadable rows', '{ tags: { not: { name: { eq: "y" } } } }', ['open']],
				['an empty has-many condition', '{ notes: { } }', ['open']],
				['an empty many-has-many condition', '{ tags: { } }', ['open']],
				['a readable value', '{ secret: { eq: "m" } }', ['open']],
			])('%s', async (_, filter, expected) => {
				expect(await listSlugs(`filter: ${filter}, orderBy: [{ slug: asc }]`)).toEqual(expected)
			})

			test('does not reach unreadable siblings through a relation leading back', async () => {
				const response = await tester(`mutation {
			createSection(data: { name: "s", articles: [{ create: { slug: "s1", status: "open", secret: "m" } }, { create: { slug: "s2", secret: "x" } }] }) { ok }
		}`).expect(200)
				expect(response.body.data.createSection).toEqual({ ok: true })
				const filterBySibling = (secret: string) =>
					read(
						`listSection(filter: { name: { eq: "s" } }) { articles(filter: { section: { articles: { secret: { eq: "${secret}" } } } }, orderBy: [{ slug: asc }]) { slug } }`,
					)
				expect(await filterBySibling('x')).toEqual([{ articles: [] }])
				expect(await filterBySibling('m')).toEqual([{ articles: [{ slug: 's1' }, { slug: 's2' }] }])
			})

			test('a text condition through a relation leading back holds only on readable values', async () => {
				const response = await tester(`mutation {
			createSection(data: { name: "text", articles: [
				{ create: { slug: "text", status: "open", secret: "readable", notes: [{ create: { text: "readable", visible: "yes" } }, { create: { text: "hidden" } }] } }
				{ create: { slug: "text-hidden", secret: "hidden", detail: { create: { visible: "yes" } } } }
				{ create: { slug: "text-open", status: "open", secret: "readable", detail: { create: { visible: "yes" } } } }
			] }) { ok }
		}`).expect(200)
				expect(response.body.data.createSection).toEqual({ ok: true })
				const queries = [
					(condition: string) => `listNote(filter: { article: { slug: { eq: "text" }, notes: { text: { ${condition} } } } }) { id }`,
					(condition: string) => `listArticle(filter: { slug: { eq: "text" }, section: { articles: { secret: { ${condition} } } } }) { id }`,
					(condition: string) =>
						`listArticle(filter: { slug: { in: ["text-hidden", "text-open"] }, detail: { article: { secret: { ${condition} } } } }) { id }`,
				]
				for (const query of queries) {
					expect(await read(query('startsWith: "read"'))).toHaveLength(1)
					for (const condition of ['startsWith: "hid"', 'contains: "idde"', 'endsWith: "den"', 'startsWithCI: "HID"', 'lt: "i"', 'isNull: true']) {
						expect(await read(query(condition))).toEqual([])
					}
				}
			})

			test('conditions on readable rows of one relation match the same rows as without a permission', async () => {
				// The section leads to two notes of its article and to two more articles of that article's author. `x` and the text are on one row or on two.
				const create = (name: string, first: string, second: string) =>
					`createAuthor(data: { articles: [
				{ create: { slug: "${name}-x", title: "x", status: "open", secret: ${first} } }
				{ create: { slug: "${name}-y", title: "y", status: "open", secret: ${second} } }
				{ create: {
					slug: "${name}", status: "open", section: { create: { name: "${name}" } }
					notes: [{ create: { kind: "x", text: ${first}, visible: "yes" } }, { create: { kind: "y", text: ${second}, visible: "yes" } }]
				} }
			] }) { ok }`
				const response = await tester(`mutation {
			crossed: ${create('rows-crossed', 'null', '"t"')}
			same: ${create('rows-same', '"t"', 'null')}
		}`).expect(200)
				expect(response.body.data).toEqual({ crossed: { ok: true }, same: { ok: true } })
				for (const text of ['eq: "t"', 'isNull: false', 'isNull: true']) {
					for (
						const [first, second] of [
							['notes: { kind: { eq: "x" } }', `notes: { text: { ${text} } }`],
							['author: { articles: { title: { eq: "x" } } }', `author: { articles: { secret: { ${text} } } }`],
						]
					) {
						const query = `query { listSection(
					filter: { name: { startsWith: "rows-" }, articles: { and: [{ ${first} }, { ${second} }] } }
					orderBy: [{ name: asc }]
				) { name } }`
						const all = (await tester(query).expect(200)).body.data
						expect(all.listSection).toContainEqual({ name: text === 'isNull: true' ? 'rows-crossed' : 'rows-same' })
						expect((await tester(query, { authorizationToken }).expect(200)).body.data).toEqual(all)
					}
				}
			})

			test('a negation over a nested relation does not reveal an unreadable sibling', async () => {
				const createSection = (name: string, tags: string) =>
					`createSection(data: { name: "${name}", articles: [{ create: { slug: "${name}", tags: [${tags}] } }] }) { ok }`
				const readable = '{ create: { name: "r", visible: "yes" } }'
				const response = await tester(`mutation {
			plain: ${createSection('nested-plain', readable)}
			hidden: ${createSection('nested-hidden', `${readable}, { create: { name: "x" } }`)}
		}`).expect(200)
				expect(response.body.data).toEqual({ plain: { ok: true }, hidden: { ok: true } })
				const filterByTag = (name: string) =>
					read(`listSection(filter: { name: { startsWith: "nested" }, articles: { not: { tags: { name: { eq: "${name}" } } } } }) { name }`)
				expect(await filterByTag('r')).toEqual([])
				expect(await filterByTag('x')).toHaveLength(2)
			})

			test('does not read an unreadable column of the row it leads back to', async () => {
				const response = await tester(`mutation {
			createArticle(data: { slug: "back", secret: "back", detail: { create: { name: "back", visible: "yes" } } }) { ok }
		}`).expect(200)
				expect(response.body.data.createArticle).toEqual({ ok: true })
				expect(await listSlugs('filter: { detail: { article: { secret: { eq: "back" } } } }')).toEqual([])
				expect(await listSlugs('filter: { detail: { article: { secret: { eq: "m" } } } }')).toEqual(['open'])
			})
		})

		describe('order', () => {
			test.each([
				['an unreadable column', '{ secret: DIR }'],
				['a column of an unreadable relation', '{ author: { name: DIR } }'],
				['a column of an unreadable row', '{ detail: { name: DIR } }'],
			])('%s', async (_, orderBy) => {
				const filter = 'filter: { slug: { in: ["a", "b", "open"] } }'
				for (const direction of ['ascNullsFirst', 'descNullsLast']) {
					const slugs = await listSlugs(`${filter}, orderBy: [${orderBy.replace('DIR', direction)}, { slug: asc }]`)
					// The readable value still orders.
					expect(slugs).toEqual(direction === 'ascNullsFirst' ? ['a', 'b', 'open'] : ['open', 'a', 'b'])
				}
			})
		})

		describe('unreadable has-many relation', () => {
			test('is empty also through paginate and by a unique key', async () => {
				const articles = await read(`listArticle(filter: { slug: { in: ["a", "b", "open"] } }, orderBy: [{ slug: asc }]) {
			labels { code }
			paginateLabels { pageInfo { totalCount } }
			x: labelsByCode(by: { code: "x" }) { code }
			m: labelsByCode(by: { code: "m" }) { code }
		}`)
				const empty = { labels: [], paginateLabels: { pageInfo: { totalCount: 0 } }, x: null, m: null }
				expect(articles).toEqual([
					empty,
					empty,
					{ labels: [{ code: 'm' }], paginateLabels: { pageInfo: { totalCount: 1 } }, x: null, m: { code: 'm' } },
				])
			})
		})
	},
)

// No condition holds on an unreadable related row, also not `isNull`, and it must not change what the readable rows match.
namespace MissingRowModel {
	export const softDelete = acl.createRole('softDelete')
	export const kind = acl.createRole('kind')
	export const inherited = acl.createRole('inherited')
	export const throughNotes = acl.createRole('throughNotes')
	export const withoutVisibleNote = acl.createRole('withoutVisibleNote')

	@acl.allow(softDelete, { read: true })
	@acl.allow(kind, { read: true })
	@acl.allow(inherited, { read: true })
	@acl.allow(throughNotes, { read: true })
	@acl.allow(withoutVisibleNote, { read: true })
	export class Section {
		slug = def.stringColumn().notNull().unique()
		articles = def.oneHasMany(Article, 'section')
		related = def.manyHasMany(Article, 'relatedSections')
	}

	@acl.allow(softDelete, { read: true })
	@acl.allow(kind, { read: true })
	@acl.allow(inherited, { when: { status: { eq: 'open' } }, read: true })
	@acl.allow(throughNotes, { read: ['slug', 'section', 'notes'] })
	@acl.allow(throughNotes, { when: { notes: { visible: { eq: 'yes' } } }, read: ['secret'] })
	@acl.allow(withoutVisibleNote, { when: { not: { notes: { visible: { eq: 'yes' } } } }, read: true })
	export class Article {
		slug = def.stringColumn().notNull().unique()
		status = def.stringColumn()
		secret = def.stringColumn()
		section = def.manyHasOne(Section, 'articles')
		relatedSections = def.manyHasManyInverse(Section, 'related')
		author = def.manyHasOne(Author, 'articles')
		notes = def.oneHasMany(Note, 'article')
	}

	@acl.allow(softDelete, { when: { deleted: { isNull: true } }, read: true })
	@acl.allow(kind, { when: { kind: { eq: 'public' } }, read: true })
	export class Author {
		name = def.stringColumn()
		deleted = def.stringColumn()
		kind = def.stringColumn()
		articles = def.oneHasMany(Article, 'author')
	}

	@acl.allow(softDelete, { when: { deleted: { isNull: true } }, read: true })
	@acl.allow(kind, { read: true })
	@acl.allow(inherited, { when: { article: { status: { eq: 'open' } } }, read: true })
	@acl.allow(throughNotes, { when: { visible: { eq: 'yes' } }, read: true })
	@acl.allow(withoutVisibleNote, { read: true })
	export class Note {
		article = def.manyHasOne(Article, 'notes')
		text = def.stringColumn()
		deleted = def.stringColumn()
		visible = def.stringColumn()
	}
}

describe.each([{ useExistsInHasManyFilter: true }, { useExistsInHasManyFilter: false }])(
	'a missing and an unreadable related row, useExistsInHasManyFilter: $useExistsInHasManyFilter',
	({ useExistsInHasManyFilter }) => {
		let tester: Awaited<ReturnType<typeof createTester>>
		const tokens = new Map<string, string>()

		beforeAll(async () => {
			tester = await createTester({ ...createSchema(MissingRowModel), settings: { content: { useExistsInHasManyFilter } } })
			for (const role of ['softDelete', 'kind', 'inherited', 'throughNotes', 'withoutVisibleNote']) {
				const email = `${role}-${useExistsInHasManyFilter}-${Date.now()}@example.com`
				const identityId = await tester.tenant.signUp(email)
				tokens.set(role, await tester.tenant.signIn(email))
				await tester.tenant.addProjectMember(identityId, tester.projectSlug, { role, variables: [] })
			}
			const section = (slug: string, article: string) => `
				${slug}: createSection(data: { slug: "${slug}", articles: [{ create: { slug: "${slug}", status: "open" ${article} } }] }) { ok errorMessage }`
			const response = await tester(`mutation {
				${section('absent', '')}
				${section('hidden', ', author: { create: { name: "n", deleted: "x", kind: "z" } }, notes: [{ create: { text: "n", deleted: "x" } }]')}
				${section('visible', ', author: { create: { name: "n", kind: "public" } }, notes: [{ create: { text: "n" } }]')}
				${section('oneNote', ', secret: "s", notes: [{ create: { text: "n", visible: "yes" } }]')}
				${section('twoNotes', ', secret: "s", notes: [{ create: { text: "n", visible: "yes" } }, { create: { text: "m", visible: "no" } }]')}
				${section('siblings', ', notes: [{ create: { text: "n", visible: "yes" } }, { create: { text: "m", visible: "yes" } }]')}
				related: createSection(data: { slug: "related", related: [{ create: { slug: "related", secret: "s", notes: [{ create: { visible: "yes" } }, { create: { visible: "no" } }] } }] }) { ok errorMessage }
			}`).expect(200)
			const ok = { ok: true, errorMessage: null }
			expect(response.body.data).toEqual({ absent: ok, hidden: ok, visible: ok, oneNote: ok, twoNotes: ok, siblings: ok, related: ok })
		})

		const list = async (role: string, entity: 'Article' | 'Section', slugs: string[], filter: string): Promise<string[]> => {
			const response = await tester(
				`query { result: list${entity}(filter: { and: [{ slug: { in: ${JSON.stringify(slugs)} } }, ${filter}] }, orderBy: [{ slug: asc }]) { slug } }`,
				{ authorizationToken: tokens.get(role) },
			).expect(200)
			expect(response.body.errors).toBeUndefined()
			return response.body.data.result.map((it: { slug: string }) => it.slug)
		}

		test.each([
			['softDelete', '{ not: { author: { name: { eq: "q" } } } }', ['hidden', 'visible']],
			['softDelete', '{ author: { not: { name: { eq: "q" } } } }', ['hidden', 'visible']],
			['softDelete', '{ not: { author: { id: { isNull: true } } } }', ['hidden', 'visible']],
			['softDelete', '{ author: { id: { isNull: true } } }', ['absent']],
			['softDelete', '{ notes: { } }', ['visible']],
			['softDelete', '{ not: { notes: { } } }', ['absent', 'hidden']],
			['softDelete', '{ notes: { text: { isNull: true } } }', ['absent']],
			['kind', '{ not: { author: { name: { eq: "q" } } } }', ['absent', 'hidden', 'visible']],
			['kind', '{ not: { author: { id: { isNull: true } } } }', ['absent', 'hidden', 'visible']],
			['inherited', '{ notes: { } }', ['hidden', 'visible']],
			['inherited', '{ not: { notes: { } } }', ['absent']],
		])('%s: %s', async (role, filter, expected) => {
			expect(await list(role, 'Article', ['absent', 'hidden', 'visible'], filter)).toEqual(expected)
		})

		test('an unreadable row of a permission does not change a negated condition', async () => {
			expect(await list('throughNotes', 'Section', ['oneNote', 'twoNotes'], '{ articles: { not: { secret: { eq: "s" } } } }')).toEqual([])
			expect(await list('throughNotes', 'Section', ['oneNote', 'twoNotes'], '{ articles: { secret: { eq: "s" } } }')).toEqual(['oneNote', 'twoNotes'])
		})

		test('a permission through a to-many relation is about the whole relation, not about one of its rows', async () => {
			expect(await list('withoutVisibleNote', 'Section', ['twoNotes'], '{ articles: { secret: { eq: "s" } } }')).toEqual([])
			expect(await list('withoutVisibleNote', 'Section', ['related'], '{ related: { secret: { eq: "s" } } }')).toEqual([])
			expect(await list('throughNotes', 'Section', ['oneNote', 'twoNotes'], '{ articles: { secret: { isNull: true } } }')).toEqual([])
			expect(await list('throughNotes', 'Section', ['related'], '{ related: { secret: { isNull: true } } }')).toEqual([])
		})

		test('a column can follow a random order in a many-has-many relation', async () => {
			const response = await tester(
				'query { listSection(filter: { slug: { eq: "related" } }) { related(orderBy: [{ _random: true }, { slug: asc }], limit: 1) { slug } } }',
				{ authorizationToken: tokens.get('throughNotes') },
			).expect(200)
			expect(response.body).toEqual({ data: { listSection: [{ related: [{ slug: 'related' }] }] } })
		})

		test('a negated nested to-many condition over readable rows keeps its meaning', async () => {
			// Without the setting the nested relation is joined, so the condition reads "some row that does not match".
			expect(await list('throughNotes', 'Section', ['siblings'], '{ articles: { not: { notes: { text: { eq: "n" } } } } }'))
				.toEqual(useExistsInHasManyFilter ? [] : ['siblings'])
		})
	},
)
