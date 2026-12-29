import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { c, createSchema } from '@contember/schema-definition'
import { EntityAccessor } from '@contember/binding-legacy'
import { ReactNode } from 'react'
import { Component, EntityListSubTree, EntitySubTree, Field, HasMany, HasOne } from '../../../../src/index.js'
import { convertModelToAdminSchema } from '../../../lib/convertModelToAdminSchema.js'
import { BindingHarness, createBindingHarness, FakeContentApi, SubTreeFixtures } from '../../../lib/harness/index.js'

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
const blockOverview = (articleFields?: ReactNode) => (
	<EntityListSubTree entities="Block" alias="blocks">
		<Field field="order" />
		<Field field="content" />
		<Hidden>
			<HasOne field="article">
				{articleFields}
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

const createHarness = async (data: SubTreeFixtures, node: ReactNode) => harness = await createBindingHarness({ schema, data, node })
const mount = (node: ReactNode) =>
	createHarness({ article, sameArticle: article, articles: [article], blocks: blocks.map(it => ({ ...it, article })) }, node)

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

const pathOf = (field: string) => [{ __typename: '_FieldPathFragment' as const, field }]
const refusals: [string, string, (server: FakeContentApi) => void][] = [
	[
		'a validation error',
		'invalidInput',
		server => server.failNextMutation({ errorMessage: 'Invalid input', validation: [{ path: pathOf('slug'), message: { text: 'Not allowed' } }] }),
	],
	['a violated unique key', 'invalidInput', server =>
		server.failNextMutation({
			errorMessage: 'Execution has failed',
			errors: [{ paths: [pathOf('slug')], message: 'Value already exists', type: 'UniqueConstraintViolation' }],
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
	expect(await harness.persist()).toEqual({ type: 'justSuccess', persistedEntityIds: expect.any(Array) })
	expect(mutationsOf(harness)).toHaveLength(2)
	expect(Array.from(blocksOf(harness.getEntity('article'))).every(it => it.existsOnServer)).toBe(true)
}

describe.each([
	['each row in one place', false],
	['rows in two places', true],
])('saving again after a refused save, %s', (_, isInTwoPlaces) => {
	const page = (form: ReactNode) => <>{form}{isInTwoPlaces && blockOverview()}</>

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

describe('saving again after a refused save', () => {
	it('sends a new row even if the corrected field is also in the place that is not shown', async () => {
		const harness = await mount(<>{articleForm()}{blockOverview(<Field field="slug" />)}</>)
		await harness.update(() => {
			addBlock(harness.getEntity('article'), 'new 1')
			editBlock(harness.getEntity('article'), blockIds[0])
		})

		const [, type, refuse] = refusals[0]
		await refuseAndCorrect(harness, type, refuse)

		for (const attempt of [0, 1]) {
			expect(sent(harness, attempt)).toContain('new 1')
			expect(sent(harness, attempt)).toContain('edited')
		}
		expect(sent(harness, 1)).toContain('free')
	})

	it('sends a new row under a row that is updated separately and has been refused', async () => {
		const image = { id: 'cccccccc-0000-0000-0000-000000000001', url: 'old.png' }
		const parent = { ...blocks[1], images: [image] }
		const harness = await createHarness(
			{ detail: { ...blocks[0], article: { ...article, blocks: [blocks[0], parent] } }, images: [{ ...image, block: parent }] },
			<>
				<EntitySubTree entity={`Block(id = '${blockIds[0]}')`} alias="detail">
					<HasOne field="article">
						<HasMany field="blocks">
							<Field field="content" />
							<HasMany field="images">
								<Field field="url" />
							</HasMany>
						</HasMany>
					</HasOne>
				</EntitySubTree>
				<EntityListSubTree entities="Image" alias="images">
					<Field field="url" />
					<Hidden>
						<HasOne field="block">
							<HasMany field="images">
								<Field field="url" />
							</HasMany>
						</HasOne>
					</Hidden>
				</EntityListSubTree>
			</>,
		)
		const getParent = () => blocksOf(harness.getEntity('detail').getEntity('article')).getChildEntityById(blockIds[1])
		await harness.update(() => {
			getParent().getField('content').updateValue('taken')
			getParent().getEntityList('images').createNewEntity(getImage => getImage().getField('url').updateValue('new.png'))
			harness.getEntityList('images').getChildEntityById(image.id).getField('url').updateValue('edited.png')
		})
		harness.server.failNextMutation({
			errorMessage: 'Execution has failed',
			errors: [{
				paths: [pathOf('content')],
				message: 'Value already exists',
				type: 'UniqueConstraintViolation',
			}],
		})
		const consoleError = spyOn(console, 'error').mockImplementation(() => {})
		await expect(harness.persist()).rejects.toMatchObject({ type: 'invalidInput' })
		consoleError.mockRestore()
		expect(getParent().getField('content').errors?.errors).toHaveLength(1)

		await harness.update(() => getParent().getField('content').updateValue('free'))
		await harness.persist()

		expect(sent(harness, 0)).toContain('new.png')
		expect(sent(harness, 1)).toBe(sent(harness, 0).replace('taken', 'free'))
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

	it('are initialized by a save that has nothing to send', async () => {
		let initializedCount = 0
		const harness = await mountWithHiddenArticle(() => {
			initializedCount++
		})
		await harness.update(() => void addBlock(harness.getEntity('article'), ''))
		expect(initializedCount).toBe(0)

		await harness.persist()
		expect(mutationsOf(harness)).toHaveLength(0)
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
	it('are initialized by a save even in a row that it has already dealt with', async () => {
		let initializedCount = 0
		const harness = await createHarness(
			{ article, detail: { ...blocks[0], article }, blocks: blocks.map(it => ({ ...it, article })) },
			<>
				<EntitySubTree entity={`Block(id = '${blockIds[0]}')`} alias="detail">
					<Field field="content" />
					<Hidden>
						<HasOne field="article">
							<Field field="slug" />
						</HasOne>
					</Hidden>
				</EntitySubTree>
				{articleForm()}
				<Hidden>
					<EntityListSubTree entities="Block" alias="blocks">
						<HasOne field="article">
							<Field field="slug" />
							<HasMany field="blocks" onChildInitialize={() => void initializedCount++}>
								<Field field="content" />
							</HasMany>
						</HasOne>
					</EntityListSubTree>
				</Hidden>
			</>,
		)
		await harness.update(() => harness.getEntity('article').getField('slug').updateValue('new'))
		expect(initializedCount).toBe(0)

		await harness.persist()
		expect(initializedCount).toBe(3)
	})
})
