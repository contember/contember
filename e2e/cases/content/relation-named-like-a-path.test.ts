import { beforeAll, describe, expect, test } from 'bun:test'
import { createTester } from '../../src/tester.js'
import { AclDefinition as acl, createSchema, SchemaDefinition as def } from '@contember/schema-definition'

// `author_company` reads like the path `author` -> `company`. Each of the two has to be asked of its own record.

namespace NamedLikePathModel {
	export const byAuthor = acl.createRole('by_author')
	export const byCompany = acl.createRole('by_company')
	export const openCompanies = acl.createRole('open_companies')

	@acl.allow(byAuthor, { read: true, when: { author: { company: { state: { eq: 'open' } } } } })
	@acl.allow(byCompany, { read: true, when: { author_company: { state: { eq: 'open' } } } })
	@acl.allow(openCompanies, { read: true })
	export class Article {
		slug = def.stringColumn().notNull().unique()
		author = def.manyHasOne(Author)
		author_company = def.manyHasOne(Company)
		tags = def.manyHasMany(Tag)
		shelf = def.manyHasOne(Shelf, 'articles')
	}

	@acl.allow([byAuthor, byCompany, openCompanies], { read: true })
	export class Author {
		company = def.manyHasOne(Company)
	}

	// Named like the junction table of a many-has-many relation in a query.
	@acl.allow([byAuthor, byCompany, openCompanies], { read: true })
	export class Tag {
		junction_ = def.manyHasOne(Company)
	}

	@acl.allow([byAuthor, byCompany], { read: true })
	@acl.allow(openCompanies, { read: true, when: { state: { eq: 'open' } } })
	export class Company {
		state = def.stringColumn()
	}

	@acl.allow([byAuthor, byCompany, openCompanies], { read: true })
	export class Shelf {
		slug = def.stringColumn().notNull().unique()
		articles = def.oneHasMany(Article, 'shelf')
	}
}

describe.each([{ useExistsInHasManyFilter: true }, { useExistsInHasManyFilter: false }])(
	'a relation named like a path of two others, useExistsInHasManyFilter: $useExistsInHasManyFilter',
	({ useExistsInHasManyFilter }) => {
		let tester: Awaited<ReturnType<typeof createTester>>
		const tokens: Record<string, string> = {}

		beforeAll(async () => {
			tester = await createTester({ ...createSchema(NamedLikePathModel), settings: { content: { useExistsInHasManyFilter } } })
			for (const role of ['by_author', 'by_company', 'open_companies']) {
				const email = `${role}-${useExistsInHasManyFilter}-${Date.now()}@example.com`
				const identityId = await tester.tenant.signUp(email)
				tokens[role] = await tester.tenant.signIn(email)
				await tester.tenant.addProjectMember(identityId, tester.projectSlug, { role, variables: [] })
			}
			// The slug says the state of the company of the author, then of the company of the article.
			const states = ['open', 'closed']
			const articles = states.flatMap(author =>
				states.map(own =>
					`${author}_${own}: createArticle(data: {
				slug: "${author}_${own}"
				author: { create: { company: { create: { state: "${author}" } } } }
				author_company: { create: { state: "${own}" } }
				tags: { create: { junction_: { create: { state: "${own}" } } } }
				shelf: { create: { slug: "shelf_${author}_${own}" } }
			}) { ok errorMessage }`
				)
			)
			await tester(`mutation { transaction { ${articles.join('\n')} ok errorMessage } }`)
				.expect(200)
				.expect(({ body }) => {
					expect(body.data.transaction).toMatchObject({ ok: true })
				})
		})

		const list = async (args: string, role?: string, entity = 'Article'): Promise<string[]> => {
			const response = await tester(`{ rows: list${entity}(${args}) { slug } }`, role ? { authorizationToken: tokens[role] } : {}).expect(200)
			return response.body.data.rows.map((it: { slug: string }) => it.slug)
		}
		const slugs = async (filter: string, role?: string, entity?: string) => (await list(`filter: ${filter}`, role, entity)).sort()

		const byAuthorFilter = '{ author: { company: { state: { eq: "open" } } } }'
		const byCompanyFilter = '{ author_company: { state: { eq: "open" } } }'

		test('both in one filter', async () => {
			expect(await slugs(`{ and: [${byAuthorFilter}, ${byCompanyFilter}] }`)).toEqual(['open_open'])
			expect(await slugs(`{ and: [${byCompanyFilter}, { not: ${byAuthorFilter} }] }`)).toEqual(['closed_open'])
			expect(await slugs(`{ and: [${byAuthorFilter}, { not: ${byCompanyFilter} }] }`)).toEqual(['open_closed'])
		})

		test('one in the filter and the other in the order', async () => {
			const order = 'orderBy: [{ author_company: { state: desc } }, { slug: asc }]'
			expect(await list(`filter: ${byAuthorFilter}, ${order}`)).toEqual(['open_open', 'open_closed'])
			expect(await list(`filter: ${byCompanyFilter}, orderBy: [{ author: { company: { state: asc } } }]`)).toEqual(['closed_open', 'open_open'])
		})

		test('one in the filter and the other in the read rule', async () => {
			expect(await slugs(byCompanyFilter, 'by_author')).toEqual(['open_open'])
			expect(await slugs('{ author_company: { state: { eq: "closed" } } }', 'by_author')).toEqual(['open_closed'])
			expect(await slugs(byAuthorFilter, 'by_company')).toEqual(['open_open'])
			expect(await slugs('{ author: { company: { state: { eq: "closed" } } } }', 'by_company')).toEqual(['closed_open'])
		})

		test('the same inside a list', async () => {
			const inList = (filter: string) => `{ articles: ${filter} }`
			expect(await slugs(inList(byCompanyFilter), 'by_author', 'Shelf')).toEqual(['shelf_open_open'])
			expect(await slugs(inList('{ author_company: { state: { eq: "closed" } } }'), 'by_author', 'Shelf')).toEqual(['shelf_open_closed'])
			expect(await slugs(inList(byAuthorFilter), 'by_company', 'Shelf')).toEqual(['shelf_open_open'])
		})

		test('a relation named like a junction table', async () => {
			expect(await slugs('{ tags: { junction_: { state: { eq: "open" } } } }')).toEqual(['closed_open', 'open_open'])
		})

		test('both behind the read rule of the record', async () => {
			const hidden = (relation: string) => `{ not: { ${relation} } }`
			expect(await slugs(`{ and: [${byAuthorFilter}, ${hidden('author_company: { id: { isNull: false } }')}] }`, 'open_companies')).toEqual([
				'open_closed',
			])
			expect(await slugs(`{ and: [${byCompanyFilter}, ${hidden('author: { company: { id: { isNull: false } } }')}] }`, 'open_companies')).toEqual([
				'closed_open',
			])
		})
	},
)
