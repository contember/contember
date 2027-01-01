import { beforeAll, describe, expect, test } from 'bun:test'
import { createTester } from '../../src/tester'
import { AclDefinition as acl, createSchema, SchemaDefinition as def } from '@contember/schema-definition'

// A filter over a list inside a list answers as if the rows the role may not read did not exist, whatever the rule and wherever a `not` stands.

namespace NestedModel {
	export const okReader = acl.createRole('okReader')
	export const liveReader = acl.createRole('liveReader')
	export const filledReader = acl.createRole('filledReader')
	export const markReader = acl.createRole('markReader')
	export const unmarkedReader = acl.createRole('unmarkedReader')
	export const noneReader = acl.createRole('noneReader')
	const all = [okReader, liveReader, filledReader, markReader, unmarkedReader, noneReader]

	@acl.allow(all, { read: true })
	export class Tag {
		label = def.stringColumn().notNull().unique()
		// The order of the lists: the order of the labels depends on the collation of the database.
		position = def.intColumn().notNull()
		posts = def.oneHasMany(Post, 'tag')
	}

	@acl.allow(all, { read: true })
	export class Post {
		tag = def.manyHasOne(Tag, 'posts')
		comments = def.oneHasMany(Comment, 'post')
		likes = def.manyHasMany(Comment, 'liked')
	}

	@acl.allow(okReader, { when: { state: { eq: 'ok' } }, read: true })
	@acl.allow(liveReader, { when: { deletedBy: { isNull: true } }, read: true })
	@acl.allow(filledReader, { when: { state: { isNull: false } }, read: true })
	@acl.allow(markReader, { when: { marks: { name: { eq: 'yes' } } }, read: true })
	@acl.allow(unmarkedReader, { when: { not: { marks: { name: { eq: 'no' } } } }, read: true })
	@acl.allow(noneReader, { when: { id: { never: true } }, read: true })
	export class Comment {
		state = def.stringColumn()
		deletedBy = def.stringColumn()
		text = def.stringColumn()
		post = def.manyHasOne(Post, 'comments')
		liked = def.manyHasManyInverse(Post, 'likes')
		marks = def.oneHasMany(Mark, 'comment')
		author = def.manyHasOne(Author)
	}

	@acl.allow(all, { when: { name: { notEq: 'secret' } }, read: true })
	export class Author {
		name = def.stringColumn().notNull()
	}

	export class Mark {
		name = def.stringColumn().notNull()
		comment = def.manyHasOne(Comment, 'marks')
	}
}

const roles = ['okReader', 'liveReader', 'filledReader', 'markReader', 'unmarkedReader', 'noneReader']
const values = [
	'text: { eq: "a" }',
	'text: { notEq: "a" }',
	'text: { in: ["b"] }',
	'text: { not: { eq: "a" } }',
	'author: { name: { eq: "b" } }',
	'author: { not: { name: { eq: "b" } } }',
]
const missingValues = ['text: { isNull: true }', 'text: { isNull: false }', 'id: { isNull: false }']
const emptyLists = ['id: { notIn: [] }', 'text: { notIn: [] }', 'id: { in: [] }']

const not = (negate: boolean, filter: string) => negate ? `not: { ${filter} }` : filter
const nested = (test: string) =>
	['comments', 'likes'].flatMap(list =>
		Array.from({ length: 8 }, (_, n) => `{ ${not((n & 1) > 0, `posts: { ${not((n & 2) > 0, `${list}: { ${not((n & 4) > 0, test)} }`)} }`)} }`)
	)

// every list, without a hidden comment and with one of each value
const lists = [[], ['a'], ['b'], [null], ['a', 'b']]
const hiddenTexts = ['a', 'b', null]

describe.each([{ useExistsInHasManyFilter: true }, { useExistsInHasManyFilter: false }])(
	'lists inside lists, useExistsInHasManyFilter: $useExistsInHasManyFilter',
	({ useExistsInHasManyFilter }) => {
		let tester: Awaited<ReturnType<typeof createTester>>
		const tokens = new Map<string, string>()

		beforeAll(async () => {
			tester = await createTester({ ...createSchema(NestedModel), settings: { content: { useExistsInHasManyFilter } } })
			for (const role of roles) {
				const email = `nested-${role.toLowerCase()}-${useExistsInHasManyFilter}-${Date.now()}@example.com`
				const identityId = await tester.tenant.signUp(email)
				tokens.set(role, await tester.tenant.signIn(email))
				await tester.tenant.addProjectMember(identityId, tester.projectSlug, { role, variables: [] })
			}
			const comment = (text: string | null, hidden: boolean) =>
				`{ create: { ${text === null ? '' : `text: "${text}", `}${hidden ? 'deletedBy: "x"' : 'state: "ok"'}, marks: [{ create: { name: "${
					hidden ? 'no' : 'yes'
				}" } }]${text === null ? '' : `, author: { create: { name: "${hidden ? 'secret' : text}" } }`} } }`
			for (const [position, list] of lists.entries()) {
				for (const hidden of [undefined, ...hiddenTexts]) {
					const comments = [...list.map(it => comment(it, false)), ...(hidden === undefined ? [] : [comment(hidden, true)])].join(', ')
					const response = await tester(
						`mutation { createTag(data: { label: "${JSON.stringify(list).replace(/"/g, '')} ${
							hidden === undefined ? 'clean' : hidden
						}", position: ${position}, posts: [{ create: { comments: [${comments}], likes: [${comments}] } }] }) { ok } }`,
					).expect(200)
					expect(response.body.data.createTag.ok).toBe(true)
				}
			}
		})

		/** The filters by which the answer for a tag with a hidden comment is not the one for the same tag without it. */
		const tellHidden = async (role: string, tests: string[]): Promise<string[]> => {
			const filters = tests.flatMap(nested)
			const response = await tester(`{ ${filters.map((it, i) => `f${i}: listTag(filter: ${it}) { label }`).join(' ')} }`, {
				authorizationToken: tokens.get(role),
			}).expect(200)
			return filters.filter((_, i) => {
				const found = new Set(response.body.data[`f${i}`].map((it: { label: string }) => it.label))
				return lists.some(list => {
					const name = JSON.stringify(list).replace(/"/g, '')
					return hiddenTexts.some(hidden => found.has(`${name} ${hidden}`) !== found.has(`${name} clean`))
				})
			})
		}

		test.each(roles)('%s: a hidden row changes no answer about a value', async role => {
			expect(await tellHidden(role, values)).toEqual([])
		})

		test.each(roles)('%s: nor with an empty list of values', async role => {
			expect(await tellHidden(role, emptyLists)).toEqual([])
		})

		// EXISTS keeps asking a rule that holds without a row too together with "is there a row"
		const holdingWithoutRow = ['liveReader', 'unmarkedReader']
		test.each(roles.filter(it => !useExistsInHasManyFilter || !holdingWithoutRow.includes(it)))('%s: nor about a missing value', async role => {
			expect(await tellHidden(role, missingValues)).toEqual([])
		})

		test.each(roles)('%s: nor the count, the order or a page of the answer', async role => {
			const skipsMissing = useExistsInHasManyFilter && holdingWithoutRow.includes(role)
			const filters = [...values, ...emptyLists, ...(skipsMissing ? [] : missingValues)].flatMap(nested)
			const names = (hidden: string) => lists.map(it => `"${JSON.stringify(it).replace(/"/g, '')} ${hidden}"`).join(', ')
			const ask = async (hidden: string) => {
				const parts = filters.map((it, i) => {
					const filter = `filter: { and: [{ label: { in: [${names(hidden)}] } }, ${it}] }`
					return `c${i}: paginateTag(${filter}) { pageInfo { totalCount } } p${i}: listTag(${filter}, orderBy: [{ position: desc }], offset: 1, limit: 2) { label }`
				})
				const response = await tester(`{ ${parts.join(' ')} }`, { authorizationToken: tokens.get(role) }).expect(200)
				expect(response.body.errors).toBeUndefined()
				return filters.map((it, i) => [
					it,
					response.body.data[`c${i}`].pageInfo.totalCount,
					response.body.data[`p${i}`].map(({ label }: { label: string }) => label.slice(0, label.indexOf(']') + 1)),
				])
			}
			const clean = await ask('clean')
			for (const hidden of hiddenTexts) {
				expect(await ask(`${hidden}`)).toEqual(clean)
			}
		})

		// a negation also holds for an empty list, if the rule asks for a value to be there; a many-to-many EXISTS needs a row
		test.each(['comments', 'likes'])('filledReader: a post without %s answers a negation as without a hidden row', async list => {
			const response = await tester(`{ listTag(filter: { posts: { ${list}: { not: { text: { eq: "a" } } } } }) { label } }`, {
				authorizationToken: tokens.get('filledReader'),
			}).expect(200)
			const found = response.body.data.listTag.map((it: { label: string }) => it.label)
			expect(found.includes('[] clean')).toBe(list === 'comments' || !useExistsInHasManyFilter)
			expect(found).not.toContain('[a] clean')
		})

		test.each(['comments', 'likes'])(
			'noneReader: a negation over %s holds for every post, as no comment is there to meet the condition',
			async list => {
				const response = await tester(`{ listTag(filter: { posts: { ${list}: { not: { text: { eq: "a" } } } } }) { id } }`, {
					authorizationToken: tokens.get('noneReader'),
				}).expect(200)
				expect(response.body.data.listTag).toHaveLength(lists.length * (hiddenTexts.length + 1))
			},
		)
	},
)
