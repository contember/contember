import { beforeAll, describe, expect, test } from 'bun:test'
import { AclDefinition as acl, createSchema, SchemaDefinition as def } from '@contember/schema-definition'
import { createTester } from '../../src/tester.js'

// A refused mutation says why without naming an id, a number of rows or a value the role may not read.

namespace ErrorMessageModel {
	export const editor = acl.createRole('editor')

	@acl.allow(editor, { read: ['name'], delete: true })
	export class Category {
		name = def.stringColumn().notNull().unique()
		sections = def.oneHasMany(Section, 'category')
	}

	@acl.allow(editor, { when: { isPublic: { eq: true } }, read: ['name', 'isPublic', 'category'] })
	@acl.allow(editor, { delete: true })
	export class Section {
		name = def.stringColumn().notNull().unique()
		isPublic = def.boolColumn().notNull()
		category = def.manyHasOne(Category, 'sections').cascadeOnDelete().notNull()
	}

	@acl.allow(editor, { when: { isPublic: { eq: true } }, read: true })
	export class RestrictItem {
		name = def.stringColumn().notNull().unique()
		isPublic = def.boolColumn().notNull()
		category = def.manyHasOne(Category).restrictOnDelete()
		section = def.manyHasOne(Section).restrictOnDelete()
	}

	@acl.allow(editor, { when: { isPublic: { eq: true } }, read: true })
	export class CascadeItem {
		name = def.stringColumn().notNull().unique()
		isPublic = def.boolColumn().notNull()
		category = def.manyHasOne(Category).cascadeOnDelete()
	}

	@acl.allow(editor, { when: { isPublic: { eq: true } }, read: true })
	export class SetNullItem {
		name = def.stringColumn().notNull().unique()
		isPublic = def.boolColumn().notNull()
		category = def.manyHasOne(Category).setNullOnDelete()
	}

	@acl.allow(editor, { when: { isPublic: { eq: true } }, read: true })
	@acl.allow(editor, { create: true, update: true })
	export class Attachment {
		name = def.stringColumn().notNull().unique()
		isPublic = def.boolColumn().notNull()
		document = def.oneHasOneInverse(Document, 'attachment')
	}

	@acl.allow(editor, { read: ['name'], create: true, update: ['attachment'], delete: true })
	export class Document {
		name = def.stringColumn().notNull().unique()
		attachment = def.oneHasOne(Attachment, 'document').removeOrphan()
	}

	@acl.allow(editor, { when: { isPublic: { eq: true } }, read: true })
	@acl.allow(editor, { delete: true })
	export class Folder {
		name = def.stringColumn().notNull().unique()
		isPublic = def.boolColumn().notNull()
	}

	@acl.allow(editor, { when: { name: { notEq: 'closed shelf' } }, update: true })
	export class Shelf {
		name = def.stringColumn().notNull().unique()
		boxes = def.manyHasMany(Box, 'shelves')
		labels = def.oneHasMany(Label, 'shelf')
	}

	@acl.allow(editor, { read: true, update: true })
	export class Box {
		name = def.stringColumn().notNull().unique()
		shelves = def.manyHasManyInverse(Shelf, 'boxes')
	}

	@acl.allow(editor, { read: true, update: true })
	export class Label {
		name = def.stringColumn().notNull().unique()
		shelf = def.manyHasOne(Shelf, 'labels').setNullOnDelete()
	}

	@acl.allow(editor, { read: true, update: true })
	export class File {
		name = def.stringColumn().notNull().unique()
		folder = def.manyHasOne(Folder).setNullOnDelete()
		shelf = def.manyHasOne(Shelf).setNullOnDelete()
	}

	@acl.allow(editor, { read: ['code', 'label', 'place'], update: true })
	@acl.allow(editor, { when: { label: { eq: 'own' } }, read: ['owner'] })
	@def.Unique('supplier', 'code')
	@def.Unique('owner', 'code')
	@def.Unique('place', 'code')
	@def.Unique('label', 'code')
	export class Price {
		code = def.stringColumn().notNull()
		label = def.stringColumn()
		owner = def.stringColumn()
		supplier = def.stringColumn()
		reference = def.stringColumn().unique()
		place = def.manyHasOne(RestrictItem)
	}
}

describe('error messages of a role that may not read every row', () => {
	let tester: Awaited<ReturnType<typeof createTester>>
	let authorizationToken: string

	beforeAll(async () => {
		tester = await createTester(createSchema(ErrorMessageModel))
		const response = await tester(
			`mutation($project: String!) {
				createApiKey(projectSlug: $project, memberships: [{ role: "editor", variables: [] }], description: "test") { ok result { apiKey { token } } }
			}`,
			{ path: '/tenant', variables: { project: tester.projectSlug } },
		)
		authorizationToken = response.body.data.createApiKey.result.apiKey.token
	})

	const create = async (entity: string, data: string): Promise<string> => {
		const response = await tester(`mutation { create: create${entity}(data: { ${data} }) { ok errorMessage node { id } } }`)
		expect(response.body.data.create).toMatchObject({ ok: true })
		return response.body.data.create.node.id
	}
	const createMany = (entity: string, names: string[], data: string) => Promise.all(names.map(name => create(entity, `name: "${name}", ${data}`)))

	const getErrorMessage = async (mutation: string, options: { authorizationToken?: string } = { authorizationToken }): Promise<string> => {
		const response = await tester(`mutation { result: ${mutation} { ok errorMessage } }`, options)
		expect(response.body.data.result).toMatchObject({ ok: false })
		return response.body.data.result.errorMessage
	}
	const deleteError = (entity: string, name: string, options?: { authorizationToken?: string }) =>
		getErrorMessage(`delete${entity}(by: { name: "${name}" })`, options)

	describe.each([
		{ entity: 'RestrictItem', name: 'restrict' },
		{ entity: 'CascadeItem', name: 'cascade' },
		{ entity: 'SetNullItem', name: 'set null' },
	])('delete stopped by a relation with "$name"', ({ entity, name }) => {
		test('does not tell the id or the number of unreadable rows', async () => {
			const category = await create('Category', `name: "${name} hidden"`)
			const ids = await createMany(entity, [`${name} h1`, `${name} h2`], `isPublic: false, category: { connect: { id: "${category}" } }`)

			const message = await deleteError('Category', `${name} hidden`)

			expect(message).toContain(
				`Cannot delete ${category} row(s) of entity Category, because it is still referenced from other row(s) of entity ${entity} in relation category.`,
			)
			expect(ids.filter(id => message.includes(id))).toEqual([])
		})

		test('names and counts only the readable rows', async () => {
			const category = await create('Category', `name: "${name} mixed"`)
			const connect = `category: { connect: { id: "${category}" } }`
			const hidden = await createMany(entity, [`${name} m1`, `${name} m2`, `${name} m3`], `isPublic: false, ${connect}`)
			const readable = await createMany(entity, [...Array(12).keys()].map(it => `${name} p${it}`), `isPublic: true, ${connect}`)

			const message = await deleteError('Category', `${name} mixed`)

			expect(readable.filter(id => message.includes(id))).toHaveLength(10)
			expect(hidden.filter(id => message.includes(id))).toEqual([])
			expect(message).toContain(` and 2 more row(s) of entity ${entity} in relation category.`)
		})
	})

	test('delete stopped by a row that references an unreadable cascaded row does not tell its id', async () => {
		const category = await create('Category', 'name: "sections"')
		const section = await create('Section', `name: "hidden section", isPublic: false, category: { connect: { id: "${category}" } }`)
		const item = await create('RestrictItem', `name: "in section", isPublic: true, section: { connect: { id: "${section}" } }`)

		const message = await deleteError('Category', 'sections')

		expect(message).toContain(
			`Cannot delete other row(s) of entity Section, because it is still referenced from ${item} row(s) of entity RestrictItem in relation section.`,
		)
		expect(message).not.toContain(section)
	})

	test('a deferred check of the reference does not tell the id of an unreadable cascaded row', async () => {
		const category = await create('Category', 'name: "deferred sections"')
		const section = await create('Section', `name: "deferred section", isPublic: false, category: { connect: { id: "${category}" } }`)
		await create('RestrictItem', `name: "in deferred section", isPublic: true, section: { connect: { id: "${section}" } }`)

		const response = await tester(
			`mutation { transaction(options: { deferForeignKeyConstraints: true }) {
				ok errorMessage deleteCategory(by: { name: "deferred sections" }) { ok }
			} }`,
			{ authorizationToken },
		)

		const message = response.body.data.transaction.errorMessage
		expect(message).toContain('Cannot delete unknown row of entity Section, because it is still referenced from RestrictItem::section.')
		expect(message).not.toContain(section)
	})

	test('a refused removal of an orphan tells its id only when it is readable', async () => {
		const [hidden] = await createMany('Attachment', ['hidden attachment'], 'isPublic: false')
		const [readable] = await createMany('Attachment', ['public attachment'], 'isPublic: true')
		await create('Document', `name: "hidden", attachment: { connect: { id: "${hidden}" } }`)
		await create('Document', `name: "public", attachment: { connect: { id: "${readable}" } }`)

		const message = await deleteError('Document', 'hidden')
		expect(message).toContain('NotFoundOrDenied')
		expect(message).not.toContain(hidden)
		expect(await deleteError('Document', 'public')).toContain(readable)
	})

	test('a refused removal of an orphan by the row that takes its place does not tell its id', async () => {
		const [hidden] = await createMany('Attachment', ['replaced attachment'], 'isPublic: false')
		await createMany('Attachment', ['next attachment'], 'isPublic: true')
		await create('Document', `name: "replacing", attachment: { connect: { id: "${hidden}" } }`)

		const document = 'document: { connect: { name: "replacing" } }'
		for (
			const mutation of [
				`updateAttachment(by: { name: "next attachment" }, data: { ${document} })`,
				`createAttachment(data: { name: "new attachment", isPublic: true, ${document} })`,
			]
		) {
			const message = await getErrorMessage(mutation)
			expect(message).toContain('NotFoundOrDenied')
			expect(message).not.toContain(hidden)
		}
	})

	test('a refused delete of an unreadable related row does not tell its id', async () => {
		const folder = await create('Folder', 'name: "hidden folder", isPublic: false')
		await create('File', `name: "in folder", folder: { connect: { id: "${folder}" } }`)

		const message = await getErrorMessage('updateFile(by: { name: "in folder" }, data: { folder: { delete: true } })')
		expect(message).toContain('NotFoundOrDenied')
		expect(message).not.toContain(folder)
	})

	test('a row not found below an unreadable related row does not tell the id of that row', async () => {
		const shelf = await create('Shelf', 'name: "shelf"')
		await create('File', `name: "on shelf", shelf: { connect: { id: "${shelf}" } }`)

		const message = await getErrorMessage(
			'updateFile(by: { name: "on shelf" }, data: { shelf: { update: { labels: [{ update: { by: { name: "missing" }, data: { name: "x" } } }] } } })',
		)
		expect(message).toContain('for input {"name":"missing"}')
		expect(message).not.toContain(shelf)
	})

	test.each(['labels: [{ connect: { name: "free" } }]', 'boxes: [{ connect: { name: "free" } }]', 'name: "renamed"'])(
		'a refused update of an unreadable related row does not tell its id, %s',
		async data => {
			await tester(`mutation { createLabel(data: { name: "free" }) { ok } createBox(data: { name: "free" }) { ok } }`).expect(200)
			await tester('mutation { createShelf(data: { name: "closed shelf" }) { ok } }').expect(200)
			const shelf = (await tester('{ getShelf(by: { name: "closed shelf" }) { id } }')).body.data.getShelf.id
			const file = `on closed shelf ${data.slice(0, 5)}`
			await create('File', `name: "${file}", shelf: { connect: { id: "${shelf}" } }`)

			const message = await getErrorMessage(`updateFile(by: { name: "${file}" }, data: { shelf: { update: { ${data} } } })`)
			expect(message).toContain('NotFoundOrDenied')
			expect(message).not.toContain(shelf)
		},
	)

	test('a role that reads everything still gets every id', async () => {
		const category = await create('Category', 'name: "all"')
		const items = await createMany('RestrictItem', ['all h', 'all p'], `isPublic: false, category: { connect: { id: "${category}" } }`)

		const message = await deleteError('Category', 'all', {})

		expect([category, ...items].filter(id => !message.includes(id))).toEqual([])
	})

	describe('violated unique key', () => {
		const createTwo = async (code: string, fields: string) => {
			await create('Price', `code: "${code}", ${fields}`)
			return await create('Price', `code: "${code} 2", ${fields}`)
		}
		const violate = async (code: string, fields: string, options?: { authorizationToken?: string }) => {
			const id = await createTwo(code, fields)
			return await getErrorMessage(`updatePrice(by: { id: "${id}" }, data: { code: "${code}" })`, options)
		}

		test('leaves out the value of a field the role may never read', async () => {
			const message = await violate('c1', 'supplier: "secret supplier"')
			expect(message).toContain('already exists in unique columns (code, supplier) on entity Price')
			expect(message).toContain('c1')
			expect(message).toContain('<hidden>')
			expect(message).not.toContain('secret supplier')
		})

		test('leaves out the value of a field the role reads only on some rows', async () => {
			const message = await violate('c2', 'owner: "secret owner"')
			expect(message).toContain('already exists in unique columns (code, owner) on entity Price')
			expect(message).not.toContain('secret owner')
		})

		test('leaves out the id of a related row the role may not read', async () => {
			const item = await create('RestrictItem', 'name: "place", isPublic: false')
			const message = await violate('c3', `place: { connect: { id: "${item}" } }`)
			expect(message).toContain('already exists in unique columns (code, place) on entity Price')
			expect(message).not.toContain(item)
		})

		test('does not guess which value is which when a value contains the separator', async () => {
			const message = await violate('c4', 'supplier: "secret, supplier"')
			expect(message).toContain('Unknown value already exists in unique columns (code, supplier) on entity Price')
		})

		test('keeps every value the role may read', async () => {
			const message = await violate('c5', 'label: "own"')
			expect(message).toContain('c5')
			expect(message).toContain('own')
			expect(message).not.toContain('<hidden>')
		})

		test('keeps the value of a key with one column, the role has sent it', async () => {
			await create('Price', 'code: "c6", reference: "r1"')
			const id = await create('Price', 'code: "c6 2"')
			const message = await getErrorMessage(`updatePrice(by: { id: "${id}" }, data: { reference: "r1" })`)
			expect(message).toContain('Value (r1) already exists in unique columns (reference) on entity Price')
		})

		test('keeps every value for a role that reads everything', async () => {
			expect(await violate('c7', 'supplier: "supplier"', {})).toContain('supplier')
		})
	})
})
