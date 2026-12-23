import { SchemaBuilder } from '@contember/schema-definition'
import { Acl, Model } from '@contember/schema'
import { test } from 'bun:test'
import { execute } from '../../../../../src/test'
import { GQL, SQL } from '../../../../../src/tags'
import { testUuid } from '../../../../../src/testUuid'

// In the legacy join mode a many-has-many hop inside a has-many subquery is LEFT JOINed through its junction.
// The read guard is evaluated on each joined row together with the condition, so an unreadable tag never matches, and
// all hops of the relation share one join, so their conditions meet on the same tag.

const schema = new SchemaBuilder()
	.entity('Author', e => e.column('name').oneHasMany('posts', r => r.target('Post').ownedBy('author')))
	.entity('Post', e => e.column('title').manyHasMany('tags', r => r.target('Tag')))
	.entity('Tag', e => e.column('label').column('isPublic', c => c.type(Model.ColumnType.Bool)))
	.buildSchema()

const permissions: Acl.Permissions = {
	Author: { predicates: {}, operations: { read: { id: true, name: true, posts: true } } },
	Post: { predicates: {}, operations: { read: { id: true, title: true, author: true, tags: true } } },
	Tag: {
		predicates: { pub: { isPublic: { eq: true } } },
		operations: { read: { id: 'pub', label: 'pub', isPublic: 'pub' } },
	},
}

test('a condition through a many-has-many join is evaluated together with the read guard of the target', async () => {
	await execute({
		schema,
		settings: { useExistsInHasManyFilter: false },
		permissions,
		variables: {},
		query: GQL`
        query {
          listAuthor(filter: { posts: { tags: { label: { eq: "x" } } } }) {
            id
          }
        }`,
		executes: [
			{
				sql: SQL`
					select "root_"."id" as "root_id"
					from "public"."author" as "root_"
					where exists (select 1 from "public"."post" as "root_posts"
						left join "public"."post_tags" as "root_posts_x_root_posts_tags$0" on "root_posts"."id" = "root_posts_x_root_posts_tags$0"."post_id"
						left join "public"."tag" as "root_posts_tags$0" on "root_posts_x_root_posts_tags$0"."tag_id" = "root_posts_tags$0"."id"
						where "root_"."id" = "root_posts"."author_id" and ("root_posts_tags$0"."label" = ? and coalesce("root_posts_tags$0"."is_public" = ?, false)))
				`,
				parameters: ['x', true],
				response: { rows: [{ root_id: testUuid(1) }] },
			},
		],
		return: {
			data: {
				listAuthor: [{ id: testUuid(1) }],
			},
		},
	})
})

test('isNull through a many-has-many join is evaluated together with the read guard of the target', async () => {
	await execute({
		schema,
		settings: { useExistsInHasManyFilter: false },
		permissions,
		variables: {},
		query: GQL`
        query {
          listAuthor(filter: { posts: { tags: { id: { isNull: true } } } }) {
            id
          }
        }`,
		executes: [
			{
				sql: SQL`
					select "root_"."id" as "root_id"
					from "public"."author" as "root_"
					where exists (select 1 from "public"."post" as "root_posts"
						left join "public"."post_tags" as "root_posts_x_root_posts_tags$0" on "root_posts"."id" = "root_posts_x_root_posts_tags$0"."post_id"
						left join "public"."tag" as "root_posts_tags$0" on "root_posts_x_root_posts_tags$0"."tag_id" = "root_posts_tags$0"."id"
						where "root_"."id" = "root_posts"."author_id" and ("root_posts_tags$0"."id" is null and coalesce("root_posts_tags$0"."is_public" = ?, false)))
				`,
				parameters: [true],
				response: { rows: [{ root_id: testUuid(1) }] },
			},
		],
		return: {
			data: {
				listAuthor: [{ id: testUuid(1) }],
			},
		},
	})
})

test('two hops of one relation share the join, also when only one of them tests isNull', async () => {
	await execute({
		schema,
		settings: { useExistsInHasManyFilter: false },
		permissions,
		variables: {},
		query: GQL`
        query {
          listAuthor(filter: { posts: { and: [{ tags: { label: { eq: "x" } } }, { tags: { id: { isNull: true } } }] } }) {
            id
          }
        }`,
		executes: [
			{
				sql: SQL`
					select "root_"."id" as "root_id"
					from "public"."author" as "root_"
					where exists (select 1 from "public"."post" as "root_posts"
						left join "public"."post_tags" as "root_posts_x_root_posts_tags$0" on "root_posts"."id" = "root_posts_x_root_posts_tags$0"."post_id"
						left join "public"."tag" as "root_posts_tags$0" on "root_posts_x_root_posts_tags$0"."tag_id" = "root_posts_tags$0"."id"
						where "root_"."id" = "root_posts"."author_id"
							and ("root_posts_tags$0"."label" = ? and coalesce("root_posts_tags$0"."is_public" = ?, false))
							and ("root_posts_tags$0"."id" is null and coalesce("root_posts_tags$0"."is_public" = ?, false)))
				`,
				parameters: ['x', true, true],
				response: { rows: [{ root_id: testUuid(1) }] },
			},
		],
		return: {
			data: {
				listAuthor: [{ id: testUuid(1) }],
			},
		},
	})
})
