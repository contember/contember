import { afterEach, beforeEach, describe, expect, it, Mock, spyOn } from 'bun:test'
import { c, createSchema } from '@contember/schema-definition'
import { ReactNode } from 'react'
import { EntityAccessor } from '@contember/binding-legacy'
import { Component, EntityListSubTree, EntitySubTree, Field, HasMany, HasOne } from '../../../../src/index.js'
import { convertModelToAdminSchema } from '../../../lib/convertModelToAdminSchema.js'
import { BindingHarness, createBindingHarness, EntityFixture } from '../../../lib/harness/index.js'

/*
 * `article` and `author.articles` lead to the very same row, but each of its relations is only sent from one of them.
 * These pin down what is reported when the other one holds a change, along with the mutation, which the report must not affect.
 */

namespace Model {
	export class Author {
		name = c.stringColumn()
		articles = c.oneHasMany(Article, 'author')
	}

	export class Article {
		title = c.stringColumn()
		author = c.manyHasOne(Author, 'articles')
		cover = c.manyHasOne(Image)
		tags = c.oneHasMany(Tag, 'article')
		detail = c.oneHasOne(Detail, 'article')
	}

	export class Detail {
		text = c.stringColumn()
		article = c.oneHasOneInverse(Article, 'detail')
	}

	export class Image {
		url = c.stringColumn()
		alt = c.stringColumn()
	}

	export class Tag {
		label = c.stringColumn()
		note = c.stringColumn()
		article = c.manyHasOne(Article, 'tags')
	}
}

const schema = convertModelToAdminSchema(createSchema(Model).model)
const authorId = 'aaaaaaaa-0000-0000-0000-000000000001'
const articleId = 'bbbbbbbb-0000-0000-0000-000000000001'
const coverId = 'cccccccc-0000-0000-0000-000000000001'
const tagId = 'dddddddd-0000-0000-0000-000000000001'
const detailId = 'eeeeeeee-0000-0000-0000-000000000001'
const otherArticleId = 'bbbbbbbb-0000-0000-0000-000000000002'

const emptyArticle: EntityFixture = { id: articleId, title: 'Hello', cover: null, tags: [] }
const fullArticle: EntityFixture = {
	...emptyArticle,
	cover: { id: coverId, url: 'old.png', alt: 'Old' },
	tags: [{ id: tagId, label: 'news', note: null }],
}

const articleFields = (
	<>
		<Field field="title" />
		<HasOne field="cover">
			<Field field="url" />
			<Field field="alt" />
		</HasOne>
		<HasMany field="tags">
			<Field field="label" />
			<Field field="note" />
		</HasMany>
	</>
)

const tagTree = (
	<EntitySubTree entity={`Tag(id = '${tagId}')`} alias="tag">
		<Field field="label" />
		<HasOne field="article">
			<Field field="title" />
		</HasOne>
	</EntitySubTree>
)

/** Declares its children in the static render, but never asks for their data. */
const Unrendered = Component<{ children?: ReactNode }>(() => null, ({ children }) => <>{children}</>)

let harness: BindingHarness | undefined
let consoleError: Mock<typeof console.error>

beforeEach(() => {
	consoleError = spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
	consoleError.mockRestore()
	harness?.unmount()
	harness = undefined
})

const mount = async ({ article = emptyArticle, usedPath = articleFields, isUsedPathRendered = true, extra, extraFirst }: {
	article?: EntityFixture
	usedPath?: ReactNode
	isUsedPathRendered?: boolean
	extra?: ReactNode
	extraFirst?: ReactNode
} = {}) => {
	const articles = <HasMany field="articles">{usedPath}</HasMany>
	return harness = await createBindingHarness({
		schema,
		data: {
			article,
			author: { id: authorId, name: 'Jane', articles: [article] },
			sameAuthor: { id: authorId, articles: [article] },
			authors: [{ id: authorId, articles: [article] }],
			tags: [{ id: tagId, label: 'news', note: null, article: { id: articleId, title: 'Hello' } }],
			tag: { id: tagId, label: 'news', article: { id: articleId, title: 'Hello' } },
			image: { id: coverId, url: 'old.png' },
			otherArticle: { id: otherArticleId, title: 'Other', cover: null, tags: [] },
		},
		// The first path to be initialized is the one that is sent.
		node: (
			<>
				{extraFirst}
				<EntitySubTree entity={`Author(id = '${authorId}')`} alias="author">
					<Field field="name" />
					{isUsedPathRendered ? articles : <Unrendered>{articles}</Unrendered>}
				</EntitySubTree>
				<EntitySubTree entity={`Article(id = '${articleId}')`} alias="article">{articleFields}</EntitySubTree>
				{extra}
			</>
		),
	})
}

const persist = async (harness: BindingHarness) => {
	const { type } = await harness.persist()
	const mutation = harness.server.requests.findLast(it => it.type === 'mutation')
	return {
		type,
		sentData: Object.entries(mutation?.variables ?? {}).filter(([name]) => name.includes('Input')).map(([, data]) => data),
		// In development, the binding also complains about its own bookkeeping there.
		errors: consoleError.mock.calls.map(args => args.join(' ')).filter(it => it.startsWith('A change of ')),
	}
}

const firstArticle = (harness: BindingHarness): EntityAccessor => Array.from(harness.getEntity('author').getEntityList('articles'))[0]
const firstTag = (article: EntityAccessor): EntityAccessor => Array.from(article.getEntityList('tags'))[0]
const setCoverUrl = (article: EntityAccessor, url: string) => article.getEntity('cover').getField('url').updateValue(url)

const reportOf = (relation: string, used: string, notSaved: string) =>
	`A change of ${relation} has not been saved.\n`
	+ `The same ${relation.split('.')[0]} is present in the page several times and only one of the places is used:\n`
	+ `  used:      ${used}\n`
	+ `  not saved: ${notSaved}`

describe('a dropped change of a relation of a shared row', () => {
	it('reports a new row created at an empty has-one', async () => {
		const harness = await mount()
		await harness.update(() => {
			harness.getEntity('article').getField('title').updateValue('Edited')
			setCoverUrl(harness.getEntity('article'), 'secret.png')
		})
		const { type, sentData, errors } = await persist(harness)

		expect(errors).toEqual([reportOf('Article.cover', 'Author(…).articles.cover', 'Article(…).cover')])
		expect(type).toBe('justSuccess')
		expect(sentData).toEqual([{ title: 'Edited' }])
	})

	it('reports a disconnected has-one leading back to the row it has been reached from', async () => {
		const harness = await mount({ article: fullArticle, extraFirst: tagTree })
		await harness.update(() => {
			harness.getEntity('tag').disconnectEntityAtField('article')
			firstTag(harness.getEntity('article')).getField('note').updateValue('Edited')
		})
		const { sentData, errors } = await persist(harness)

		expect(errors).toEqual([reportOf('Tag.article', 'Author(…).articles.tags.article', 'Tag(…).article')])
		expect(sentData).toEqual([{ tags: [{ alias: expect.any(String), update: { by: { id: tagId }, data: { note: 'Edited' } } }] }])
	})

	it('reports the same places just once, no matter how many rows are affected', async () => {
		const articles = [{ id: articleId, cover: null }, { id: otherArticleId, cover: null }]
		const fields = (
			<HasOne field="cover">
				<Field field="url" />
			</HasOne>
		)
		harness = await createBindingHarness({
			schema,
			data: { author: { id: authorId, articles }, articles },
			node: (
				<>
					<EntitySubTree entity={`Author(id = '${authorId}')`} alias="author">
						<HasMany field="articles">{fields}</HasMany>
					</EntitySubTree>
					<EntityListSubTree entities="Article" alias="articles">{fields}</EntityListSubTree>
				</>
			),
		})
		const edited = Array.from(harness.getEntityList('articles'))
		await harness.update(() => edited.forEach(it => setCoverUrl(it, 'secret.png')))
		const { errors } = await persist(harness)

		expect(errors).toEqual([reportOf('Article.cover', 'Author(…).articles.cover', 'Article.cover')])
	})

	it('reports a removal of an item that is only listed in a form that is never saved', async () => {
		const harness = await mount({
			article: fullArticle,
			isUsedPathRendered: false,
			extra: <EntitySubTree entity="Article" isCreating isUnpersisted alias="draft">{articleFields}</EntitySubTree>,
		})
		await harness.update(() => {
			const tag = firstTag(harness.getEntity('article'))
			harness.getEntity('draft').getEntityList('tags').connectEntity(tag)
			harness.getEntity('article').getEntityList('tags').disconnectEntity(tag)
			harness.getEntity('article').getField('title').updateValue('Edited')
		})
		const { sentData, errors } = await persist(harness)

		expect(errors).toEqual([reportOf('Article.tags', 'Author(…).articles.tags', 'Article(…).tags')])
		expect(sentData).toEqual([{ title: 'Edited' }])
	})

	it('reports it even if there is nothing left to send', async () => {
		const harness = await mount()
		await harness.update(() => setCoverUrl(harness.getEntity('article'), 'secret.png'))
		const { type, sentData, errors } = await persist(harness)

		expect(errors).toEqual([reportOf('Article.cover', 'Author(…).articles.cover', 'Article(…).cover')])
		expect(type).toBe('nothingToPersist')
		expect(sentData).toEqual([])
	})

	// The order of the edits matters: editing the title first would make the other path aware of the cover.
	it('reports an update of a nested row hidden behind a placeholder', async () => {
		const harness = await mount({ article: fullArticle, isUsedPathRendered: false })
		await harness.update(() => {
			setCoverUrl(harness.getEntity('article'), 'secret.png')
			harness.getEntity('article').getField('title').updateValue('Edited')
		})
		const { sentData, errors } = await persist(harness)

		expect(errors).toEqual([reportOf('Article.cover', 'Author(…).articles.cover', 'Article(…).cover')])
		expect(sentData).toEqual([{ title: 'Edited' }])
	})

	it('reports an update of a list item hidden behind a placeholder', async () => {
		const harness = await mount({ article: fullArticle, isUsedPathRendered: false })
		await harness.update(() => {
			firstTag(harness.getEntity('article')).getField('label').updateValue('secret')
			harness.getEntity('article').getField('title').updateValue('Edited')
		})
		const { sentData, errors } = await persist(harness)

		expect(errors).toEqual([reportOf('Article.tags', 'Author(…).articles.tags', 'Article(…).tags')])
		expect(sentData).toEqual([{ title: 'Edited' }])
	})

	it('reports a deletion of rows hidden behind a placeholder', async () => {
		const harness = await mount({ article: fullArticle, isUsedPathRendered: false })
		await harness.update(() => {
			harness.getEntity('article').getEntity('cover').deleteEntity()
			firstTag(harness.getEntity('article')).deleteEntity()
			harness.getEntity('article').getField('title').updateValue('Edited')
		})
		const { sentData, errors } = await persist(harness)

		expect(errors).toEqual([
			reportOf('Article.cover', 'Author(…).articles.cover', 'Article(…).cover'),
			reportOf('Article.tags', 'Author(…).articles.tags', 'Article(…).tags'),
		])
		expect(sentData).toEqual([{ title: 'Edited' }])
	})

	const listChanges: Record<string, (article: EntityAccessor) => void> = {
		'a new item': article => article.getEntityList('tags').createNewEntity(getEntity => getEntity().getField('label').updateValue('secret')),
		'a disconnected item': article => article.getEntityList('tags').disconnectEntity(firstTag(article)),
	}
	for (const [name, change] of Object.entries(listChanges)) {
		it(`reports ${name} of a list hidden behind a placeholder`, async () => {
			const harness = await mount({ article: fullArticle, isUsedPathRendered: false })
			await harness.update(() => {
				change(harness.getEntity('article'))
				harness.getEntity('article').getField('title').updateValue('Edited')
			})
			const { sentData, errors } = await persist(harness)

			expect(errors).toEqual([reportOf('Article.tags', 'Author(…).articles.tags', 'Article(…).tags')])
			expect(sentData).toEqual([{ title: 'Edited' }])
		})
	}

	it('is sent if the relation is only shown on the way back but the row is reached directly too', async () => {
		harness = await createBindingHarness({
			schema,
			data: { article: { id: articleId, title: 'Hello' }, tag: { id: tagId, article: fullArticle } },
			node: (
				<>
					<EntitySubTree entity={`Article(id = '${articleId}')`} alias="article">
						<Field field="title" />
					</EntitySubTree>
					<EntitySubTree entity={`Tag(id = '${tagId}')`} alias="tag">
						<HasOne field="article">
							<HasMany field="tags">
								<Field field="label" />
							</HasMany>
						</HasOne>
					</EntitySubTree>
				</>
			),
		})
		const { getEntity } = harness
		await harness.update(() => {
			getEntity('tag').getEntity('article').getEntityList('tags').createNewEntity(getTag => getTag().getField('label').updateValue('secret'))
			getEntity('article').getField('title').updateValue('Edited')
		})
		const { sentData, errors } = await persist(harness)

		expect(errors).toEqual([])
		expect(sentData).toEqual([
			{ article: { update: { title: 'Edited' } } },
			{ tags: [{ alias: expect.any(String), create: { label: 'secret' } }] },
		])
	})

	it('sends a new list item even if the list has been reached through one of its items first', async () => {
		const harness = await mount({
			article: fullArticle,
			extra: (
				<EntityListSubTree entities="Tag" alias="tags">
					<Field field="note" />
					<HasOne field="article">
						<Field field="title" />
					</HasOne>
				</EntityListSubTree>
			),
		})
		await harness.update(() => {
			harness.getEntity('article').getEntityList('tags').createNewEntity(getEntity => getEntity().getField('label').updateValue('secret'))
			Array.from(harness.getEntityList('tags'))[0].getField('note').updateValue('Edited')
		})
		const { sentData, errors } = await persist(harness)

		expect(errors).toEqual([])
		expect(sentData).toEqual([{ note: 'Edited' }, { tags: [{ alias: expect.any(String), create: { label: 'secret' } }] }])
	})

	it('reports a new list item if the row is only ever reached through the items of the list', async () => {
		harness = await createBindingHarness({
			schema,
			data: { tags: [tagId, 'dddddddd-0000-0000-0000-000000000002'].map(id => ({ id, label: 'news', article: fullArticle })) },
			node: (
				<EntityListSubTree entities="Tag" alias="tags">
					<Field field="label" />
					<HasOne field="article">
						<HasMany field="tags">
							<Field field="label" />
						</HasMany>
					</HasOne>
				</EntityListSubTree>
			),
		})
		const { getEntityList } = harness
		await harness.update(() => {
			for (const tag of getEntityList('tags')) {
				tag.getField('label').updateValue('Edited')
			}
			Array.from(getEntityList('tags'))[0].getEntity('article').getEntityList('tags')
				.createNewEntity(getTag => getTag().getField('label').updateValue('secret'))
		})
		const { sentData, errors } = await persist(harness)

		expect(sentData).toEqual([{ label: 'Edited' }, { label: 'Edited' }])
		expect(errors).toEqual([
			'A change of Article.tags has not been saved.\n'
			+ 'The same Article is present in the page several times and only one of the places is used:\n'
			+ '  not saved: Tag.article.tags',
		])
	})
})

describe('an ordinary save of a shared row', () => {
	const expectSilentPersist = async (harness: BindingHarness, expectedData: unknown[]) => {
		const { sentData, errors } = await persist(harness)
		expect(sentData).toEqual(expectedData)
		expect(errors).toEqual([])
	}

	for (const isUsedPathRendered of [true, false]) {
		describe(isUsedPathRendered ? 'with both paths rendered' : 'with a path that is not rendered', () => {
			it('is silent about relations without a change', async () => {
				const harness = await mount({ article: fullArticle, isUsedPathRendered })
				await harness.update(() => harness.getEntity('article').getField('title').updateValue('Edited'))
				await expectSilentPersist(harness, [{ title: 'Edited' }])
			})

			it('is silent about empty relations', async () => {
				const harness = await mount({ isUsedPathRendered })
				await harness.update(() => harness.getEntity('article').getField('title').updateValue('Edited'))
				await expectSilentPersist(harness, [{ title: 'Edited' }])
			})

			it('is silent about a change reverted before the save', async () => {
				const harness = await mount({ article: fullArticle, isUsedPathRendered })
				await harness.update(() => {
					setCoverUrl(harness.getEntity('article'), 'new.png')
					setCoverUrl(harness.getEntity('article'), 'old.png')
					harness.getEntity('article').getField('title').updateValue('Edited')
				})
				await expectSilentPersist(harness, [{ title: 'Edited' }])
			})

			it('is silent about a disconnected has-one', async () => {
				const harness = await mount({ article: fullArticle, isUsedPathRendered })
				await harness.update(() => harness.getEntity('article').disconnectEntityAtField('cover'))
				await expectSilentPersist(harness, [{ cover: { disconnect: true } }])
			})
		})
	}

	it('is silent about deleted rows', async () => {
		const harness = await mount({ article: fullArticle })
		await harness.update(() => {
			harness.getEntity('article').getEntity('cover').deleteEntity()
			firstTag(harness.getEntity('article')).deleteEntity()
		})
		await expectSilentPersist(harness, [{ cover: { delete: true }, tags: [{ alias: expect.any(String), delete: { id: tagId } }] }])
	})

	it('is silent about a has-one leading back to the row it has been reached from', async () => {
		const harness = await mount({ article: fullArticle, extraFirst: tagTree })
		await harness.update(() => harness.getEntity('tag').getField('label').updateValue('Edited'))
		const { errors } = await persist(harness)
		expect(errors).toEqual([])
	})

	it('is silent if the change is made in the path that is sent', async () => {
		const harness = await mount()
		await harness.update(() => setCoverUrl(firstArticle(harness), 'new.png'))
		await expectSilentPersist(harness, [{
			articles: [{
				alias: expect.any(String),
				update: { by: { id: articleId }, data: { cover: { create: { url: 'new.png' } } } },
			}],
		}])
	})

	it('is silent if both paths start with the same initial values', async () => {
		const harness = await mount({ article: fullArticle })
		await harness.update(() =>
			harness.getEntity('article').disconnectEntityAtField('cover', getEntity => getEntity().getField('alt').updateValue('Untitled'))
		)
		await harness.update(() => setCoverUrl(firstArticle(harness), 'new.png'))
		await expectSilentPersist(harness, [{ cover: { create: { url: 'new.png', alt: 'Untitled' } } }])
	})

	const otherArticleTree = <EntitySubTree entity={`Article(id = '${otherArticleId}')`} alias="otherArticle">{articleFields}</EntitySubTree>
	const connectTag = { tags: [{ alias: expect.any(String), connect: { id: tagId } }] }

	it('is silent about an item moved to another list', async () => {
		const harness = await mount({ article: fullArticle, isUsedPathRendered: false, extra: otherArticleTree })
		await harness.update(() => {
			const tags = harness.getEntity('article').getEntityList('tags')
			const tag = firstTag(harness.getEntity('article'))
			harness.getEntity('otherArticle').getEntityList('tags').connectEntity(tag)
			tags.disconnectEntity(tag)
			harness.getEntity('article').getField('title').updateValue('Edited')
		})
		await expectSilentPersist(harness, [connectTag, { title: 'Edited' }])
	})

	it('is silent about an item removed from a list if the item itself is disconnected as well', async () => {
		const harness = await mount({ article: fullArticle, isUsedPathRendered: false, extra: tagTree })
		await harness.update(() => {
			const tags = harness.getEntity('article').getEntityList('tags')
			harness.getEntity('tag').disconnectEntityAtField('article')
			tags.disconnectEntity(Array.from(tags)[0])
			harness.getEntity('article').getField('title').updateValue('Edited')
		})
		await expectSilentPersist(harness, [{ article: { disconnect: true } }, { title: 'Edited' }])
	})

	it('is silent about a has-one moved to another row that shows its parent', async () => {
		const detail = { id: detailId, text: 'Old', article: { id: articleId, title: 'Hello' } }
		harness = await createBindingHarness({
			schema,
			data: { articles: [{ id: articleId, title: 'Hello', detail }, { id: otherArticleId, title: 'Other', detail: null }] },
			node: (
				<EntityListSubTree entities="Article" alias="articles">
					<Field field="title" />
					<HasOne field="detail">
						<Field field="text" />
						<HasOne field="article">
							<Field field="title" />
						</HasOne>
					</HasOne>
				</EntityListSubTree>
			),
		})
		const [article, otherArticle] = Array.from(harness.getEntityList('articles'))
		await harness.update(() => {
			article.getField('detail.text').updateValue('New')
			otherArticle.connectEntityAtField('detail', article.getEntity('detail'))
		})
		await expectSilentPersist(harness, [{ detail: { update: { text: 'New' } } }, { detail: { connect: { id: detailId } } }])
	})

	it('is silent about the parent of an item saved before by a path that does not show it', async () => {
		const articles = (
			<HasMany field="articles">
				<HasMany field="tags">
					<Field field="label" />
					<HasOne field="article">
						<Field field="title" />
					</HasOne>
				</HasMany>
			</HasMany>
		)
		const harness = await mount({
			usedPath: <Field field="title" />,
			extra: (
				<Unrendered>
					<EntityListSubTree entities="Author" alias="authors">{articles}</EntityListSubTree>
					<EntitySubTree entity={`Author(id = '${authorId}')`} alias="sameAuthor">{articles}</EntitySubTree>
				</Unrendered>
			),
		})
		await harness.update(() => {
			harness.getEntity('article').getEntityList('tags').createNewEntity(getEntity => getEntity().getField('label').updateValue('new'))
		})
		await persist(harness)
		for (const author of [harness.getEntity('sameAuthor'), ...harness.getEntityList('authors')]) {
			await harness.update(() => {
				firstTag(Array.from(author.getEntityList('articles'))[0])
			})
		}
		await harness.update(() => firstTag(harness.getEntity('article')).getField('label').updateValue('edited'))
		const { errors } = await persist(harness)
		expect(errors).toEqual([])
	})

	it('is silent about an item added to another list that shows its parent', async () => {
		const tag = { id: tagId, label: 'news', article: { id: articleId, title: 'Hello' } }
		harness = await createBindingHarness({
			schema,
			data: { articles: [{ id: articleId, title: 'Hello', tags: [tag] }, { id: otherArticleId, title: 'Other', tags: [] }] },
			node: (
				<EntityListSubTree entities="Article" alias="articles">
					<Field field="title" />
					<HasMany field="tags">
						<Field field="label" />
						<HasOne field="article">
							<Field field="title" />
						</HasOne>
					</HasMany>
				</EntityListSubTree>
			),
		})
		const [article, otherArticle] = Array.from(harness.getEntityList('articles'))
		await harness.update(() => {
			article.getField('title').updateValue('Edited')
			otherArticle.getEntityList('tags').connectEntity(firstTag(article))
		})
		await expectSilentPersist(harness, [{ title: 'Edited' }, connectTag])
	})

	it('is silent about a form that is never saved', async () => {
		const harness = await mount({
			extra: (
				<EntitySubTree entity="Tag" isCreating isUnpersisted alias="draft">
					<HasOne field="article">{articleFields}</HasOne>
				</EntitySubTree>
			),
		})
		await harness.update(() => harness.getEntity('draft').connectEntityAtField('article', harness.getEntity('article')))
		await harness.update(() => {
			setCoverUrl(harness.getEntity('draft').getEntity('article'), 'new.png')
			harness.getEntity('article').getField('title').updateValue('Edited')
		})
		await expectSilentPersist(harness, [{ title: 'Edited' }])
	})

	it('is silent if the hidden row is sent from elsewhere', async () => {
		const harness = await mount({
			article: fullArticle,
			isUsedPathRendered: false,
			extra: (
				<EntitySubTree entity={`Image(id = '${coverId}')`} alias="image">
					<Field field="url" />
				</EntitySubTree>
			),
		})
		await harness.update(() => {
			setCoverUrl(harness.getEntity('article'), 'new.png')
			harness.getEntity('article').getField('title').updateValue('Edited')
		})
		await expectSilentPersist(harness, [{ url: 'new.png' }, { title: 'Edited' }])
	})

	it('does not repeat itself once the change has been reported', async () => {
		const harness = await mount()
		await harness.update(() => {
			harness.getEntity('article').getField('title').updateValue('First edit')
			setCoverUrl(harness.getEntity('article'), 'new.png')
		})
		await persist(harness)
		consoleError.mockClear()

		await harness.update(() => harness.getEntity('article').getField('title').updateValue('Edited'))
		await expectSilentPersist(harness, [{ title: 'Edited' }])
	})
})

describe('a change inside the list of an article that has been reached through one of its tags', () => {
	const otherTagId = 'dddddddd-0000-0000-0000-000000000002'
	const tag = { id: tagId, label: 'news', note: null }
	const otherTag = { id: otherTagId, label: 'sport', note: null }
	const article: EntityFixture = {
		...emptyArticle,
		tags: [tag, otherTag],
	}
	const tags = (
		<HasMany field="tags">
			<Field field="label" />
			<Field field="note" />
		</HasMany>
	)
	const paths: Record<string, (harness: BindingHarness) => EntityAccessor> = {
		'Tag(…).article': harness => harness.getEntity('tag').getEntity('article'),
		'Article(…)': harness => harness.getEntity('article'),
	}
	const mountTag = async () =>
		harness = await createBindingHarness({
			schema,
			data: { article, tag: { id: tagId, label: 'news', article } },
			// The last sub-tree is sent first, so the article is reached through the tag and its list leads back there.
			node: (
				<>
					<EntitySubTree entity={`Article(id = '${articleId}')`} alias="article">{tags}</EntitySubTree>
					<EntitySubTree entity={`Tag(id = '${tagId}')`} alias="tag">
						<Field field="label" />
						<HasOne field="article">{tags}</HasOne>
					</EntitySubTree>
				</>
			),
		})

	for (const [path, getArticle] of Object.entries(paths)) {
		it(`is saved without a report when another tag is edited in ${path}`, async () => {
			const harness = await mountTag()
			await harness.update(() => {
				getArticle(harness).getEntityList('tags').getChildEntityById(otherTagId).getField('note').updateValue('Edited')
				harness.getEntity('tag').getField('label').updateValue('Mine')
			})
			const { sentData, errors } = await persist(harness)

			expect(sentData).toEqual([
				{ label: 'Mine' },
				{ note: 'Edited' },
			])
			expect(errors).toEqual([])
		})

		it(`is saved without a report when a new tag is added in ${path}`, async () => {
			const harness = await mountTag()
			await harness.update(() => {
				getArticle(harness).getEntityList('tags').createNewEntity(getEntity => getEntity().getField('label').updateValue('secret'))
				harness.getEntity('tag').getField('label').updateValue('Mine')
			})
			const { sentData, errors } = await persist(harness)

			expect(sentData).toEqual([{ label: 'Mine' }, { tags: [{ alias: expect.any(String), create: { label: 'secret' } }] }])
			expect(errors).toEqual([])
		})
	}

	const persistWithEditedTag = async (edit: (harness: BindingHarness) => void) => {
		const title = <Field field="title" />
		const otherArticle = { id: otherArticleId, title: 'Other', tags: [] }
		harness = await createBindingHarness({
			schema,
			data: { article, otherArticle, otherTag: { ...otherTag, article }, tag: { ...tag, article } },
			node: (
				<>
					<EntitySubTree entity={`Article(id = '${otherArticleId}')`} alias="otherArticle">{title}{tags}</EntitySubTree>
					<EntitySubTree entity={`Tag(id = '${otherTagId}')`} alias="otherTag">
						<HasOne field="article">{title}</HasOne>
					</EntitySubTree>
					<EntitySubTree entity={`Article(id = '${articleId}')`} alias="article">{title}{tags}</EntitySubTree>
					<EntitySubTree entity={`Tag(id = '${tagId}')`} alias="tag">
						<Field field="label" />
						<HasOne field="article">{title}{tags}</HasOne>
					</EntitySubTree>
				</>
			),
		})
		const { getEntity, update } = harness
		await update(() => {
			getEntity('tag').getField('label').updateValue('Mine')
			getEntity('article').getField('title').updateValue('Edited')
			edit(harness!)
		})
		const { sentData, errors } = await persist(harness)
		expect(errors).toEqual([])
		expect(sentData[0]).toEqual({ label: 'Mine', article: { update: { title: 'Edited' } } })
		return { sentData: sentData.slice(1), harness }
	}
	const mutationOf = ({ server }: BindingHarness) => server.requests.filter(it => it.type === 'mutation')[0].query

	it('is sent once when another tag is disconnected', async () => {
		const { sentData } = await persistWithEditedTag(({ getEntity }) => {
			const list = getEntity('article').getEntityList('tags')
			list.disconnectEntity(list.getChildEntityById(otherTagId))
		})
		expect(sentData).toEqual([{ tags: [{ alias: expect.any(String), disconnect: { id: otherTagId } }] }])
	})

	it('does not get in the way of moving another tag to another article', async () => {
		const { sentData } = await persistWithEditedTag(({ getEntity }) => {
			getEntity('otherTag').connectEntityAtField('article', getEntity('otherArticle'))
		})
		expect(sentData).toEqual([{ article: { connect: { id: otherArticleId } } }])
	})

	it('is sent once when another tag is deleted in its own sub-tree', async () => {
		const { sentData, harness } = await persistWithEditedTag(({ getEntity }) => getEntity('otherTag').deleteEntity())
		expect(sentData).toEqual([])
		expect(mutationOf(harness).match(/deleteTag\(/g)).toHaveLength(1)
	})
})

describe('a relation that the binding fills in with the parent of a row', () => {
	const mountDetail = async (detail: EntityFixture | null) => {
		const article = { id: articleId, title: 'Hello', author: { id: authorId, name: 'Jane' }, detail }
		const otherArticle = { id: otherArticleId, title: 'Other', author: { id: authorId, name: 'Jane' }, detail: null }
		const author = { id: authorId, name: 'Jane', articles: [article, otherArticle] }
		return harness = await createBindingHarness({
			schema,
			data: { author, article, otherArticle: { ...otherArticle, author } },
			node: (
				<>
					<EntitySubTree entity={`Author(id = '${authorId}')`} alias="author">
						<Field field="name" />
						<HasMany field="articles">
							<Field field="title" />
							<HasOne field="author">
								<Field field="name" />
							</HasOne>
							<HasOne field="detail">
								<Field field="text" />
							</HasOne>
						</HasMany>
					</EntitySubTree>
					<EntitySubTree entity={`Article(id = '${articleId}')`} alias="article">
						<Field field="title" />
						<HasOne field="detail">
							<Field field="text" />
							<HasOne field="article">
								<Field field="title" />
							</HasOne>
						</HasOne>
					</EntitySubTree>
					<EntitySubTree entity={`Article(id = '${otherArticleId}')`} alias="otherArticle">
						<Field field="title" />
						<HasOne field="author">
							<Field field="name" />
							<HasMany field="articles">
								<Field field="title" />
							</HasMany>
						</HasOne>
					</EntitySubTree>
				</>
			),
		})
	}

	it('is not reported when only the row itself is edited', async () => {
		const harness = await mountDetail(null)
		await harness.update(() => harness.getEntity('article').getField('title').updateValue('Edited'))
		const { sentData, errors } = await persist(harness)

		expect(sentData).toEqual([{ title: 'Edited' }])
		expect(errors).toEqual([])
	})

	it('is not reported when only the parent of a list with the row is edited', async () => {
		const harness = await mountDetail(null)
		await harness.update(() => harness.getEntity('author').getField('name').updateValue('Edited'))
		const { sentData, errors } = await persist(harness)

		expect(sentData).toEqual([{ author: { update: { name: 'Edited' } } }])
		expect(errors).toEqual([])
	})

	it('is not reported when the row that shows it is deleted', async () => {
		const harness = await mountDetail({ id: detailId, text: 'Old', article: { id: articleId, title: 'Hello' } })
		await harness.update(() => harness.getEntity('article').getEntity('detail').deleteEntity())
		const { sentData, errors } = await persist(harness)

		expect(sentData).toEqual([{ detail: { delete: true } }])
		expect(errors).toEqual([])
	})
})
