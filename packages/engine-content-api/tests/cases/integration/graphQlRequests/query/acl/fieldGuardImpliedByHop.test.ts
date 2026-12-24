import { SchemaBuilder } from '@contember/schema-definition'
import { Acl, Model } from '@contember/schema'
import { test } from 'bun:test'
import { execute } from '../../../../../src/test.js'
import { GQL, SQL } from '../../../../../src/tags.js'
import { testUuid } from '../../../../../src/testUuid.js'

// A person's branch is readable in the user's branches, or where the person shares a readable deal. Filtering deals
// by the branch of their people used to carry that whole rule on every branch hop, and its loop back to deals
// multiplied rows. Where the hop's own `eq` / `in` already implies a part of the rule, the rule holds there.

const schema = new SchemaBuilder()
	.entity('Branch', e => e.column('name'))
	.entity('Person', e =>
		e
			.column('name')
			.manyHasOne('branch', r => r.target('Branch'))
			.oneHasMany('fees', r => r.target('Fee').ownedBy('person')))
	.entity('Deal', e =>
		e
			.column('amount', c => c.type(Model.ColumnType.Int))
			.manyHasOne('responsible', r => r.target('Person'))
			.oneHasMany('fees', r => r.target('Fee').ownedBy('deal')))
	.entity('Fee', e => e.column('percentage', c => c.type(Model.ColumnType.Int)))
	.buildSchema()

const permissions: Acl.Permissions = {
	Branch: { predicates: {}, operations: { read: { id: true, name: true } } },
	Person: {
		predicates: {
			branchReadable: { or: [{ branch: { id: 'branch' } }, { fees: { deal: { amount: { gt: 0 } } } }] },
		},
		operations: { read: { id: true, name: true, fees: true, branch: 'branchReadable' } },
	},
	Deal: { predicates: {}, operations: { read: { id: true, amount: true, responsible: true, fees: true } } },
	Fee: { predicates: {}, operations: { read: { id: true, percentage: true, deal: true, person: true } } },
}

const branch1 = testUuid(101)
const branch2 = testUuid(102)
const branch3 = testUuid(103)

const run = async (filter: string, sql: string, parameters: unknown[]) => {
	await execute({
		schema,
		// Has-many hops inside the rule are LEFT JOINs here, as in the shape that multiplied rows.
		settings: { content: { useExistsInHasManyFilter: false } },
		permissions,
		variables: { branch: { in: [branch1, branch2] } },
		query: GQL`query { listDeal(filter: ${filter}) { id } }`,
		executes: [{ sql, parameters, response: { rows: [{ root_id: testUuid(1) }] } }],
		return: { data: { listDeal: [{ id: testUuid(1) }] } },
	})
}

test('a branch filter inside the readable branches drops the branch field guard', async () => {
	await run(
		`{ or: [{ responsible: { branch: { id: { eq: "${branch1}" } } } }, { fees: { person: { branch: { id: { in: ["${branch1}"] } } } } }] }`,
		SQL`
			select "root_"."id" as "root_id" from "public"."deal" as "root_"
			left join "public"."person" as "root_responsible" on "root_"."responsible_id" = "root_responsible"."id"
			where ("root_responsible"."branch_id" = ? or exists (select 1 from "public"."fee" as "root_fees"
				left join "public"."person" as "root_fees_person" on "root_fees"."person_id" = "root_fees_person"."id"
				where "root_"."id" = "root_fees"."deal_id" and "root_fees_person"."branch_id" in (?)))
		`,
		[branch1, branch1],
	)
})

test('a branch filter outside the readable branches keeps the branch field guard', async () => {
	await run(
		`{ responsible: { branch: { id: { eq: "${branch3}" } } } }`,
		SQL`
			select "root_"."id" as "root_id" from "public"."deal" as "root_"
			left join "public"."person" as "root_responsible" on "root_"."responsible_id" = "root_responsible"."id"
			left join "public"."branch" as "root_responsible_branch$$" on "root_responsible"."branch_id" = "root_responsible_branch$$"."id"
				and coalesce(("root_responsible"."branch_id" in (?, ?) or exists (select 1 from "public"."fee" as "root_responsible_fees"
					left join "public"."deal" as "root_responsible_fees_deal" on "root_responsible_fees"."deal_id" = "root_responsible_fees_deal"."id"
					where "root_responsible"."id" = "root_responsible_fees"."person_id" and "root_responsible_fees_deal"."amount" > ?)), false)
			where "root_responsible_branch$$"."id" = ?
		`,
		[branch1, branch2, 0, branch3],
	)
})

test('a negated branch filter keeps the branch field guard', async () => {
	// Where the branch is not readable, the condition is FALSE and the row is returned, also when the plain hop would read NULL.
	await run(
		`{ not: { responsible: { branch: { id: { eq: "${branch1}" } } } } }`,
		SQL`
			select "root_"."id" as "root_id" from "public"."deal" as "root_"
			left join "public"."person" as "root_responsible" on "root_"."responsible_id" = "root_responsible"."id"
			left join "public"."branch" as "root_responsible_branch$$" on "root_responsible"."branch_id" = "root_responsible_branch$$"."id" and coalesce(("root_responsible"."branch_id" in (?, ?) or exists (select 1 from "public"."fee" as "root_responsible_fees"
			left join "public"."deal" as "root_responsible_fees_deal" on "root_responsible_fees"."deal_id" = "root_responsible_fees_deal"."id"
			where "root_responsible"."id" = "root_responsible_fees"."person_id" and "root_responsible_fees_deal"."amount" > ?)), false)
			where not(coalesce("root_responsible_branch$$"."id" = ?, case when "root_responsible_branch$$"."id" is null then false end))
		`,
		[branch1, branch2, 0, branch1],
	)
})

test('a sibling hop on the same relation keeps the whole branch field guard', async () => {
	// The implied hop compiles to the plain foreign key, so it never shares the guarded join of the other hop.
	await run(
		`{ responsible: { or: [{ branch: { id: { eq: "${branch1}" } } }, { branch: { name: { eq: "x" } } }] } }`,
		SQL`
			select "root_"."id" as "root_id" from "public"."deal" as "root_"
			left join "public"."person" as "root_responsible" on "root_"."responsible_id" = "root_responsible"."id"
			left join "public"."branch" as "root_responsible_branch$$" on "root_responsible"."branch_id" = "root_responsible_branch$$"."id"
				and coalesce(("root_responsible"."branch_id" in (?, ?) or exists (select 1 from "public"."fee" as "root_responsible_fees"
					left join "public"."deal" as "root_responsible_fees_deal" on "root_responsible_fees"."deal_id" = "root_responsible_fees_deal"."id"
					where "root_responsible"."id" = "root_responsible_fees"."person_id" and "root_responsible_fees_deal"."amount" > ?)), false)
			where ("root_responsible"."branch_id" = ? or "root_responsible_branch$$"."name" = ?)
		`,
		[branch1, branch2, 0, branch1, 'x'],
	)
})

test('a branch field guard the hop implies only partly stays whole', async () => {
	// Simplified with the first hop's facts, the guard would also gate the second hop, which tests another branch.
	await execute({
		schema,
		permissions: {
			...permissions,
			Person: {
				predicates: { branchReadable: { and: [{ branch: { id: 'branch' } }, { name: { eq: 'pub' } }] } },
				operations: { read: { id: true, name: true, fees: true, branch: 'branchReadable' } },
			},
		},
		variables: { branch: { in: [branch1, branch2] } },
		query:
			GQL`query { listDeal(filter: { responsible: { or: [{ branch: { id: { eq: "${branch1}" } } }, { branch: { name: { eq: "x" } } }] } }) { id } }`,
		executes: [{
			sql: SQL`
				select "root_"."id" as "root_id" from "public"."deal" as "root_"
				left join "public"."person" as "root_responsible" on "root_"."responsible_id" = "root_responsible"."id"
				left join "public"."branch" as "root_responsible_branch$$" on "root_responsible"."branch_id" = "root_responsible_branch$$"."id"
					and coalesce("root_responsible"."branch_id" in (?, ?) and "root_responsible"."name" = ?, false)
				where ("root_responsible_branch$$"."id" = ? or "root_responsible_branch$$"."name" = ?)
			`,
			parameters: [branch1, branch2, 'pub', branch1, 'x'],
			response: { rows: [{ root_id: testUuid(1) }] },
		}],
		return: { data: { listDeal: [{ id: testUuid(1) }] } },
	})
})

test('a hop without its field guard shares the read-guarded join of an order by', async () => {
	// Both read the branch through its row predicate with no join condition; the guarded sibling keeps its own join.
	await execute({
		schema,
		settings: { content: { useExistsInHasManyFilter: false } },
		permissions: {
			...permissions,
			Branch: { predicates: { pub: { name: { notEq: 'secret' } } }, operations: { read: { id: 'pub', name: 'pub' } } },
		},
		variables: { branch: { in: [branch1, branch2] } },
		query: GQL`query { listDeal(
			filter: { or: [{ responsible: { branch: { id: { eq: "${branch1}" } } } }, { responsible: { branch: { name: { eq: "x" } } } }] },
			orderBy: [{ responsible: { branch: { name: asc } } }]
		) { id } }`,
		executes: [{
			sql: SQL`
				select "root_"."id" as "root_id" from "public"."deal" as "root_"
				left join "public"."person" as "root_responsible" on "root_"."responsible_id" = "root_responsible"."id"
				left join (select "root_responsible_branch$".* from "public"."branch" as "root_responsible_branch$" where "root_responsible_branch$"."name" != ?)
					as "root_responsible_branch$" on "root_responsible"."branch_id" = "root_responsible_branch$"."id"
				left join (select "root_responsible_branch$$".* from "public"."branch" as "root_responsible_branch$$" where "root_responsible_branch$$"."name" != ?)
					as "root_responsible_branch$$" on "root_responsible"."branch_id" = "root_responsible_branch$$"."id"
					and coalesce(("root_responsible"."branch_id" in (?, ?) or exists (select 1 from "public"."fee" as "root_responsible_fees"
						left join "public"."deal" as "root_responsible_fees_deal" on "root_responsible_fees"."deal_id" = "root_responsible_fees_deal"."id"
						where "root_responsible"."id" = "root_responsible_fees"."person_id" and "root_responsible_fees_deal"."amount" > ?)), false)
				where ("root_responsible_branch$"."id" = ? or "root_responsible_branch$$"."name" = ?)
				order by case when ("root_responsible"."branch_id" in (?, ?) or exists (select 1 from "public"."fee" as "root_responsible_fees"
						left join "public"."deal" as "root_responsible_fees_deal" on "root_responsible_fees"."deal_id" = "root_responsible_fees_deal"."id"
						where "root_responsible"."id" = "root_responsible_fees"."person_id" and "root_responsible_fees_deal"."amount" > ?))
					then "root_responsible_branch$"."name" end asc, "root_"."id" asc
			`,
			parameters: ['secret', 'secret', branch1, branch2, 0, branch1, 'x', branch1, branch2, 0],
			response: { rows: [{ root_id: testUuid(1) }] },
		}],
		return: { data: { listDeal: [{ id: testUuid(1) }] } },
	})
})
