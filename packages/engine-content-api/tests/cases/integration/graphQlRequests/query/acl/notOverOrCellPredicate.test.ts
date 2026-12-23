import { SchemaBuilder } from '@contember/schema-definition'
import { Acl, Model } from '@contember/schema'
import { test } from 'bun:test'
import { execute } from '../../../../../src/test.js'
import { GQL, SQL } from '../../../../../src/tags.js'
import { testUuid } from '../../../../../src/testUuid.js'

// A condition on a guarded cell holds on a masked cell iff it holds on NULL, and its negation iff the condition does
// not. Under a negation the guard is `coalesce(guard, false)`: neither the masked value nor a NULL guard (a nullable
// guard column, or an absent to-one hop it traverses) can turn into a row-inclusion signal. Outside a negation it
// stays `cond AND guard`, which keeps it sargable.

const schema = new SchemaBuilder()
	.entity('Author', e =>
		e
			.column('secretA')
			.column('secretB')
			.column('visibleA', c => c.type(Model.ColumnType.Bool))
			.column('visibleB', c => c.type(Model.ColumnType.Bool)))
	.buildSchema()

const permissions: Acl.Permissions = {
	Author: {
		predicates: {
			// two DIFFERENT cell-level read guards
			guardA: { visibleA: { eq: true } },
			guardB: { visibleB: { eq: true } },
		},
		operations: {
			read: {
				id: true, // row is always readable -> keeps WHERE free of row-level noise
				visibleA: true,
				visibleB: true,
				secretA: 'guardA',
				secretB: 'guardB',
			},
		},
	},
}

test('NOT(A OR B) over two differently-guarded cells keeps each guard beside its field condition', async () => {
	await execute({
		schema,
		permissions,
		variables: {},
		query: GQL`
        query {
          listAuthor(filter: { not: { or: [ { secretA: { eq: "X" } }, { secretB: { eq: "Y" } } ] } }) {
            id
          }
        }`,
		executes: [
			{
				sql: SQL`
					select "root_"."id" as "root_id" from "public"."author" as "root_"
					where not(("root_"."secret_a" = ? and coalesce("root_"."visible_a" = ?, false) or "root_"."secret_b" = ? and coalesce("root_"."visible_b" = ?, false)))
				`,
				parameters: ['X', true, 'Y', true],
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

test('single-field NOT over a guarded cell keeps the guard inside the negation', async () => {
	await execute({
		schema,
		permissions,
		variables: {},
		query: GQL`
        query {
          listAuthor(filter: { not: { secretA: { eq: "X" } } }) {
            id
          }
        }`,
		executes: [
			{
				sql: SQL`
					select "root_"."id" as "root_id" from "public"."author" as "root_"
					where not("root_"."secret_a" = ? and coalesce("root_"."visible_a" = ?, false))
				`,
				parameters: ['X', true],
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

test('isNull on a guarded cell matches a masked cell like a NULL', async () => {
	await execute({
		schema,
		permissions,
		variables: {},
		query: GQL`
        query {
          listAuthor(filter: { secretA: { isNull: true } }) {
            id
          }
        }`,
		executes: [
			{
				sql: SQL`
					select "root_"."id" as "root_id"
					from "public"."author" as "root_"
					where ("root_"."secret_a" is null or not coalesce("root_"."visible_a" = ?, false))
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

test('a guarded cell condition keeps the optimization of its sibling conditions', async () => {
	// `visibleB` makes the first `or` operand superfluous on its own; the masked atom must not change that.
	await execute({
		schema,
		permissions,
		variables: {},
		query: GQL`
        query {
          listAuthor(filter: { visibleB: { eq: true }, secretA: { eq: "X" }, or: [{ visibleB: { eq: true } }, { id: { isNull: true } }] }) {
            id
          }
        }`,
		executes: [
			{
				sql: SQL`
					select "root_"."id" as "root_id"
					from "public"."author" as "root_"
					where "root_"."visible_b" = ? and "root_"."secret_a" = ? and "root_"."visible_a" = ?
				`,
				parameters: [true, 'X', true],
				response: { rows: [] },
			},
		],
		return: {
			data: {
				listAuthor: [],
			},
		},
	})
})
