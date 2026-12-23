import { expect, test } from 'bun:test'
import { createTester, gql } from '../../src/tester'
import { AclDefinition as acl, createSchema, SchemaDefinition as def } from '@contember/schema-definition'

// `{ children: { <col>: { isNull: true } } }` matches a childless parent (the null-extended row of the
// has-many join has every column NULL) only where the child's read predicate holds without a child. An ordinary
// predicate does not, so a childless parent and one whose only children are unreadable are not told apart: neither matches.
namespace M {
	export const reader = acl.createRole('reader')
	export const v = acl.createEntityVariable('company', 'Company', reader)

	@acl.allow(reader, { read: true, when: { id: v } })
	export class Company {
		name = def.stringColumn()
		parents = def.oneHasMany(Parent, 'company')
	}

	@acl.allow(reader, { read: true, when: { company: { id: v } } })
	export class Parent {
		name = def.stringColumn()
		company = def.manyHasOne(Company, 'parents').notNull()
		children = def.oneHasMany(Child, 'parent')
	}

	@acl.allow(reader, { read: true, when: { visibility: { eq: 'public' } } })
	export class Child {
		note = def.stringColumn()
		visibility = def.stringColumn()
		parent = def.manyHasOne(Parent, 'children').notNull()
	}
}

test('col isNull on a has-many relation matches readable children only', async () => {
	const tester = await createTester(createSchema(M))
	const c = (await tester(gql`mutation { createCompany(data: { name: "Co" }) { node { id } } }`).expect(200)).body.data.createCompany.node.id
	await tester(gql`mutation ($c: UUID!) { createParent(data: { name: "childless", company: { connect: { id: $c } } }) { ok } }`, { variables: { c } })
		.expect(200)
	await tester(
		gql`mutation ($c: UUID!) { createParent(data: { name: "readableNullNote", company: { connect: { id: $c } }, children: { create: { visibility: "public" } } }) { ok } }`,
		{ variables: { c } },
	).expect(200)
	await tester(
		gql`mutation ($c: UUID!) { createParent(data: { name: "readableSetNote", company: { connect: { id: $c } }, children: { create: { note: "x", visibility: "public" } } }) { ok } }`,
		{ variables: { c } },
	).expect(200)
	await tester(
		gql`mutation ($c: UUID!) { createParent(data: { name: "unreadableNullNote", company: { connect: { id: $c } }, children: { create: { visibility: "private" } } }) { ok } }`,
		{ variables: { c } },
	).expect(200)

	const email = `reader${Date.now()}@doe.com`
	const id = await tester.tenant.signUp(email)
	const key = await tester.tenant.signIn(email)
	await tester.tenant.addProjectMember(id, tester.projectSlug, { role: 'reader', variables: [{ name: 'company', values: [c] }] })

	const q = gql`query ($f: ParentWhere) { listParent(filter: $f, orderBy: [{ name: asc }]) { name } }`
	const filter = { children: { note: { isNull: true } } }
	const asReader = (await tester(q, { variables: { f: filter }, authorizationToken: key }).expect(200)).body.data.listParent
	const asRoot = (await tester(q, { variables: { f: filter } }).expect(200)).body.data.listParent
	const names = (rows: any[]) => rows.map(p => p.name).sort()
	expect(names(asReader)).toEqual(['readableNullNote'])
	// root has no read predicate: childless is a null-extended row and the private child has a null note
	expect(names(asRoot)).toEqual(['childless', 'readableNullNote', 'unreadableNullNote'])
})
