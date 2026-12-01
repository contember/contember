import { expect, test } from 'bun:test'
import { createTester, gql } from '../../src/tester.js'
import { createSchema, SchemaDefinition as def } from '@contember/schema-definition'

namespace ArticleModel {
	export class Article {
		slug = def.stringColumn().unique()
		tags = def.manyHasMany(Tag, 'articles')
	}

	export class Tag {
		slug = def.stringColumn().unique()
		articles = def.manyHasManyInverse(Article, 'tags')
	}
}

test('System API: events query by part of tuple', async () => {
	const tester = await createTester(createSchema(ArticleModel))

	const result = await tester(
		gql`
			mutation {
				createTag(data: { slug: "graphql" }) {
					ok
				}
                createArticle(data: { slug: "hello-world", tags: [{ connect: { slug: "graphql" } }] }) {
                    ok
					node {
						id
					}
                }
			}
		`,
	)
		.expect(200)
	const articleId = result.body.data.createArticle.node.id

	await tester(
		gql`
			query($args: EventsArgs) {
				events(args: $args) {
					id
					type
					tableName
                }
			}
		`,
		{
			path: '/system/' + tester.projectSlug,
			variables: {
				args: {
					filter: {
						rows: [
							{
								tableName: 'article_tags',
								primaryKey: [articleId, null],
							},
						],
					},
				},
			},
		},
	)
		.expect(response => {
			expect(response.body.data.events).toBeArray()
			expect(response.body.data.events).toHaveLength(1)
			expect(response.body.data.events[0].tableName).toBe('article_tags')
		})
		.expect(200)
})

const eventsQuery = gql`
	query($args: EventsArgs) {
		events(args: $args) {
			id
		}
	}
`

test('System API: events query rejects a malformed createdAt range as a validation error', async () => {
	const tester = await createTester(createSchema(ArticleModel))

	await tester(eventsQuery, {
		path: '/system/' + tester.projectSlug,
		variables: {
			args: {
				filter: {
					// Both bounds joined into `from`, `to` left empty.
					createdAt: { from: '2026-01-01T00:00:00.000Z,2026-02-01T00:00:00.000Z', to: '' },
				},
			},
		},
	})
		.expect(response => {
			expect(response.body.data).toBeUndefined()
			const messages: string[] = response.body.errors.map((it: { message: string }) => it.message)
			expect(messages).toHaveLength(2)
			expect(messages[0]).toContain('at "args.filter.createdAt.from"')
			expect(messages[0]).toContain('DateTime cannot represent an invalid date')
			expect(messages[1]).toContain('at "args.filter.createdAt.to"')
			expect(messages.join('\n')).not.toContain('timestamp with time zone')
		})
		.expect(400)
})

test('System API: events query rejects a malformed appliedAt bound as a validation error', async () => {
	const tester = await createTester(createSchema(ArticleModel))

	await tester(eventsQuery, {
		path: '/system/' + tester.projectSlug,
		variables: { args: { filter: { appliedAt: { to: 'yesterday' } } } },
	})
		.expect(response => {
			expect(response.body.data).toBeUndefined()
			expect(response.body.errors).toHaveLength(1)
			expect(response.body.errors[0].message).toContain('at "args.filter.appliedAt.to"')
			expect(response.body.errors[0].message).toContain('DateTime cannot represent an invalid date')
		})
		.expect(400)
})

test('System API: events query rejects a malformed date literal as a validation error', async () => {
	const tester = await createTester(createSchema(ArticleModel))

	await tester(
		gql`
			query {
				events(args: { filter: { createdAt: { from: "not a date" } } }) {
					id
				}
			}
		`,
		{ path: '/system/' + tester.projectSlug },
	)
		.expect(response => {
			expect(response.body.data).toBeUndefined()
			expect(response.body.errors).toHaveLength(1)
			expect(response.body.errors[0].message).toContain('DateTime cannot represent an invalid date: "not a date"')
			// A literal error carries no input path; its location points at the offending value instead.
			expect(response.body.errors[0].locations).toHaveLength(1)
		})
		.expect(400)

	await tester(
		gql`
			query {
				events(args: { filter: { appliedAt: { to: 123 } } }) {
					id
				}
			}
		`,
		{ path: '/system/' + tester.projectSlug },
	)
		.expect(response => {
			expect(response.body.data).toBeUndefined()
			expect(response.body.errors).toHaveLength(1)
			expect(response.body.errors[0].message).toContain('DateTime cannot represent a non string value')
			expect(response.body.errors[0].locations).toHaveLength(1)
		})
		.expect(400)
})

test('System API: events query accepts a valid createdAt range', async () => {
	const tester = await createTester(createSchema(ArticleModel))

	await tester(gql`mutation { createTag(data: { slug: "graphql" }) { ok } }`).expect(200)

	await tester(eventsQuery, {
		path: '/system/' + tester.projectSlug,
		variables: { args: { filter: { createdAt: { from: '2000-01-01T00:00:00.000Z', to: '2999-12-31T23:59:59.999Z' } } } },
	})
		.expect(response => {
			expect(response.body.errors).toBeUndefined()
			expect(response.body.data.events).toHaveLength(1)
		})
		.expect(200)
})
