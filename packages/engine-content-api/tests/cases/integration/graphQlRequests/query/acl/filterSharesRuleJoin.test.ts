import { SchemaBuilder } from '@contember/schema-definition'
import { Acl } from '@contember/schema'
import { test } from 'bun:test'
import { execute } from '../../../../../src/test'
import { GQL, SQL } from '../../../../../src/tags'
import { testUuid } from '../../../../../src/testUuid'

const schema = new SchemaBuilder()
	.entity('Company', e => e.column('name').column('branch').column('status'))
	.entity('Task', e => e.column('title').manyHasOne('company', r => r.target('Company')))
	.buildSchema()

const permissions: Acl.Permissions = {
	Company: { predicates: { own: { status: { eq: 'open' } } }, operations: { read: { id: 'own', name: 'own' } } },
	Task: { predicates: { own: { company: { branch: { eq: 'mine' } } } }, operations: { read: { id: 'own', title: 'own', company: 'own' } } },
}

test('a negated filter and the read rule over the same relation join its table once', async () => {
	await execute({
		schema,
		permissions,
		variables: {},
		query: GQL`query { listTask(filter: { not: { company: { name: { eq: "x" } } } }) { id } }`,
		executes: [{
			sql: SQL`
				select "root_"."id" as "root_id" from "public"."task" as "root_"
				left join "public"."company" as "root_company" on "root_"."company_id" = "root_company"."id"
				where not("root_company"."name" = ? and coalesce("root_company"."status" = ?, false)) and "root_company"."branch" = ?
			`,
			parameters: ['x', 'open', 'mine'],
			response: { rows: [{ root_id: testUuid(1) }] },
		}],
		return: { data: { listTask: [{ id: testUuid(1) }] } },
	})
})
