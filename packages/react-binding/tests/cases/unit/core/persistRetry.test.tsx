import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { c, createSchema } from '@contember/schema-definition'
import { EntityAccessor } from '@contember/binding-legacy'
import { ReactNode } from 'react'
import { Component, EntityListSubTree, EntitySubTree, Field, HasMany, HasOne } from '../../../../src/index.js'
import { convertModelToAdminSchema } from '../../../lib/convertModelToAdminSchema.js'
import { BindingHarness, createBindingHarness, FakeContentApi } from '../../../lib/harness/index.js'

/*
 * The server refuses a save, the user corrects the refused value and saves again. Nothing else on the page may get lost.
 */

namespace RetryModel {
	export class Article {
		slug = c.stringColumn().unique()
		blocks = c.oneHasMany(Block, 'article')
	}

	export class Block {
		article = c.manyHasOne(Article, 'blocks')
		order = c.intColumn()
		content = c.stringColumn()
		images = c.oneHasMany(Image, 'block')
	}

	export class Image {
		block = c.manyHasOne(Block, 'images')
		url = c.stringColumn()
	}
}

const schema = convertModelToAdminSchema(createSchema(RetryModel).model)
const articleId = 'aaaaaaaa-0000-0000-0000-000000000001'
const blockIds = ['bbbbbbbb-0000-0000-0000-000000000001', 'bbbbbbbb-0000-0000-0000-000000000002', 'bbbbbbbb-0000-0000-0000-000000000003']

const blocks = blockIds.map((id, order) => ({ id, order, content: `block ${order}`, images: [] }))
const article = { id: articleId, slug: 'hello', blocks }

/** Declares its children in the static render but does not show them, like a closed dialog or an inactive tab. */
const Hidden = Component<{ children?: ReactNode }>(() => null, ({ children }) => <>{children}</>)

const articleForm = (onBeforePersist?: EntityAccessor.EntityEventListenerMap['beforePersist']) => (
	<EntitySubTree entity={`Article(id = '${articleId}')`} alias="article" onBeforePersist={onBeforePersist}>
		<Field field="slug" />
		<HasMany field="blocks">
			<Field field="order" />
			<Field field="content" />
			<HasMany field="images">
				<Field field="url" />
			</HasMany>
		</HasMany>
	</EntitySubTree>
)

/** The same blocks once more. Each of them leads back to the article through a part of the page that is not shown. */
const blockOverview = (
	<EntityListSubTree entities="Block" alias="blocks">
		<Field field="order" />
		<Field field="content" />
		<Hidden>
			<HasOne field="article">
				<HasMany field="blocks">
					<Field field="content" />
				</HasMany>
			</HasOne>
		</Hidden>
	</EntityListSubTree>
)

let harness: BindingHarness | undefined

afterEach(() => {
	harness?.unmount()
	harness = undefined
})

const mount = async (node: ReactNode) =>
	harness = await createBindingHarness({
		schema,
		data: { article, articles: [article], blocks: blocks.map(it => ({ ...it, article })) },
		node,
	})

const blocksOf = (article: EntityAccessor) => article.getEntityList('blocks')
const addBlock = (article: EntityAccessor, content: string, imageUrl?: string) =>
	blocksOf(article).createNewEntity(getBlock => {
		getBlock().getField('content').updateValue(content)
		if (imageUrl !== undefined) {
			getBlock().getEntityList('images').createNewEntity(getImage => getImage().getField('url').updateValue(imageUrl))
		}
	})
const editBlock = (article: EntityAccessor, id: string) => blocksOf(article).getChildEntityById(id).getField('content').updateValue('edited')

const mutationsOf = (harness: BindingHarness) => harness.server.requests.filter(it => it.type === 'mutation')
const sent = (harness: BindingHarness, attempt: number) => JSON.stringify(mutationsOf(harness)[attempt])

const slugPath = [{ __typename: '_FieldPathFragment' as const, field: 'slug' }]
const refusals: [string, string, (server: FakeContentApi) => void][] = [
	[
		'a validation error',
		'invalidInput',
		server => server.failNextMutation({ errorMessage: 'Invalid input', validation: [{ path: slugPath, message: { text: 'Not allowed' } }] }),
	],
	['a violated unique key', 'invalidInput', server =>
		server.failNextMutation({
			errorMessage: 'Execution has failed',
			errors: [{ paths: [slugPath], message: 'Value already exists', type: 'UniqueConstraintViolation' }],
		})],
	['a network error', 'invalidResponse', server => server.disconnectNextMutation()],
]

const edits: [string, string[], (article: EntityAccessor) => void][] = [
	['a new row', ['new 1'], article => addBlock(article, 'new 1')],
	['two new rows', ['new 1', 'new 2'], article => {
		addBlock(article, 'new 1')
		addBlock(article, 'new 2')
	}],
	['a new row with a nested new row', ['new 1', 'new.png'], article => addBlock(article, 'new 1', 'new.png')],
	['a new row and an edited row', ['new 1', 'edited'], article => {
		addBlock(article, 'new 1')
		editBlock(article, blockIds[0])
	}],
	['a new row in a reordered list', ['new 1'], article => {
		addBlock(article, 'new 1')
		Array.from(blocksOf(article)).reverse().forEach((block, index) => block.getField('order').updateValue(index))
	}],
	['a new row, an edited row and a deleted row', ['new 1', 'edited', blockIds[1]], article => {
		addBlock(article, 'new 1')
		editBlock(article, blockIds[0])
		blocksOf(article).getChildEntityById(blockIds[1]).deleteEntity()
	}],
]

const refuseAndCorrect = async (harness: BindingHarness, type: string, refuse: (server: FakeContentApi) => void) => {
	refuse(harness.server)
	const consoleError = spyOn(console, 'error').mockImplementation(() => {})
	try {
		await expect(harness.persist()).rejects.toMatchObject({ type })
	} finally {
		consoleError.mockRestore()
	}
	await harness.update(() => harness.getEntity('article').getField('slug').updateValue('free'))
	await harness.persist()
	expect(mutationsOf(harness)).toHaveLength(2)
}

describe.each([
	['each row in one place', false],
	['rows in two places', true],
])('saving again after a refused save, %s', (_, isInTwoPlaces) => {
	const page = (form: ReactNode) => <>{form}{isInTwoPlaces && blockOverview}</>

	describe.each(refusals)('%s', (_, type, refuse) => {
		it.each(edits)('sends %s again', async (_, expected, edit) => {
			const harness = await mount(page(articleForm()))
			await harness.update(() => {
				const article = harness.getEntity('article')
				article.getField('slug').updateValue('taken')
				edit(article)
			})

			await refuseAndCorrect(harness, type, refuse)

			for (const value of expected) {
				expect(sent(harness, 0)).toContain(value)
			}
			expect(sent(harness, 1)).toBe(sent(harness, 0).replace('taken', 'free'))
		})

		it('sends rows added by beforePersist again', async () => {
			let attempt = 0
			const harness = await mount(page(articleForm(getArticle => void addBlock(getArticle(), `added ${++attempt}`))))
			await harness.update(() => {
				harness.getEntity('article').getField('slug').updateValue('taken')
				editBlock(harness.getEntity('article'), blockIds[0])
			})

			await refuseAndCorrect(harness, type, refuse)

			expect(sent(harness, 0)).toContain('added 1')
			expect(sent(harness, 1)).toContain('added 1')
			expect(sent(harness, 1)).toContain('added 2')
			expect(sent(harness, 1)).toContain('edited')
		})
	})
})

describe('places that are not shown', () => {
	/** The same article once more. It comes first and nobody has asked for it. */
	const mountWithHiddenArticle = (onInitialize?: () => void) =>
		mount(
			<>
				<Hidden>
					<EntityListSubTree entities="Article" alias="articles" onChildInitialize={onInitialize}>
						<HasMany field="blocks">
							<Field field="content" />
						</HasMany>
					</EntityListSubTree>
				</Hidden>
				{articleForm()}
			</>,
		)

	it('are only initialized by a save that succeeds', async () => {
		let initializedCount = 0
		const harness = await mountWithHiddenArticle(() => {
			initializedCount++
		})
		await harness.update(() => harness.getEntity('article').getField('slug').updateValue('taken'))

		harness.server.failNextMutation({ errorMessage: 'Nope.' })
		await expect(harness.persist()).rejects.toMatchObject({ type: 'invalidInput' })
		expect(initializedCount).toBe(0)

		await harness.persist()
		expect(initializedCount).toBe(1)
	})

	it('receive changes made after a save', async () => {
		const harness = await mountWithHiddenArticle()
		await harness.update(() => harness.getEntity('article').getField('slug').updateValue('new'))
		await harness.persist()
		await harness.update(() => editBlock(harness.getEntity('article'), blockIds[0]))
		await harness.persist()

		expect(sent(harness, 1)).toContain('edited')
	})
})
