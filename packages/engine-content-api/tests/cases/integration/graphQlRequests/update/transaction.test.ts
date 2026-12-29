import { test } from 'bun:test'
import { execute, failedTransaction, sqlTransaction } from '../../../../src/test.js'
import { SchemaBuilder } from '@contember/schema-definition'
import { Model } from '@contember/schema'
import { GQL, SQL } from '../../../../src/tags.js'
import { testUuid } from '../../../../src/testUuid.js'

test('executes in a transaction', async () => {
	await execute({
		schema: new SchemaBuilder()
			.entity('Author', e => e.column('name', c => c.type(Model.ColumnType.String)))
			.buildSchema(),
		query: GQL`mutation {
        transaction {
          ok
          updateAuthor(
              by: {id: "${testUuid(1)}"},
              data: {name: "John"}
            ) {
            ok
            author: node {
              id
            }
          }
          update2: updateAuthor(
              by: {id: "${testUuid(2)}"},
              data: {name: "Jack"}
            ) {
            ok
            author: node {
              id
            }
          }
        }
      }`,
		executes: [
			...sqlTransaction([
				{
					sql: SQL`select "root_"."id" from "public"."author" as "root_" where "root_"."id" = ?`,
					parameters: [testUuid(1)],
					response: { rows: [{ id: testUuid(1) }] },
				},
				{
					sql:
						SQL`with "newData_" as (select ? :: text as "name", "root_"."name" as "name_old__", "root_"."id"  from "public"."author" as "root_"  where "root_"."id" = ?) 
							update  "public"."author" set  "name" =  "newData_"."name"   from "newData_"  where "author"."id" = "newData_"."id"  returning "name_old__"`,
					parameters: ['John', testUuid(1)],
					response: { rows: [{ name_old__: 'Jack' }] },
				},
				{
					sql: SQL`select "root_"."id" as "root_id"
                     from "public"."author" as "root_"
                     where "root_"."id" = ?`,
					response: {
						rows: [{ root_id: testUuid(1) }],
					},
					parameters: [testUuid(1)],
				},
				{
					sql: SQL`select "root_"."id" from "public"."author" as "root_" where "root_"."id" = ?`,
					parameters: [testUuid(2)],
					response: { rows: [{ id: testUuid(2) }] },
				},
				{
					sql:
						SQL`with "newData_" as (select ? :: text as "name", "root_"."name" as "name_old__", "root_"."id"  from "public"."author" as "root_"  where "root_"."id" = ?) 
							update  "public"."author" set  "name" =  "newData_"."name"   from "newData_"  where "author"."id" = "newData_"."id"  returning "name_old__"`,
					parameters: ['Jack', testUuid(2)],
					response: { rows: [{ name_old__: 'Jack' }] },
				},
				{
					sql: SQL`select "root_"."id" as "root_id"
                     from "public"."author" as "root_"
                     where "root_"."id" = ?`,
					response: {
						rows: [{ root_id: testUuid(2) }],
					},
					parameters: [testUuid(2)],
				},
			]),
		],
		return: {
			data: {
				transaction: {
					updateAuthor: {
						ok: true,
						author: {
							id: testUuid(1),
						},
					},
					update2: {
						ok: true,
						author: {
							id: testUuid(2),
						},
					},
					ok: true,
				},
			},
		},
	})
})

test('executes fails a transaction', async () => {
	await execute({
		schema: new SchemaBuilder()
			.entity('Author', e => e.column('name', c => c.type(Model.ColumnType.String)))
			.buildSchema(),
		query: GQL`mutation {
        transaction {
          ok
          errorMessage
          updateAuthor(
              by: {id: "${testUuid(1)}"},
              data: {name: "John"}
            ) {
            ok
            author: node {
              id
            }
          }
          update2: updateAuthor(
              by: {id: "${testUuid(2)}"},
              data: {name: "Jack"}
            ) {
            ok
            author: node {
              id
            }
          }
        }
      }`,
		executes: [
			...failedTransaction([
				{
					sql: SQL`select "root_"."id" from "public"."author" as "root_" where "root_"."id" = ?`,
					parameters: [testUuid(1)],
					response: { rows: [{ id: testUuid(1) }] },
				},
				{
					sql:
						SQL`with "newData_" as (select ? :: text as "name", "root_"."name" as "name_old__", "root_"."id"  from "public"."author" as "root_"  where "root_"."id" = ?) 
							update  "public"."author" set  "name" =  "newData_"."name"   from "newData_"  where "author"."id" = "newData_"."id"  returning "name_old__"`,
					parameters: ['John', testUuid(1)],
					response: { rows: [{ name_old__: 'Jack' }] },
				},
				{
					sql: SQL`select "root_"."id" as "root_id"
                     from "public"."author" as "root_"
                     where "root_"."id" = ?`,
					response: {
						rows: [{ root_id: testUuid(1) }],
					},
					parameters: [testUuid(1)],
				},
				{
					sql: SQL`select "root_"."id" from "public"."author" as "root_" where "root_"."id" = ?`,
					parameters: [testUuid(2)],
					response: { rows: [] },
				},
			]),
		],
		return: {
			data: {
				transaction: {
					updateAuthor: {
						ok: false,
						author: null,
					},
					update2: {
						ok: false,
						author: null,
					},
					ok: false,
					errorMessage: `Execution has failed:\nupdate2: NotFoundOrDenied (for input {"id":"123e4567-e89b-12d3-a456-000000000002"})`,
				},
			},
		},
	})
})

test('returns aliased queries of a transaction under their aliases', async () => {
	await execute({
		schema: new SchemaBuilder()
			.entity('Author', e => e.column('name', c => c.type(Model.ColumnType.String)))
			.buildSchema(),
		query: GQL`mutation {
        transaction {
          before: query {
            author: getAuthor(by: {id: "${testUuid(1)}"}) {
              name
            }
          }
          op_1: updateAuthor(by: {id: "${testUuid(1)}"}, data: {name: "John"}) {
            ok
          }
          op_2: query {
            __typename
            author: getAuthor(by: {id: "${testUuid(1)}"}) {
              name
            }
          }
        }
      }`,
		executes: [
			...sqlTransaction([
				{
					sql: SQL`select "root_"."name" as "root_name", "root_"."id" as "root_id" from "public"."author" as "root_" where "root_"."id" = ?`,
					parameters: [testUuid(1)],
					response: { rows: [{ root_name: 'Jack', root_id: testUuid(1) }] },
				},
				{
					sql: SQL`select "root_"."id" from "public"."author" as "root_" where "root_"."id" = ?`,
					parameters: [testUuid(1)],
					response: { rows: [{ id: testUuid(1) }] },
				},
				{
					sql:
						SQL`with "newData_" as (select ? :: text as "name", "root_"."name" as "name_old__", "root_"."id"  from "public"."author" as "root_"  where "root_"."id" = ?) 
							update  "public"."author" set  "name" =  "newData_"."name"   from "newData_"  where "author"."id" = "newData_"."id"  returning "name_old__"`,
					parameters: ['John', testUuid(1)],
					response: { rows: [{ name_old__: 'Jack' }] },
				},
				{
					sql: SQL`select "root_"."name" as "root_name", "root_"."id" as "root_id" from "public"."author" as "root_" where "root_"."id" = ?`,
					parameters: [testUuid(1)],
					response: { rows: [{ root_name: 'John', root_id: testUuid(1) }] },
				},
			]),
		],
		return: {
			data: {
				transaction: {
					before: { author: { name: 'Jack' } },
					op_1: { ok: true },
					op_2: { __typename: 'Query', author: { name: 'John' } },
				},
			},
		},
	})
})

test.each(['op_2', 'ok', 'errorMessage', 'errors', 'validation'])('returns null for a query aliased %s in a failed transaction', async alias => {
	await execute({
		schema: new SchemaBuilder()
			.entity('Author', e => e.column('name', c => c.type(Model.ColumnType.String)))
			.buildSchema(),
		query: GQL`mutation {
        transaction {
          op_1: updateAuthor(by: {id: "${testUuid(1)}"}, data: {name: "John"}) {
            ok
          }
          ${alias}: query {
            author: getAuthor(by: {id: "${testUuid(1)}"}) {
              name
            }
          }
        }
      }`,
		executes: [
			...failedTransaction([
				{
					sql: SQL`select "root_"."id" from "public"."author" as "root_" where "root_"."id" = ?`,
					parameters: [testUuid(1)],
					response: { rows: [] },
				},
			]),
		],
		return: {
			data: {
				transaction: {
					op_1: { ok: false },
					[alias]: null,
				},
			},
		},
	})
})

const authorSchema = new SchemaBuilder()
	.entity('Author', e => e.column('name', c => c.type(Model.ColumnType.String)))
	.buildSchema()

const sqlFindAuthor = (id: string, found: boolean) => ({
	sql: SQL`select "root_"."id" from "public"."author" as "root_" where "root_"."id" = ?`,
	parameters: [id],
	response: { rows: found ? [{ id }] : [] },
})

const sqlUpdateAuthor = (id: string) => ({
	sql:
		SQL`with "newData_" as (select ? :: text as "name", "root_"."name" as "name_old__", "root_"."id"  from "public"."author" as "root_"  where "root_"."id" = ?) 
		update  "public"."author" set  "name" =  "newData_"."name"   from "newData_"  where "author"."id" = "newData_"."id"  returning "name_old__"`,
	parameters: ['John', id],
	response: { rows: [{ name_old__: 'Jack' }] },
})

const sqlReadAuthor = (id: string) => ({
	sql: SQL`select "root_"."name" as "root_name", "root_"."id" as "root_id" from "public"."author" as "root_" where "root_"."id" = ?`,
	parameters: [id],
	response: { rows: [{ root_name: 'John', root_id: id }] },
})

test.each(['ok', 'errorMessage', 'errors', 'validation'])('rolls back when a mutation aliased %s fails', async alias => {
	await execute({
		schema: authorSchema,
		query: GQL`mutation {
        transaction {
          trxOk: ok
          trxErrorMessage: errorMessage
          trxErrors: errors { type }
          trxValidation: validation { valid }
          first: updateAuthor(by: {id: "${testUuid(1)}"}, data: {name: "John"}) {
            ok
          }
          ${alias}: updateAuthor(by: {id: "${testUuid(2)}"}, data: {name: "John"}) {
            ok
            errors { type }
          }
        }
      }`,
		executes: failedTransaction([
			sqlFindAuthor(testUuid(1), true),
			sqlUpdateAuthor(testUuid(1)),
			sqlFindAuthor(testUuid(2), false),
		]),
		return: {
			data: {
				transaction: {
					trxOk: false,
					trxErrorMessage: `Execution has failed:\n${alias}: NotFoundOrDenied (for input {"id":"${testUuid(2)}"})`,
					trxErrors: [{ type: 'NotFoundOrDenied' }],
					trxValidation: { valid: true },
					first: { ok: false },
					[alias]: { ok: false, errors: [{ type: 'NotFoundOrDenied' }] },
				},
			},
		},
	})
})

test.each([
	{ authorExists: true, trxErrors: [], data: { author: { name: 'John' } } },
	{ authorExists: false, trxErrors: [{ type: 'NotFoundOrDenied' }], data: null },
])('returns errors under an alias next to a query aliased errors %p', async ({ authorExists, trxErrors, data }) => {
	const id = testUuid(1)
	await execute({
		schema: authorSchema,
		query: GQL`mutation {
        transaction {
          e: errors { type }
          updateAuthor(by: {id: "${id}"}, data: {name: "John"}) {
            ok
          }
          errors: query {
            author: getAuthor(by: {id: "${id}"}) {
              name
            }
          }
        }
      }`,
		executes: authorExists
			? sqlTransaction([sqlFindAuthor(id, true), sqlUpdateAuthor(id), sqlReadAuthor(id)])
			: failedTransaction([sqlFindAuthor(id, false)]),
		return: { data: { transaction: { e: trxErrors, updateAuthor: { ok: authorExists }, errors: data } } },
	})
})

test('returns null for a query of a failed transaction aliased like an Object.prototype member', async () => {
	await execute({
		schema: authorSchema,
		query: GQL`mutation {
        transaction {
          updateAuthor(by: {id: "${testUuid(1)}"}, data: {name: "John"}) {
            ok
          }
          toString: query {
            author: getAuthor(by: {id: "${testUuid(1)}"}) {
              name
            }
          }
        }
      }`,
		executes: failedTransaction([sqlFindAuthor(testUuid(1), false)]),
		return: { data: { transaction: { updateAuthor: { ok: false }, toString: null } } },
		// graphql-js builds the query tree with a plain object, where this alias hits Object.prototype
		graphqlJsReturn: {
			errors: [{ message: 'GraphQlQueryAstFactory: cannot merge Function and ObjectNode' }],
			data: null,
		},
		graphqlJsExecutes: [],
	})
})
