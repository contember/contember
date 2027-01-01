import { beforeAll, describe, expect, test } from 'bun:test'
import { createTester } from '../../src/tester'
import { AclDefinition as acl, createSchema, SchemaDefinition as def } from '@contember/schema-definition'

// `keeper` reads visible folders and their files. `helper` reads every folder, but only over a relation. A user with both
// roles lists visible folders only, so each folder of a query has already met the rule of its files.

namespace FolderModel {
	export const keeper = acl.createRole('keeper')
	export const helper = acl.createRole('helper')

	@acl.allow(keeper, { read: true })
	export class Shelf {
		name = def.stringColumn().notNull()
		folders = def.oneHasMany(Folder, 'shelf')
		tags = def.manyHasMany(Tag, 'shelves')
	}

	@acl.allow(keeper, { when: { state: { eq: 'visible' } }, read: true })
	@acl.allow(helper, { through: true, read: true })
	export class Tag {
		name = def.stringColumn().notNull()
		state = def.stringColumn().notNull()
		shelves = def.manyHasManyInverse(Shelf, 'tags')
		slips = def.oneHasMany(Slip, 'tag')
	}

	@acl.allow(keeper, { when: { tag: { state: { eq: 'visible' } } }, read: true })
	export class Slip {
		text = def.stringColumn()
		tag = def.manyHasOne(Tag, 'slips')
	}

	@acl.allow(keeper, { when: { state: { eq: 'visible' } }, read: true })
	@acl.allow(helper, { through: true, read: true })
	export class Folder {
		name = def.stringColumn().notNull()
		state = def.stringColumn().notNull()
		shelf = def.manyHasOne(Shelf, 'folders')
		cover = def.manyHasOne(Cover, 'folders')
		files = def.oneHasMany(File, 'folder')
		notes = def.oneHasMany(Note, 'folder')
		sheet = def.oneHasOne(Sheet, 'folder')
		letters = def.oneHasMany(Letter, 'folder')
	}

	@acl.allow(keeper, { when: { folders: { state: { eq: 'visible' } } }, read: true })
	export class Cover {
		title = def.stringColumn()
		folders = def.oneHasMany(Folder, 'cover')
	}

	@acl.allow(keeper, { when: { folder: { state: { eq: 'visible' } } }, read: true })
	export class File {
		name = def.stringColumn().notNull()
		label = def.stringColumn()
		folder = def.manyHasOne(Folder, 'files')
	}

	@acl.allow(keeper, { when: { folder: { state: { eq: 'visible' } }, deletedAt: { isNull: true } }, read: true })
	export class Letter {
		text = def.stringColumn()
		deletedAt = def.dateTimeColumn()
		folder = def.manyHasOne(Folder, 'letters')
	}

	@acl.allow(keeper, { read: ['kind'] })
	@acl.allow(keeper, { when: { folder: { state: { eq: 'visible' } } }, read: ['text'] })
	export class Sheet {
		kind = def.stringColumn()
		text = def.stringColumn()
		folder = def.oneHasOneInverse(Folder, 'sheet')
	}

	@acl.allow(keeper, { when: { folder: { state: { eq: 'visible' } }, kind: { eq: 'public' } }, read: true })
	export class Note {
		text = def.stringColumn().notNull()
		kind = def.stringColumn().notNull()
		folder = def.manyHasOne(Folder, 'notes')
	}
}

describe.each([{ useExistsInHasManyFilter: true }, { useExistsInHasManyFilter: false }])(
	'a parent the role also reads over a relation, useExistsInHasManyFilter: $useExistsInHasManyFilter',
	({ useExistsInHasManyFilter }) => {
		let tester: Awaited<ReturnType<typeof createTester>>
		let authorizationToken: string

		beforeAll(async () => {
			const schema = createSchema(FolderModel)
			const both = { variables: {}, stages: '*' as const, entities: {}, inherits: ['keeper', 'helper'] }
			tester = await createTester({
				...schema,
				acl: { roles: { ...schema.acl.roles, both } },
				settings: { content: { useExistsInHasManyFilter } },
			})
			const email = `folder-${useExistsInHasManyFilter}-${Date.now()}@example.com`
			const identityId = await tester.tenant.signUp(email)
			authorizationToken = await tester.tenant.signIn(email)
			await tester.tenant.addProjectMember(identityId, tester.projectSlug, { role: 'both', variables: [] })

			const folder = (name: string, state: string, content: string) =>
				`createShelf(data: { name: "${name}", folders: [{ create: { name: "${name}", state: "${state}" ${content} } }] }) { ok }`
			for (
				const mutation of [
					folder('empty', 'visible', ''),
					folder(
						'labelled',
						'visible',
						', sheet: { create: { text: "x" } }, cover: { create: { title: "t" } }, files: [{ create: { name: "a", label: "x" } }], notes: [{ create: { text: "a", kind: "public" } }]',
					),
					folder(
						'unlabelled',
						'visible',
						', letters: [{ create: { text: "x", deletedAt: "2024-01-01T00:00:00Z" } }], cover: { create: {} }, files: [{ create: { name: "b" } }], notes: [{ create: { text: "a", kind: "private" } }]',
					),
					folder(
						'hidden',
						'hidden',
						', sheet: { create: { text: "x" } }, cover: { create: { title: "t" } }, files: [{ create: { name: "c", label: "x" } }], notes: [{ create: { text: "a", kind: "public" } }]',
					),
					folder('hidden empty', 'hidden', ''),
					`createShelf(data: { name: "tagged", tags: [
						{ create: { name: "seen", state: "visible", slips: [{ create: { text: "x" } }] } },
						{ create: { name: "seen none", state: "visible" } },
						{ create: { name: "hidden x", state: "hidden", slips: [{ create: { text: "x" } }] } },
						{ create: { name: "hidden y", state: "hidden", slips: [{ create: { text: "y" } }] } },
						{ create: { name: "hidden null", state: "hidden", slips: [{ create: {} }] } },
						{ create: { name: "hidden none", state: "hidden" } },
					] }) { ok }`,
				]
			) {
				const response = await tester(`mutation { ${mutation} }`).expect(200)
				expect(response.body.data).toEqual({ createShelf: { ok: true } })
			}
		})

		const ask = async (entity: string, filter: string): Promise<string[]> => {
			const response = await tester(`{ rows: list${entity}(filter: { ${filter} }) { name } }`, { authorizationToken }).expect(200)
			return response.body.data.rows.map((it: { name: string }) => it.name).sort()
		}

		test('a row without the related one is found by isNull', async () => {
			expect(await ask('Folder', 'files: { id: { isNull: true } }')).toEqual(['empty'])
			expect(await ask('Folder', 'files: { id: { isNull: true }, name: { isNull: true } }')).toEqual(['empty'])
			expect(await ask('Folder', 'files: { label: { isNull: true } }')).toEqual(['empty', 'unlabelled'])
			expect(await ask('Folder', 'not: { files: { id: { isNull: true } } }')).toEqual(['labelled', 'unlabelled'])
			expect(await ask('Folder', 'cover: { id: { isNull: true } }')).toEqual(['empty'])
			expect(await ask('Folder', 'cover: { title: { isNull: true } }')).toEqual(['empty', 'unlabelled'])
		})

		test('a row without the related one is found by isNull of a column with a rule of its own', async () => {
			expect(await ask('Folder', 'sheet: { text: { isNull: true } }')).toEqual(['empty', 'unlabelled'])
			expect(await ask('Folder', 'not: { sheet: { text: { isNull: true } } }')).toEqual(['labelled'])
			expect(await ask('Shelf', 'folders: { sheet: { text: { eq: "x" } } }')).toEqual(['labelled'])
		})

		test('a hidden child is not told from none', async () => {
			for (const filter of ['notes: { text: { eq: "a" } }', 'not: { notes: { text: { eq: "a" } } }', 'notes: { id: { isNull: true } }']) {
				const found = await ask('Folder', filter)
				expect([filter, found.includes('unlabelled')]).toEqual([filter, found.includes('empty')])
			}
		})

		test.each([
			'letters: { id: { isNull: true } }',
			'letters: { text: { isNull: true } }',
			'not: { letters: { id: { isNull: true } } }',
			'letters: { text: { eq: "x" } }',
			'not: { letters: { text: { eq: "x" } } }',
		])('a hidden child is not told from none where its rule also asks for more than the parent: %s', async filter => {
			const found = await ask('Folder', filter)
			expect(found.includes('unlabelled')).toBe(found.includes('empty'))
		})

		test('behind a relation, a parent may break the rule of its children and they stay hidden', async () => {
			expect(await ask('Shelf', 'folders: { state: { eq: "hidden" } }')).toEqual(['hidden', 'hidden empty'])
			expect(await ask('Shelf', 'folders: { files: { label: { eq: "x" } } }')).toEqual(['labelled'])
			expect(await ask('Shelf', 'folders: { state: { eq: "hidden" }, files: { id: { isNull: false } } }')).toEqual([])
		})

		const hiddenTags = ['hidden none', 'hidden null', 'hidden x', 'hidden y']

		const askTags = async (filter: string): Promise<string[]> => {
			const query = `{ listShelf(filter: { name: { eq: "tagged" } }) { tags(filter: { ${filter} }) { name } } }`
			const response = await tester(query, { authorizationToken }).expect(200)
			return response.body.data.listShelf[0].tags.map((it: { name: string }) => it.name).sort()
		}

		test('a filter of a nested many-to-many list finds no hidden child', async () => {
			expect(await askTags('')).toEqual([...hiddenTags, 'seen', 'seen none'])
			expect(await askTags('slips: { text: { eq: "x" } }')).toEqual(['seen'])
		})

		test('a filter of a nested many-to-many list finds a visible row without a child', async () => {
			expect(await askTags('slips: { text: { isNull: true } }')).toEqual(['seen none'])
			expect(await askTags('not: { slips: { text: { isNull: true } } }')).toEqual([...hiddenTags, 'seen'])
		})

		test.each(['slips: { text: { isNull: true } }', 'slips: { id: { isNull: true } }', 'not: { slips: { text: { eq: "x" } } }'])(
			'a filter of a nested many-to-many list does not tell a hidden child from none: %s',
			async filter => {
				const found = await askTags(filter)
				expect(found.filter(it => hiddenTags.includes(it))).toEqual(found.includes('hidden none') ? hiddenTags : [])
			},
		)
	},
)
