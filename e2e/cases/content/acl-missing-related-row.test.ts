import { beforeAll, describe, expect, test } from 'bun:test'
import { createTester } from '../../src/tester'
import { AclDefinition as acl, createSchema, SchemaDefinition as def } from '@contember/schema-definition'

// `keeper` reads visible folders and what is in them, `helper` reads every folder, but only over a relation. So behind a
// relation a folder may be hidden from a list of folders, and so is what is in it. A visible one hides nothing.

namespace MissingRowModel {
	export const keeper = acl.createRole('keeper')
	export const helper = acl.createRole('helper')

	const visible = { state: { eq: 'visible' } }
	const inVisible = { folder: visible }

	@acl.allow(keeper, { read: true })
	export class Room {
		name = def.stringColumn().notNull()
		shelves = def.oneHasMany(Shelf, 'room')
	}

	@acl.allow(keeper, { read: true })
	export class Shelf {
		name = def.stringColumn().notNull()
		room = def.manyHasOne(Room, 'shelves')
		folders = def.oneHasMany(Folder, 'shelf')
	}

	@acl.allow(keeper, { read: true })
	export class Memo {
		name = def.stringColumn().notNull()
		note = def.manyHasOne(Note)
	}

	@acl.allow(keeper, { read: true })
	export class Note {
		name = def.stringColumn().notNull()
		folder = def.manyHasOne(Folder)
	}

	@acl.allow(keeper, { when: visible, read: true })
	@acl.allow(helper, { through: true, read: ['name', 'state', 'archived', 'shelf', 'files', 'cover', 'seal', 'cards'] })
	@acl.allow(helper, { through: true, when: { archived: { eq: 'yes' } }, read: ['drafts', 'papers'] })
	export class Folder {
		name = def.stringColumn().notNull()
		state = def.stringColumn().notNull()
		archived = def.stringColumn()
		shelf = def.manyHasOne(Shelf, 'folders')
		files = def.oneHasMany(File, 'folder')
		cover = def.manyHasOne(Cover, 'folders')
		seal = def.oneHasOne(Seal, 'folder')
		drafts = def.oneHasMany(Draft, 'folder')
		papers = def.oneHasMany(Paper, 'folder')
		cards = def.oneHasMany(Card, 'folder')
	}

	@acl.allow(keeper, { when: inVisible, read: true })
	export class File {
		text = def.stringColumn()
		kind = def.stringColumn()
		folder = def.manyHasOne(Folder, 'files')
	}

	@acl.allow(keeper, { when: { folders: visible }, read: true })
	export class Cover {
		text = def.stringColumn()
		folders = def.oneHasMany(Folder, 'cover')
	}

	@acl.allow(keeper, { when: inVisible, read: true })
	export class Seal {
		text = def.stringColumn()
		folder = def.oneHasOneInverse(Folder, 'seal')
	}

	/** Behind a relation, `Folder.drafts` has a rule of its own. */
	@acl.allow(keeper, { when: inVisible, read: true })
	export class Draft {
		text = def.stringColumn()
		folder = def.manyHasOne(Folder, 'drafts')
	}

	/** Not only the folder decides, so a visible folder is not asked. */
	@acl.allow(keeper, { when: { or: [inVisible, { kind: { eq: 'public' } }] }, read: true })
	export class Paper {
		text = def.stringColumn()
		kind = def.stringColumn()
		folder = def.manyHasOne(Folder, 'papers')
	}

	/** `text` has a stricter rule than the row. */
	@acl.allow(keeper, { when: inVisible, read: ['id', 'kind', 'folder'] })
	@acl.allow(keeper, { when: { and: [inVisible, { kind: { eq: 'public' } }] }, read: ['text'] })
	export class Card {
		text = def.stringColumn()
		kind = def.stringColumn()
		folder = def.manyHasOne(Folder, 'cards')
	}
}

const relations = ['files', 'cover', 'seal', 'drafts']
const toOne = ['cover', 'seal']
const states = ['visible', 'hidden']
const contents = ['none', 'null', 'x']

/** Leads from the listed entity to a folder. `Folder` itself lists the visible ones only. */
const paths: { entity: string; wrap: (folder: string) => string; lone: string[] }[] = [
	{ entity: 'Folder', wrap: it => it, lone: [] },
	{ entity: 'Shelf', wrap: it => `folders: { ${it} }`, lone: ['no folder'] },
	{ entity: 'Note', wrap: it => `folder: { ${it} }`, lone: ['no folder'] },
	{ entity: 'Room', wrap: it => `shelves: { folders: { ${it} } }`, lone: ['no folder', 'no parent'] },
	{ entity: 'Memo', wrap: it => `note: { folder: { ${it} } }`, lone: ['no folder', 'no parent'] },
]

describe.each([{ useExistsInHasManyFilter: true }, { useExistsInHasManyFilter: false }])(
	'a filter over a missing related row, useExistsInHasManyFilter: $useExistsInHasManyFilter',
	({ useExistsInHasManyFilter }) => {
		let tester: Awaited<ReturnType<typeof createTester>>
		let authorizationToken: string

		beforeAll(async () => {
			const schema = createSchema(MissingRowModel)
			const both = { variables: {}, stages: '*' as const, entities: {}, inherits: ['keeper', 'helper'] }
			tester = await createTester({
				...schema,
				acl: { roles: { ...schema.acl.roles, both } },
				settings: { content: { useExistsInHasManyFilter } },
			})
			const email = `missing-${useExistsInHasManyFilter}-${Date.now()}@example.com`
			const identityId = await tester.tenant.signUp(email)
			authorizationToken = await tester.tenant.signIn(email)
			await tester.tenant.addProjectMember(identityId, tester.projectSlug, { role: 'both', variables: [] })

			const create = async (entity: string, name: string, content: string) => {
				const response = await tester(`mutation { create${entity}(data: { name: "${name}" ${content} }) { ok errorMessage } }`).expect(200)
				expect(response.body.data[`create${entity}`]).toEqual({ ok: true, errorMessage: null })
			}
			const createAll = async (name: string, folder: string) => {
				const nested = `create: { name: "${name}" ${folder} }`
				await create('Room', name, `, shelves: [{ create: { name: "${name}", folders: [{ ${nested} }] } }]`)
				await create('Memo', name, `, note: { create: { name: "${name}", folder: { ${nested} } } }`)
			}
			await create('Room', 'no parent', '')
			await create('Memo', 'no parent', '')
			await create('Room', 'no folder', ', shelves: [{ create: { name: "no folder" } }]')
			await create('Memo', 'no folder', ', note: { create: { name: "no folder" } }')

			for (const state of states) {
				for (const content of contents) {
					const row = content === 'null' ? '{}' : '{ text: "x" }'
					const filled = relations.map(it => toOne.includes(it) ? `, ${it}: { create: ${row} }` : `, ${it}: [{ create: ${row} }]`).join('')
					await createAll(`${state} ${content}`, `, state: "${state}" ${content === 'none' ? '' : filled}`)
				}
				for (const kind of ['public', 'private']) {
					await createAll(`${state} ${kind} null`, `, state: "${state}", cover: { create: { text: "c" } }, cards: [{ create: { kind: "${kind}" } }]`)
					await createAll(
						`${state} ${kind} x`,
						`, state: "${state}", cover: { create: { text: "c" } }, cards: [{ create: { kind: "${kind}", text: "x" } }]`,
					)
				}
			}
			const paper = (name: string, rows: string) => create('Shelf', name, `, folders: [{ create: { name: "${name}" ${rows} } }]`)
			await paper('archived public paper', ', state: "hidden", archived: "yes", papers: [{ create: { kind: "public" } }]')
			await paper('archived hidden paper', ', state: "hidden", archived: "yes", papers: [{ create: { kind: "secret", text: "x" } }]')
			await paper('archived no paper', ', state: "hidden", archived: "yes"')
			await paper('two files', ', state: "visible", files: [{ create: { kind: "a" } }, { create: { kind: "b", text: "x" } }]')
			await paper('one file', ', state: "visible", files: [{ create: { kind: "b" } }]')
		}, 60_000)

		const ask = async (entity: string, filter: string, names: string[]): Promise<string[]> => {
			const query = `query($names: [String!]) { rows: list${entity}(filter: { and: [{ name: { in: $names } }, { ${filter} }] }) { name } }`
			const response = await tester(query, { authorizationToken, variables: { names } }).expect(200)
			return [...new Set<string>(response.body.data.rows.map((it: { name: string }) => it.name))].sort()
		}

		const all = states.flatMap(state => contents.map(it => `${state} ${it}`))
		const without = (names: string[], found: string[]) => names.filter(it => !found.includes(it)).sort()

		describe.each(paths)('from $entity', ({ entity, wrap, lone }) => {
			const listed = (names: string[]) => entity === 'Folder' ? names.filter(it => it.startsWith('visible')) : names

			describe.each(relations)('over %s', relation => {
				test.each([
					['{ text: { isNull: true } }', ['visible none', 'visible null']],
					['{ id: { isNull: true } }', ['visible none']],
					['{ id: { isNull: true }, text: { isNull: true } }', ['visible none']],
					['{ or: [{ text: { isNull: true } }, { text: { eq: "x" } }] }', ['visible none', 'visible null', 'visible x']],
				])('%s and its negation', async (condition, found) => {
					const filter = wrap(`${relation}: ${condition}`)
					const names = listed([...all, ...lone])
					expect(await ask(entity, filter, names)).toEqual(found)
					expect(await ask(entity, `not: { ${filter} }`, names)).toEqual(without(names, found))
				})

				// A `not` below the relation may also hold on a hidden row, but then on each of them and on no row alike.
				test.each([
					[`${relation}: { not: { text: { isNull: false } } }`, ['visible none', 'visible null']],
					[`not: { ${relation}: { text: { isNull: true } } }`, ['visible x']],
					[`not: { not: { ${relation}: { text: { isNull: true } } } }`, ['visible none', 'visible null']],
				])('%s and its negation', async (condition, found) => {
					const names = listed(all)
					const answer = await ask(entity, wrap(condition), names)
					expect(answer.filter(it => it.startsWith('visible'))).toEqual(found)
					expect([0, names.length - 3]).toContain(answer.length - found.length)
					expect(await ask(entity, `not: { ${wrap(condition)} }`, names)).toEqual(without(names, answer))
				})
			})

			test('a hidden column of a readable row is not told from no row', async () => {
				const names = listed([
					...states.flatMap(state => [`${state} public null`, `${state} public x`, `${state} private null`, `${state} private x`]),
					'visible none',
				])
				const filter = wrap('cards: { text: { isNull: true } }')
				expect(await ask(entity, filter, names)).toEqual(['visible public null'])
				expect(await ask(entity, `not: { ${filter} }`, names)).toEqual(without(names, ['visible public null']))
			})
		})

		test('a related row with an own reason to be readable is found, and hides no other', async () => {
			const names = ['archived public paper', 'archived hidden paper', 'archived no paper']
			const filter = 'folders: { papers: { text: { isNull: true } } }'
			expect(await ask('Shelf', filter, names)).toEqual(['archived public paper'])
			expect(await ask('Shelf', `not: { ${filter} }`, names)).toEqual(without(names, ['archived public paper']))
		})

		test('two conditions on a list', async () => {
			const names = ['one file', 'two files', 'visible none']
			const filter = 'folders: { and: [{ files: { text: { isNull: true } } }, { files: { kind: { eq: "b" } } }] }'
			const found = useExistsInHasManyFilter ? ['one file', 'two files'] : ['one file']
			expect(await ask('Shelf', filter, names)).toEqual(found)
			expect(await ask('Shelf', `not: { ${filter} }`, names)).toEqual(without(names, found))
		})
	},
)
