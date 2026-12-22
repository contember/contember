import { test } from 'bun:test'
import { execute, failedTransaction, sqlTransaction } from '../../../../src/test.js'
import { SchemaBuilder } from '@contember/schema-definition'
import { Acl, Model } from '@contember/schema'
import { GQL, SQL } from '../../../../src/tags.js'
import { testUuid } from '../../../../src/testUuid.js'

test('delete post with additional filter', async () => {
	await execute({
		schema: new SchemaBuilder()
			.entity('Post', entity => entity.column('locale', c => c.type(Model.ColumnType.String)))
			.buildSchema(),
		query: GQL`
        mutation {
          deletePost(by: {id: "${testUuid(1)}"}, filter: {locale: {eq: "cs"}}) {
            ok
          }
        }`,
		executes: [
			...sqlTransaction([
				{
					sql: SQL`select "root_"."id" from "public"."post" as "root_" where "root_"."id" = ?`,
					parameters: [testUuid(1)],
					response: { rows: [{ id: testUuid(1) }] },
				},
				{
					sql: SQL`select "root_"."id" as "id", true as "allowed" from "public"."post" as "root_" where "root_"."id" = ? and "root_"."locale" = ?`,
					parameters: [testUuid(1), 'cs'],
					response: { rows: [{ id: testUuid(1), allowed: true }] },
				},
				{
					sql: SQL`delete from "public"."post" where "id" in (?)`,
					parameters: [testUuid(1)],
					response: {},
				},
			]),
		],
		return: {
			data: {
				deletePost: {
					ok: true,
				},
			},
		},
	})
})

const conditionalColumnPermissions: Acl.Permissions = {
	Post: {
		predicates: {
			published: { isPublished: { eq: true } },
		},
		operations: {
			read: { id: true, isPublished: true, locale: 'published' },
			delete: true,
		},
	},
}

test('applies the read predicate of a column in the filter', async () => {
	await execute({
		schema: new SchemaBuilder()
			.entity('Post', e =>
				e
					.column('locale', c => c.type(Model.ColumnType.String))
					.column('isPublished', c => c.type(Model.ColumnType.Bool)))
			.buildSchema(),
		permissions: conditionalColumnPermissions,
		variables: {},
		query: GQL`
        mutation {
          deletePost(by: {id: "${testUuid(1)}"}, filter: {locale: {eq: "cs"}}) {
            ok
            errors { type }
          }
        }`,
		executes: [
			...failedTransaction([
				{
					sql: SQL`select "root_"."id" from "public"."post" as "root_" where "root_"."id" = ?`,
					parameters: [testUuid(1)],
					response: { rows: [{ id: testUuid(1) }] },
				},
				{
					sql:
						SQL`select "root_"."id" as "id", true as "allowed" from "public"."post" as "root_" where "root_"."id" = ? and "root_"."locale" = ? and "root_"."is_published" = ?`,
					parameters: [testUuid(1), 'cs', true],
					response: { rows: [] },
				},
			]),
		],
		return: {
			data: {
				deletePost: {
					ok: false,
					errors: [{ type: 'NotFoundOrDenied' }],
				},
			},
		},
	})
})
