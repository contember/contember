import { expect, test } from 'bun:test'
import { createTester, gql } from '../../src/tester.js'
import { AclDefinition as acl, createSchema, SchemaDefinition as def } from '@contember/schema-definition'

namespace ArticleModel {
	export const readerRole = acl.createRole('reader')
	export const subscriptionVariable = acl.createConditionVariable('subscription', readerRole)

	@acl.allow(readerRole, {
		read: true,
		when: {
			publishedAt: subscriptionVariable,
		},
	})
	export class Article {
		publishedAt = def.dateTimeColumn().notNull()
	}
}

test('ACL: condition variable', async () => {
	const tester = await createTester(createSchema(ArticleModel))

	await tester(
		gql`
			mutation {
				articleA: createArticle(data: { publishedAt: "2022-02-01" }) {
					ok
				}
				articleB: createArticle(data: { publishedAt: "2021-12-01" }) {
					ok
				}
			}
		`,
	)
		.expect(response => {
			expect(response.body.data).toStrictEqual({
				articleA: {
					ok: true,
				},
				articleB: {
					ok: true,
				},
			})
		})
		.expect(200)

	const email = `john+${Date.now()}@doe.com`
	const identityId = await tester.tenant.signUp(email)
	const authKey = await tester.tenant.signIn(email)
	await tester.tenant.addProjectMember(identityId, tester.projectSlug, {
		role: 'reader',
		variables: [{ name: 'subscription', values: [JSON.stringify({ gte: '2022-01-01' })] }],
	})

	await tester(
		gql`
			query {
				listArticle {
					publishedAt
				}
			}
		`,
		{ authorizationToken: authKey },
	)
		.expect(response => {
			expect(response.body.data).toStrictEqual({
				listArticle: [
					{
						publishedAt: '2022-02-01T00:00:00.000Z',
					},
				],
			})
		})
		.expect(200)
})

test('ACL: a condition variable without values matches no row', async () => {
	const tester = await createTester(createSchema(ArticleModel, schema => ({
		...schema,
		acl: {
			roles: {
				...schema.acl.roles,
				assumer: { entities: {}, variables: {}, content: { assumeMembership: { reader: true } } },
			},
		},
	})))
	await tester(gql`mutation { createArticle(data: { publishedAt: "2022-02-01" }) { ok } }`)
		.expect({ data: { createArticle: { ok: true } } })
		.expect(200)

	const email = `john+${Date.now()}@doe.com`
	const identityId = await tester.tenant.signUp(email)
	const authKey = await tester.tenant.signIn(email)
	await tester.tenant.addProjectMember(identityId, tester.projectSlug, { role: 'assumer', variables: [] })

	for (const [values, expected] of [[[], []], [['{"always":true}'], [{ publishedAt: '2022-02-01T00:00:00.000Z' }]]]) {
		await tester(gql`query { listArticle { publishedAt } }`, { authorizationToken: authKey })
			.set('X-Contember-assume-membership', JSON.stringify({ memberships: [{ role: 'reader', variables: [{ name: 'subscription', values }] }] }))
			.expect({ data: { listArticle: expected } })
			.expect(200)
	}
})

test('ACL: a member whose last variable value was removed reads no row', async () => {
	const tester = await createTester(createSchema(ArticleModel))
	await tester(gql`mutation { createArticle(data: { publishedAt: "2022-02-01" }) { ok } }`)
		.expect({ data: { createArticle: { ok: true } } })
		.expect(200)

	const email = `john+${Date.now()}@doe.com`
	const identityId = await tester.tenant.signUp(email)
	const authKey = await tester.tenant.signIn(email)
	await tester.tenant.addProjectMember(identityId, tester.projectSlug, {
		role: 'reader',
		variables: [{ name: 'subscription', values: [JSON.stringify({ gte: '2023-01-01' })] }],
	})
	const list = () => tester(gql`query { listArticle { publishedAt } }`, { authorizationToken: authKey })
	await list().expect({ data: { listArticle: [] } }).expect(200)

	await tester(
		gql`
			mutation($projectSlug: String!, $identityId: String!) {
				updateProjectMember(
					projectSlug: $projectSlug
					identityId: $identityId
					memberships: [{ role: "reader", variables: [{ name: "subscription", values: [] }] }]
				) {
					ok
				}
			}
		`,
		{ path: '/tenant', variables: { projectSlug: tester.projectSlug, identityId } },
	)
		.expect({ data: { updateProjectMember: { ok: true } } })
		.expect(200)

	await list().expect({ data: { listArticle: [] } }).expect(200)
})

namespace VariablePositionModel {
	export const readerRole = acl.createRole('reader')
	export const statusVariable = acl.createConditionVariable('status', readerRole)

	const inVariable = { status: statusVariable }
	const special = { kind: { eq: 'special' } }

	@acl.allow(readerRole, { read: ['slug'] })
	@acl.allow(readerRole, { read: ['alone'], when: inVariable })
	@acl.allow(readerRole, { read: ['negated'], when: { not: inVariable } })
	@acl.allow(readerRole, { read: ['both'], when: { and: [inVariable, special] } })
	@acl.allow(readerRole, { read: ['either'], when: { or: [inVariable, special] } })
	@acl.allow(readerRole, { read: ['negatedAndOther'], when: { and: [{ not: inVariable }, special] } })
	@acl.allow(readerRole, { read: ['negatedOrOther'], when: { or: [{ not: inVariable }, special] } })
	@acl.allow(readerRole, { read: ['notBoth'], when: { not: { and: [inVariable, special] } } })
	@acl.allow(readerRole, { read: ['neither'], when: { not: { or: [inVariable, special] } } })
	@acl.allow(readerRole, { read: ['related'], when: { section: inVariable } })
	@acl.allow(readerRole, { read: ['notRelated'], when: { not: { section: inVariable } } })
	@acl.allow(readerRole, { read: ['anyRelated'], when: { comments: inVariable } })
	@acl.allow(readerRole, { read: ['noneRelated'], when: { not: { comments: inVariable } } })
	export class Article {
		slug = def.stringColumn().notNull().unique()
		status = def.stringColumn()
		kind = def.stringColumn()
		section = def.manyHasOne(Section, 'articles')
		comments = def.oneHasMany(Comment, 'article')
		alone = def.stringColumn().default('x')
		negated = def.stringColumn().default('x')
		both = def.stringColumn().default('x')
		either = def.stringColumn().default('x')
		negatedAndOther = def.stringColumn().default('x')
		negatedOrOther = def.stringColumn().default('x')
		notBoth = def.stringColumn().default('x')
		neither = def.stringColumn().default('x')
		related = def.stringColumn().default('x')
		notRelated = def.stringColumn().default('x')
		anyRelated = def.stringColumn().default('x')
		noneRelated = def.stringColumn().default('x')
	}

	export class Section {
		status = def.stringColumn()
		articles = def.oneHasMany(Article, 'section')
	}

	export class Comment {
		status = def.stringColumn()
		article = def.manyHasOne(Article, 'comments')
	}
}

test('ACL: a condition variable without values is false wherever a permission uses it', async () => {
	const tester = await createTester(createSchema(VariablePositionModel, schema => ({
		...schema,
		acl: {
			roles: {
				...schema.acl.roles,
				assumer: { entities: {}, variables: {}, content: { assumeMembership: { reader: true } } },
			},
		},
	})))
	await tester(gql`
		mutation {
			special: createArticle(data: {
				slug: "special", status: "open", kind: "special", section: { create: { status: "open" } }, comments: [{ create: { status: "open" } }]
			}) { ok }
			bare: createArticle(data: { slug: "bare", kind: "other" }) { ok }
		}
	`)
		.expect({ data: { special: { ok: true }, bare: { ok: true } } })
		.expect(200)

	const email = `john+${Date.now()}@doe.com`
	const identityId = await tester.tenant.signUp(email)
	const authKey = await tester.tenant.signIn(email)
	await tester.tenant.addProjectMember(identityId, tester.projectSlug, { role: 'assumer', variables: [] })

	const all = ['bare', 'special']
	const readableOn = {
		alone: [],
		negated: all,
		both: [],
		either: ['special'],
		negatedAndOther: ['special'],
		negatedOrOther: all,
		notBoth: all,
		neither: ['bare'],
		related: [],
		notRelated: all,
		anyRelated: [],
		noneRelated: all,
	}
	const fields = Object.keys(readableOn)
	const response = await tester(
		`query {
			listArticle(orderBy: [{ slug: asc }]) { slug ${fields.join(' ')} }
			${fields.map(it => `${it}: listArticle(filter: { ${it}: { eq: "x" } }, orderBy: [{ slug: asc }]) { slug }`).join('\n')}
		}`,
		{ authorizationToken: authKey },
	)
		.set('X-Contember-assume-membership', JSON.stringify({ memberships: [{ role: 'reader', variables: [{ name: 'status', values: [] }] }] }))
		.expect(200)
	const { listArticle, ...filtered } = response.body.data
	const slugs = (rows: Record<string, string>[]) => rows.map(it => it.slug)

	const shown = (field: string) => listArticle.filter((it: Record<string, string>) => it[field] === 'x')
	expect(Object.fromEntries(fields.map(field => [field, slugs(shown(field))]))).toStrictEqual(readableOn)
	expect(Object.fromEntries(fields.map(field => [field, slugs(filtered[field])]))).toStrictEqual(readableOn)
})
