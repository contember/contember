import { beforeAll, describe, expect, test } from 'bun:test'
import { Schema } from '@contember/schema'
import { AclDefinition as acl, createSchema, SchemaDefinition as def } from '@contember/schema-definition'
import { ModificationHandlerFactory, SchemaDiffer, SchemaMigrator, VERSION_LATEST } from '@contember/schema-migrations'
import { createTester } from '../../src/tester.js'

// A variable nobody gave a value admits nothing on either side of a `not`. An empty list, a fallback and the person of an
// identity without a person are values: "not on an empty list" holds for every row.

const createTaskSchema = (hasUnsetVariables: boolean): Schema => {
	const list = acl.createRole('list')
	const person = acl.createRole('person')
	const fallback = acl.createRole('fallback')
	const unset = acl.createRole('unset')
	const unsetTwice = acl.createRole('unsetTwice')

	const assumer = acl.createRole('assumer', { content: { assumeMembership: { list: true } } })

	const listVariable = acl.createEntityVariable('category', 'Category', list)
	const personVariable = acl.createPredefinedVariable('personID', 'personID', person)
	const fallbackVariable = acl.createConditionVariable('status', fallback, { never: true })
	const unsetVariable = acl.createEntityVariable('category', 'Category', [unset, unsetTwice])

	class Category {
		name = def.stringColumn().notNull().unique()
	}

	class Owner {
		personId = def.uuidColumn()
	}

	@acl.allow(list, { when: { not: { category: listVariable } }, read: true, update: true })
	@acl.allow(person, { when: { not: { owner: { personId: personVariable } } }, read: true, update: true })
	@acl.allow(fallback, { when: { not: { status: fallbackVariable } }, read: true, update: true })
	@acl.allow(unset, { ...(hasUnsetVariables ? { when: { not: { category: unsetVariable } } } : {}), read: true, update: true })
	@acl.allow(unsetTwice, { ...(hasUnsetVariables ? { when: { not: { not: { category: unsetVariable } } } } : {}), read: true, update: true })
	class Task {
		title = def.stringColumn().notNull().unique()
		status = def.stringColumn()
		category = def.manyHasOne(Category)
		owner = def.manyHasOne(Owner)
	}

	return createSchema({
		...{ list, person, fallback, unset, unsetTwice, assumer, listVariable, personVariable, fallbackVariable, Category, Owner, Task },
		...(hasUnsetVariables ? { unsetVariable } : {}),
	})
}

describe('a variable without a value under not', () => {
	let tester: Awaited<ReturnType<typeof createTester>>
	const categoryId = '7d3f1a52-6a35-4d0c-9f5e-0c6f2f1b8a01'

	const createKey = async (role: string, variables: { name: string; values: string[] }[] = []): Promise<string> => {
		const response = await tester(
			`mutation($project: String!, $memberships: [MembershipInput!]!) {
				createApiKey(projectSlug: $project, memberships: $memberships, description: "test") { ok error { code developerMessage } result { apiKey { token } } }
			}`,
			{ path: '/tenant', variables: { project: tester.projectSlug, memberships: [{ role, variables }] } },
		)
		expect(response.body.data.createApiKey).toMatchObject({ ok: true })
		return response.body.data.createApiKey.result.apiKey.token
	}

	const listAndUpdate = async (authorizationToken: string, assumedMemberships = '') => {
		const send = (query: string) => tester(query, { authorizationToken }).set('X-Contember-assume-membership', assumedMemberships)
		const list = await send('{ listTask(orderBy: [{ title: asc }]) { title } }')
		const update = await send('mutation { updateTask(by: { title: "in" }, data: { status: "changed" }) { ok } }')
		// a role that may read nothing has no `listTask` in its API at all
		const tasks: { title: string }[] = list.body.data?.listTask ?? []
		return { titles: tasks.map(it => it.title), updated: update.body.data?.updateTask.ok ?? false }
	}
	const everything = { titles: ['in', 'none', 'other'], updated: true }

	beforeAll(async () => {
		const before = createTaskSchema(false)
		tester = await createTester(before)
		const response = await tester(`mutation {
			a: createTask(data: { title: "in", status: "a", category: { create: { name: "a" } }, owner: { create: { personId: "${categoryId}" } } }) { ok errorMessage }
			b: createTask(data: { title: "other", status: "b", category: { create: { name: "b" } }, owner: { create: {} } }) { ok errorMessage }
			c: createTask(data: { title: "none" }) { ok errorMessage }
		}`)
		expect(Object.values(response.body.data)).toEqual(Array(3).fill({ ok: true, errorMessage: null }))
	})

	test('a list with a value leaves out its rows, and rows without the relation', async () => {
		const { body } = await tester('{ getCategory(by: { name: "a" }) { id } }')
		const key = await createKey('list', [{ name: 'category', values: [body.data.getCategory.id] }])
		expect(await listAndUpdate(key)).toEqual({ titles: ['other'], updated: false })
	})

	test('an empty list leaves out nothing', async () => {
		const memberships = JSON.stringify({ memberships: [{ role: 'list', variables: [{ name: 'category', values: [] }] }] })
		expect(await listAndUpdate(await createKey('assumer'), memberships)).toEqual(everything)
	})

	test('the person of an API key, which has none, leaves out nothing', async () => {
		expect(await listAndUpdate(await createKey('person'))).toEqual(everything)
	})

	test('a fallback is used as it is', async () => {
		expect(await listAndUpdate(await createKey('fallback'))).toEqual(everything)
	})

	test('a variable added to the role later admits nothing until it has a value', async () => {
		const keys = [await createKey('unset'), await createKey('unsetTwice')]
		expect(await Promise.all(keys.map(it => listAndUpdate(it)))).toEqual([everything, everything])

		const differ = new SchemaDiffer(new SchemaMigrator(new ModificationHandlerFactory(ModificationHandlerFactory.defaultFactoryMap)))
		const migration = await tester('mutation($migrations: [Migration!]!) { migrate(migrations: $migrations) { ok error { developerMessage } } }', {
			path: '/system/' + tester.projectSlug,
			variables: {
				migrations: [{
					formatVersion: VERSION_LATEST,
					version: '2024-08-01-120000',
					name: '2024-08-01-120000-variables',
					modifications: differ.diffSchemas(createTaskSchema(false), createTaskSchema(true)),
				}],
			},
		})
		expect(migration.body.data.migrate).toEqual({ ok: true, error: null })

		const nothing = { titles: [], updated: false }
		expect(await Promise.all(keys.map(it => listAndUpdate(it)))).toEqual([nothing, nothing])
	})
})
