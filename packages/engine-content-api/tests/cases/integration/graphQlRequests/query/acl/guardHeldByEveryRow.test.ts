import { SchemaBuilder } from '@contember/schema-definition'
import { Acl, Model } from '@contember/schema'
import { test } from 'bun:test'
import { execute } from '../../../../../src/test.js'
import { GQL, SQL } from '../../../../../src/tags.js'
import { testUuid } from '../../../../../src/testUuid.js'

// The filter reaches the user from its doctor, so the second part of the user's rule holds on every user it can reach.

const schema = new SchemaBuilder()
	.entity('Visit', e => e.manyHasOne('doctor', r => r.target('Doctor')))
	.entity('Doctor', e => e.oneHasOne('user', r => r.target('User').inversedBy('doctor')))
	.entity('User', e => e.column('name').column('isPublic', c => c.type(Model.ColumnType.Bool)))
	.buildSchema()

const permissions: Acl.Permissions = {
	Visit: { predicates: {}, operations: { read: { id: true, doctor: true } } },
	Doctor: { predicates: {}, operations: { read: { id: true, user: true } } },
	User: {
		predicates: { publicOrDoctor: { or: [{ isPublic: { eq: true } }, { doctor: { id: { isNull: false } } }] } },
		operations: { read: { id: 'publicOrDoctor', name: 'publicOrDoctor', doctor: 'publicOrDoctor' } },
	},
}

test('a read guard that holds on every row the filter can reach is not joined', async () => {
	await execute({
		schema,
		permissions,
		variables: {},
		query: GQL`
        query {
          listVisit(filter: { doctor: { user: { name: { eq: "x" } } } }) {
            id
          }
        }`,
		executes: [
			{
				sql: SQL`
					select "root_"."id" as "root_id" from "public"."visit" as "root_"
					left join "public"."doctor" as "root_doctor" on "root_"."doctor_id" = "root_doctor"."id"
					left join "public"."user" as "root_doctor_user" on "root_doctor"."user_id" = "root_doctor_user"."id"
					where "root_doctor_user"."name" = ?
				`,
				parameters: ['x'],
				response: {
					rows: [{ root_id: testUuid(1) }],
				},
			},
		],
		return: {
			data: {
				listVisit: [{ id: testUuid(1) }],
			},
		},
	})
})
