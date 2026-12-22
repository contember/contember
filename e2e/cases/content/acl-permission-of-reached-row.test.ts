import { expect, test } from 'bun:test'
import { AclDefinition as acl, createSchema, SchemaDefinition as def } from '@contember/schema-definition'
import { createTester } from '../../src/tester.js'

// A row reached through a relation must be readable under the same rule as the row in a list, also when its read
// permission goes back through a to-many relation: other related rows count, not only the one it was reached from.
namespace NotesModel {
	export const allVisible = acl.createRole('allVisible')
	export const visibleAndFlagged = acl.createRole('visibleAndFlagged')
	export const someVisible = acl.createRole('someVisible')
	export const allTagsVisible = acl.createRole('allTagsVisible')

	@acl.allow(allVisible, { when: { not: { notes: { not: { visible: { eq: 'yes' } } } } }, read: true })
	@acl.allow(visibleAndFlagged, { when: { notes: { and: [{ visible: { eq: 'yes' } }, { flag: { eq: 'yes' } }] } }, read: true })
	@acl.allow(someVisible, { when: { notes: { visible: { eq: 'yes' } } }, read: true })
	@acl.allow(allTagsVisible, { when: { not: { tags: { not: { visible: { eq: 'yes' } } } } }, read: true })
	export class Article {
		slug = def.stringColumn().notNull().unique()
		notes = def.oneHasMany(Note, 'article')
		tags = def.manyHasMany(Tag, 'articles')
	}

	@acl.allow(allVisible, { when: { visible: { eq: 'yes' } }, read: true })
	@acl.allow(visibleAndFlagged, { when: { visible: { eq: 'yes' } }, read: true })
	@acl.allow(someVisible, { when: { visible: { eq: 'yes' } }, read: true })
	export class Note {
		article = def.manyHasOne(Article, 'notes')
		visible = def.stringColumn()
		flag = def.stringColumn()
	}

	@acl.allow(allTagsVisible, { when: { visible: { eq: 'yes' } }, read: true })
	export class Tag {
		articles = def.manyHasManyInverse(Article, 'tags')
		visible = def.stringColumn()
	}
}

test('a row reached through a relation is readable only where a list returns it', async () => {
	const tester = await createTester(createSchema(NotesModel))
	const visible = '{ create: { visible: "yes" } }', hidden = '{ create: { visible: "no" } }', flagged = '{ create: { visible: "no", flag: "yes" } }'
	const both = '{ create: { visible: "yes", flag: "yes" } }'
	const article = (slug: string, notes: string, tags: string) =>
		`${slug}: createArticle(data: { slug: "${slug}", notes: [${notes}], tags: [${tags}] }) { ok }`
	await tester(`mutation {
		${article('mixed', `${visible}, ${hidden}`, `${visible}, ${hidden}`)}
		${article('split', `${visible}, ${flagged}`, '')}
		${article('open', both, visible)}
	}`).expect(200).expect(response => {
		expect(response.body.data).toEqual({ mixed: { ok: true }, split: { ok: true }, open: { ok: true } })
	})

	const read = async (role: string, relation: 'Note' | 'Tag') => {
		const email = `${role}-${crypto.randomUUID()}@example.com`
		const identityId = await tester.tenant.signUp(email)
		const authorizationToken = await tester.tenant.signIn(email)
		await tester.tenant.addProjectMember(identityId, tester.projectSlug, { role, variables: [] })
		const field = relation === 'Note' ? 'article' : 'articles'
		const query = async (text: string) => {
			const response = await tester(`query { result: ${text} }`, { authorizationToken }).expect(200)
			expect(response.body.errors).toBeUndefined()
			return response.body.data.result
		}
		const slugs = (rows: { slug: string }[]) => [...new Set(rows.map(it => it.slug))].sort()
		const reached = (rows: Record<string, { slug: string } | { slug: string }[] | null>[]) => slugs(rows.flatMap(it => it[field] ?? []))
		return {
			listed: slugs(await query('listArticle { slug }')),
			reached: reached(await query(`list${relation} { ${field} { slug } }`)),
			filtered: reached(await query(`list${relation}(filter: { ${field}: { slug: { in: ["mixed", "split", "open"] } } }) { ${field} { slug } }`)),
			filteredCount: (await query(`list${relation}(filter: { ${field}: { slug: { in: ["mixed", "split"] } } }) { id }`)).length,
		}
	}

	const onlyOpen = { listed: ['open'], reached: ['open'], filtered: ['open'], filteredCount: 0 }
	expect(await read('allVisible', 'Note')).toEqual(onlyOpen)
	expect(await read('visibleAndFlagged', 'Note')).toEqual(onlyOpen)
	const all = ['mixed', 'open', 'split']
	expect(await read('someVisible', 'Note')).toEqual({ listed: all, reached: all, filtered: all, filteredCount: 2 })
	// `split` has no tag, so no tag leads to it.
	expect(await read('allTagsVisible', 'Tag')).toEqual({ listed: ['open', 'split'], reached: ['open'], filtered: ['open'], filteredCount: 0 })
})

// The parts of a permission that hold for the starting row alone still have to mean the same in a list.
namespace PartsModel {
	export const emptyOr = acl.createRole('emptyOr')
	export const emptyAnd = acl.createRole('emptyAnd')
	export const emptyColumn = acl.createRole('emptyColumn')
	export const emptyRelation = acl.createRole('emptyRelation')
	export const twoLabels = acl.createRole('twoLabels')
	export const noLabel = acl.createRole('noLabel')

	const flagged = { flag: { eq: 'yes' } }
	const hasBothLabels = { and: [{ labels: { code: { eq: 'x' } } }, { labels: { code: { eq: 'y' } } }] }
	const hasNoLabel = { not: { labels: { code: { eq: 'z' } } } }

	@acl.allow(emptyOr, { when: { notes: { or: [{ or: [] }, flagged] } }, read: true })
	@acl.allow(emptyAnd, { when: { notes: { or: [{ and: [] }, flagged] } }, read: true })
	@acl.allow(emptyColumn, { when: { notes: { or: [{ flag: { and: [] } }, flagged] } }, read: true })
	@acl.allow(emptyRelation, { when: { notes: { or: [{ author: {} }, flagged] } }, read: true })
	@acl.allow(twoLabels, { when: { notes: hasBothLabels }, read: true })
	@acl.allow(noLabel, { when: { notes: hasNoLabel }, read: true })
	export class Article {
		slug = def.stringColumn().notNull().unique()
		notes = def.oneHasMany(Note, 'article')
	}

	@acl.allow(emptyOr, { when: { or: [] }, read: true })
	@acl.allow(emptyAnd, { when: { and: [] }, read: true })
	@acl.allow(emptyColumn, { when: { flag: { and: [] } }, read: true })
	@acl.allow(emptyRelation, { when: { author: {} }, read: true })
	@acl.allow(twoLabels, { when: hasBothLabels, read: true })
	@acl.allow(noLabel, { when: hasNoLabel, read: true })
	export class Note {
		article = def.manyHasOne(Article, 'notes')
		author = def.manyHasOne(Author)
		flag = def.stringColumn()
		labels = def.oneHasMany(Label, 'note')
	}

	export class Author {
		name = def.stringColumn()
	}

	export class Label {
		note = def.manyHasOne(Note, 'labels')
		code = def.stringColumn()
	}
}

test.each([false, true])(
	'a row reached through a relation is readable only where a list returns it, exists in to-many filters: %p',
	async useExistsInHasManyFilter => {
		const tester = await createTester({ ...createSchema(PartsModel), settings: { content: { useExistsInHasManyFilter } } })
		const labels = '[{ create: { code: "x" } }, { create: { code: "y" } }]'
		await tester(`mutation {
		flagged: createArticle(data: { slug: "flagged", notes: [{ create: { flag: "yes", labels: ${labels} } }] }) { ok }
		plain: createArticle(data: { slug: "plain", notes: [{ create: { flag: "no", labels: ${labels} } }] }) { ok }
		bare: createArticle(data: { slug: "bare", notes: [{ create: { flag: "no" } }] }) { ok }
	}`).expect(200).expect(response => {
			expect(response.body.data).toEqual({ flagged: { ok: true }, plain: { ok: true }, bare: { ok: true } })
		})

		const read = async (role: string) => {
			const email = `${role}-${crypto.randomUUID()}@example.com`
			const identityId = await tester.tenant.signUp(email)
			const authorizationToken = await tester.tenant.signIn(email)
			await tester.tenant.addProjectMember(identityId, tester.projectSlug, { role, variables: [] })
			const response = await tester(
				`query {
				listArticle { slug }
				listNote { article { slug } }
				filtered: listNote(filter: { article: { slug: { in: ["flagged", "plain", "bare"] } } }) { article { slug } }
			}`,
				{ authorizationToken },
			).expect(200)
			expect(response.body.errors).toBeUndefined()
			const { listArticle, listNote, filtered } = response.body.data
			const reached = (rows: { article: { slug: string } | null }[]) => rows.flatMap(it => it.article?.slug ?? []).sort()
			return {
				listed: listArticle.map((it: { slug: string }) => it.slug).sort(),
				notes: listNote.length,
				reached: reached(listNote),
				filtered: reached(filtered),
				filteredCount: filtered.length,
			}
		}

		const expected = (notes: number, articles: string[]) => ({
			listed: articles,
			notes,
			reached: articles,
			filtered: articles,
			filteredCount: articles.length,
		})
		for (const role of ['emptyOr', 'emptyAnd', 'emptyColumn', 'emptyRelation']) {
			expect({ role, ...await read(role) }).toEqual({ role, ...expected(3, ['flagged']) })
		}
		// A joined filter tests both labels, or the missing one, on a single joined row.
		expect(await read('twoLabels')).toEqual(expected(2, useExistsInHasManyFilter ? ['flagged', 'plain'] : []))
		expect(await read('noLabel')).toEqual(expected(3, useExistsInHasManyFilter ? ['bare', 'flagged', 'plain'] : ['flagged', 'plain']))
	},
)
