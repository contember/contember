import { afterEach, describe, expect, it } from 'bun:test'
import { c, createSchema } from '@contember/schema-definition'
import { ReactNode } from 'react'
import { EntityAccessor, EntityListAccessor } from '@contember/binding-legacy'
import { Component, EntityListSubTree, EntitySubTree, Field, HasMany, HasOne } from '../../../../src/index.js'
import { convertModelToAdminSchema } from '../../../lib/convertModelToAdminSchema.js'
import { BindingHarness, createBindingHarness, EntityFixture } from '../../../lib/harness/index.js'

/*
 * A single row may be present on a page several times: `article` and `author.articles` below lead to the very same one.
 * Whatever is changed through one of the paths has to be persisted, no matter which of them comes first.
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
		locales = c.oneHasMany(ArticleLocale, 'article')
	}

	export class Image {
		url = c.stringColumn()
		alt = c.stringColumn()
		type = c.stringColumn()
		thumbnail = c.manyHasOne(Image)
		labels = c.oneHasMany(Label, 'image')
	}

	export class Label {
		text = c.stringColumn()
		image = c.manyHasOne(Image, 'labels')
	}

	export class Tag {
		label = c.stringColumn()
		note = c.stringColumn()
		image = c.manyHasOne(Image)
		article = c.manyHasOne(Article, 'tags')
	}

	export class Locale {
		code = c.stringColumn().unique()
	}

	export class ArticleLocale {
		article = c.manyHasOne(Article, 'locales')
		locale = c.manyHasOne(Locale)
		cover = c.manyHasOne(Image)
	}
}

const schema = convertModelToAdminSchema(createSchema(Model).model)
const authorId = 'aaaaaaaa-0000-0000-0000-000000000001'
const articleId = 'bbbbbbbb-0000-0000-0000-000000000001'
const coverId = 'cccccccc-0000-0000-0000-000000000001'
const otherImageId = 'cccccccc-0000-0000-0000-000000000002'
const newImageId = 'cccccccc-0000-4000-8000-000000000003'
const tagId = 'dddddddd-0000-0000-0000-000000000001'
const otherTagId = 'dddddddd-0000-0000-0000-000000000002'
const articleLocaleId = 'eeeeeeee-0000-0000-0000-000000000001'
const localeId = 'ffffffff-0000-0000-0000-000000000001'

const emptyArticle: EntityFixture = { id: articleId, title: 'Hello', cover: null, tags: [], locales: [] }
const articleWithCover: EntityFixture = { ...emptyArticle, cover: { id: coverId, url: 'old.png', alt: 'Old', type: null, thumbnail: null } }
const articleWithTag: EntityFixture = { ...emptyArticle, tags: [{ id: tagId, label: 'news', note: null, image: null }] }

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

/** Declares its children in the static render, but never asks for their data. */
const Unrendered = Component<{ children?: ReactNode }>(() => null, ({ children }) => <>{children}</>)

let harness: BindingHarness | undefined
afterEach(() => {
	// A negative count would silently swallow the changes made later on.
	for (const realm of harness?.treeStore.entityRealmStore.values() ?? []) {
		if (realm.type === 'entityRealm') {
			expect(realm.unpersistedChangesCount).toBeGreaterThanOrEqual(0)
		}
	}
	harness?.unmount()
	harness = undefined
})

type Order = 'edited path first' | 'edited path last'

const mount = async ({ order, article = emptyArticle, edited = articleFields, other = articleFields, isOtherRendered = true, extra, extraFirst }: {
	order: Order
	article?: EntityFixture
	edited?: ReactNode
	other?: ReactNode
	isOtherRendered?: boolean
	extra?: ReactNode
	extraFirst?: ReactNode
}) => {
	const otherArticles = <HasMany field="articles">{other}</HasMany>
	const editedTree = <EntitySubTree entity={`Article(id = '${articleId}')`} alias="article">{edited}</EntitySubTree>
	const otherTree = (
		<EntitySubTree entity={`Author(id = '${authorId}')`} alias="author">
			<Field field="name" />
			{isOtherRendered ? otherArticles : <Unrendered>{otherArticles}</Unrendered>}
		</EntitySubTree>
	)
	return harness = await createBindingHarness({
		schema,
		data: {
			article,
			author: { id: authorId, name: 'Jane', articles: [article] },
			allTags: [{ id: tagId, label: 'news', note: null }],
			cover: { id: coverId, url: 'old.png' },
			image: { id: otherImageId, url: 'other.png', alt: 'Other' },
			tag: { id: otherTagId, label: 'sport' },
		},
		node: (
			<>
				{extraFirst}
				{order === 'edited path first' ? <>{editedTree}{otherTree}</> : <>{otherTree}{editedTree}</>}
				<EntitySubTree entity={`Image(id = '${otherImageId}')`} alias="image">
					<Field field="url" />
					<Field field="alt" />
				</EntitySubTree>
				<EntitySubTree entity={`Tag(id = '${otherTagId}')`} alias="tag">
					<Field field="label" />
				</EntitySubTree>
				{extra}
			</>
		),
	})
}

const editedArticle = (h: BindingHarness) => h.getEntity('article')
const otherArticle = (h: BindingHarness) => Array.from(h.getEntity('author').getEntityList('articles'))[0]
const only = (list: EntityListAccessor) => {
	expect(list.length).toBe(1)
	return Array.from(list)[0]
}

const withoutAliases = (value: unknown): unknown => {
	if (Array.isArray(value)) {
		return value.map(withoutAliases)
	}
	if (typeof value === 'object' && value !== null) {
		return Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'alias').map(([key, it]) => [key, withoutAliases(it)]))
	}
	return value
}

const get = (value: unknown, ...path: (string | number)[]): unknown =>
	path.reduce<unknown>(
		(it, key) => typeof it === 'object' && it !== null ? Object.entries(it).find(([name]) => name === String(key))?.[1] : undefined,
		value,
	)

/** Persists and returns what has been sent for the article, regardless of the path that the mutations went through. */
const persistArticleInSteps = async (h: BindingHarness) => {
	const requestCount = h.server.requests.length
	const result = await h.persist()
	const mutations = h.server.requests.slice(requestCount).filter(it => it.type === 'mutation')
	const sent = mutations.flatMap(({ query, variables }) =>
		Array.from(query.matchAll(/data: \$(\w+UpdateInput_\d+)/g), ([, name]) => withoutAliases(variables[name]))
			.map(it => get(it, 'articles', 0, 'update', 'data') ?? it)
	)
	return { result: result.type, sent }
}

const persistArticle = async (h: BindingHarness) => {
	const { result, sent } = await persistArticleInSteps(h)
	expect(sent.length).toBeLessThanOrEqual(1)
	return { result, sent: sent[0] }
}

const sentMutations = (h: BindingHarness) =>
	h.server.requests.filter(it => it.type === 'mutation').flatMap(it => it.query.match(/(?:create|update|delete)\w+(?=\()/g) ?? [])

for (const order of ['edited path first', 'edited path last'] as const) {
	describe(`a row read through two paths, ${order}`, () => {
		describe('has-one', () => {
			it('persists a new entity', async () => {
				const h = await mount({ order })
				await h.update(() => {
					editedArticle(h).getEntity('cover').getField('url').updateValue('new.png')
				})
				expect(otherArticle(h).getField('cover.url').value).toBe('new.png')

				expect(await persistArticle(h)).toEqual({ result: 'justSuccess', sent: { cover: { create: { url: 'new.png' } } } })
				expect(editedArticle(h).getEntity('cover').existsOnServer).toBe(true)
				expect(otherArticle(h).getEntity('cover').id).toBe(editedArticle(h).getEntity('cover').id)
			})

			it('persists a new entity nested in another new entity', async () => {
				const nested = (
					<HasOne field="cover">
						<HasOne field="thumbnail">
							<Field field="url" />
						</HasOne>
					</HasOne>
				)
				const h = await mount({ order, edited: nested, other: nested })
				await h.update(() => {
					editedArticle(h).getEntity('cover.thumbnail').getField('url').updateValue('thumb.png')
				})

				expect((await persistArticle(h)).sent).toEqual({ cover: { create: { thumbnail: { create: { url: 'thumb.png' } } } } })
			})

			it('persists a new entity in a new list item', async () => {
				const tags = (
					<HasMany field="tags">
						<Field field="label" />
						<HasOne field="image">
							<Field field="url" />
						</HasOne>
					</HasMany>
				)
				const h = await mount({ order, edited: tags, other: tags })
				await h.update(() => {
					editedArticle(h).getEntityList('tags').createNewEntity(getEntity => getEntity().getField('label').updateValue('new'))
				})
				await h.update(() => {
					only(editedArticle(h).getEntityList('tags')).getField('image.url').updateValue('tag.png')
				})

				expect((await persistArticle(h)).sent).toEqual({ tags: [{ create: { label: 'new', image: { create: { url: 'tag.png' } } } }] })
			})

			it('persists the replacement of a disconnected entity', async () => {
				const h = await mount({ order, article: articleWithCover })
				await h.update(() => {
					editedArticle(h).disconnectEntityAtField('cover')
				})
				await h.update(() => {
					editedArticle(h).getEntity('cover').getField('url').updateValue('new.png')
				})

				expect((await persistArticle(h)).sent).toEqual({ cover: { create: { url: 'new.png' } } })
			})

			it('persists an entity created after the previous one has been disconnected and persisted', async () => {
				const h = await mount({ order, article: articleWithCover })
				await h.update(() => {
					editedArticle(h).disconnectEntityAtField('cover')
				})
				expect((await persistArticle(h)).sent).toEqual({ cover: { disconnect: true } })
				await h.update(() => {
					editedArticle(h).getEntity('cover').getField('url').updateValue('new.png')
				})

				expect((await persistArticle(h)).sent).toEqual({ cover: { create: { url: 'new.png' } } })
			})

			it('initializes the replacement just once', async () => {
				const h = await mount({ order, article: articleWithCover })
				let calls = 0
				await h.update(() => {
					editedArticle(h).disconnectEntityAtField('cover', getEntity => {
						calls++
						getEntity().getField('id').updateValue(newImageId)
						getEntity().getField('url').updateValue('new.png')
					})
				})

				expect(calls).toBe(1)
				expect(otherArticle(h).getEntity('cover').id).toBe(editedArticle(h).getEntity('cover').id)
				expect((await persistArticle(h)).sent).toEqual({ cover: { create: { id: newImageId, url: 'new.png' } } })
			})

			it('persists the last of the values set through both paths', async () => {
				const h = await mount({ order })
				await h.update(() => {
					editedArticle(h).getEntity('cover').getField('url').updateValue('first.png')
				})
				await h.update(() => {
					otherArticle(h).getEntity('cover').getField('url').updateValue('last.png')
				})
				expect(editedArticle(h).getField('cover.url').value).toBe('last.png')

				expect((await persistArticle(h)).sent).toEqual({ cover: { create: { url: 'last.png' } } })
			})

			it('connects', async () => {
				const h = await mount({ order, article: articleWithCover })
				await h.update(() => {
					editedArticle(h).connectEntityAtField('cover', h.getEntity('image'))
				})

				expect((await persistArticle(h)).sent).toEqual({ cover: { connect: { id: otherImageId } } })
			})

			it('deletes even if the persisted path lacks the relation', async () => {
				const h = await mount({ order, article: articleWithCover, other: <Field field="title" /> })
				await h.update(() => {
					editedArticle(h).getField('title').updateValue('Goodbye')
					editedArticle(h).getEntity('cover').deleteEntity()
				})

				expect((await persistArticle(h)).sent).toEqual({ title: 'Goodbye', cover: { delete: true } })
			})

			it('gives both paths the same placeholder after a deletion', async () => {
				const h = await mount({ order, article: articleWithCover })
				await h.update(() => {
					editedArticle(h).getEntity('cover').deleteEntity()
				})

				expect(editedArticle(h).getEntity('cover').existsOnServer).toBe(false)
				expect(otherArticle(h).getEntity('cover').id).toBe(editedArticle(h).getEntity('cover').id)
			})

			it('creates nothing when the relation is left alone', async () => {
				const h = await mount({
					order,
					other: (
						<>
							<Field field="title" />
							<HasOne field="cover">
								<Field field="alt" />
								<Field field="type" defaultValue="photo" isNonbearing />
							</HasOne>
						</>
					),
				})
				await h.update(() => {
					editedArticle(h).getField('title').updateValue('Goodbye')
				})

				expect((await persistArticle(h)).sent).toEqual({ title: 'Goodbye' })
			})

			it('is clean again once the new value is cleared', async () => {
				const h = await mount({ order })
				await h.update(() => {
					editedArticle(h).getEntity('cover').getField('url').updateValue('new.png')
				})
				await h.update(() => {
					otherArticle(h).getEntity('cover').getField('url').updateValue(null)
				})

				expect(editedArticle(h).hasUnpersistedChanges).toBe(false)
				expect(h.getEntity('author').hasUnpersistedChanges).toBe(false)
				expect(await persistArticle(h)).toEqual({ result: 'nothingToPersist', sent: undefined })
			})

			it('persists the new entity through the path where it was filled in', async () => {
				const h = await mount({ order })
				await h.update(() => {
					editedArticle(h).getEntity('cover').getField('url').updateValue('new.png')
				})
				await h.persist()

				expect(sentMutations(h)).toEqual(['updateArticle'])
			})

			it('persists it through that path even after an unrelated change has been undone', async () => {
				const h = await mount({ order })
				await h.update(() => {
					h.getEntity('author').getField('name').updateValue('John')
				})
				await h.update(() => {
					h.getEntity('author').getField('name').updateValue('Jane')
				})
				await h.update(() => {
					editedArticle(h).getEntity('cover').getField('url').updateValue('new.png')
				})
				await h.persist()

				expect(sentMutations(h)).toEqual(['updateArticle'])
			})

			it('does not let setOnCreate of the other path override an entered value', async () => {
				const h = await mount({
					order,
					other: (
						<HasOne field="cover" setOnCreate={{ url: 'default.png', type: 'photo' }}>
							<Field field="alt" />
						</HasOne>
					),
				})
				await h.update(() => {
					editedArticle(h).getEntity('cover').getField('url').updateValue('new.png')
				})

				expect((await persistArticle(h)).sent).toEqual({ cover: { create: { url: 'new.png', type: 'photo' } } })
			})

			it('lets setOnCreate override the value of its own path', async () => {
				const cover = (
					<HasOne field="cover" setOnCreate={{ url: 'default.png' }}>
						<Field field="url" />
						<Field field="alt" />
					</HasOne>
				)
				const h = await mount({ order, edited: cover, other: cover })
				await h.update(() => {
					editedArticle(h).getEntity('cover').getField('url').updateValue('new.png')
				})

				expect((await persistArticle(h)).sent).toEqual({ cover: { create: { url: 'default.png' } } })
			})

			it('initializes a new entity just once', async () => {
				const cover = (
					<HasOne
						field="cover"
						onInitialize={getEntity => {
							if (!getEntity().existsOnServer) {
								getEntity().getField('id').updateValue(crypto.randomUUID())
								getEntity().getEntityList('labels').createNewEntity(getLabel => getLabel().getField('text').updateValue('main'))
							}
						}}
					>
						<Field field="id" />
						<Field field="url" />
						<HasMany field="labels">
							<Field field="text" />
						</HasMany>
					</HasOne>
				)
				const h = await mount({ order, edited: cover, other: cover })
				await h.update(() => {
					editedArticle(h).getEntity('cover').getField('url').updateValue('new.png')
				})

				expect((await persistArticle(h)).sent).toEqual({
					cover: { create: { id: expect.any(String), url: 'new.png', labels: [{ create: { text: 'main' } }] } },
				})
			})

			it('initializes a new entity even if the other path has nothing to initialize it with', async () => {
				const h = await mount({
					order,
					other: (
						<HasOne field="cover" onInitialize={getEntity => getEntity().getField('type').updateValue('photo')}>
							<Field field="type" />
						</HasOne>
					),
				})
				await h.update(() => {
					editedArticle(h).getEntity('cover').getField('url').updateValue('new.png')
				})

				expect((await persistArticle(h)).sent).toEqual({ cover: { create: { url: 'new.png', type: 'photo' } } })
			})

			it('initializes a replacement that is filled in within the same batch', async () => {
				const h = await mount({
					order,
					article: articleWithCover,
					edited: (
						<HasOne
							field="cover"
							onInitialize={getEntity => {
								if (!getEntity().existsOnServer) {
									getEntity().getField('type').updateValue('photo')
								}
							}}
						>
							<Field field="url" />
							<Field field="alt" />
							<Field field="type" />
						</HasOne>
					),
					other: (
						<HasOne field="cover">
							<Field field="alt" />
						</HasOne>
					),
				})
				await h.update(() => {
					editedArticle(h).batchUpdates(getArticle => {
						getArticle().disconnectEntityAtField('cover')
						getArticle().getField('cover.url').updateValue('new.png')
						getArticle().getField('cover.alt').updateValue('New')
					})
				})

				expect((await persistArticle(h)).sent).toEqual({ cover: { create: { url: 'new.png', alt: 'New', type: 'photo' } } })
			})

			it('persists a replacement of a deleted entity that the other path does not contain', async () => {
				const h = await mount({ order, article: articleWithCover, other: <Field field="title" /> })
				await h.update(() => {
					editedArticle(h).getField('title').updateValue('Goodbye')
					editedArticle(h).getEntity('cover').deleteEntity()
				})
				await h.update(() => {
					editedArticle(h).getEntity('cover').getField('url').updateValue('new.png')
				})

				expect((await persistArticleInSteps(h)).sent).toEqual([
					{ cover: { delete: true } },
					{ title: 'Goodbye', cover: { create: { url: 'new.png' } } },
				])
			})

			for (const replacedThrough of [editedArticle, otherArticle]) {
				describe(`deleting an entity and replacing it through the ${replacedThrough === editedArticle ? 'same' : 'other'} path`, () => {
					it('persists the deletion and the new entity', async () => {
						const h = await mount({ order, article: articleWithCover })
						await h.update(() => {
							editedArticle(h).getEntity('cover').deleteEntity()
						})
						await h.update(() => {
							replacedThrough(h).getEntity('cover').getField('url').updateValue('new.png')
						})

						expect(await persistArticleInSteps(h)).toEqual({
							result: 'justSuccess',
							sent: [{ cover: { delete: true } }, { cover: { create: { url: 'new.png' } } }],
						})
						expect(editedArticle(h).getField('cover.url').value).toBe('new.png')
						expect(otherArticle(h).getEntity('cover').id).toBe(editedArticle(h).getEntity('cover').id)
						expect(await persistArticle(h)).toEqual({ result: 'nothingToPersist', sent: undefined })
					})

					it('persists the deletion and the connection', async () => {
						const h = await mount({ order, article: articleWithCover })
						await h.update(() => {
							editedArticle(h).getEntity('cover').deleteEntity()
						})
						await h.update(() => {
							replacedThrough(h).connectEntityAtField('cover', h.getEntity('image'))
						})

						expect((await persistArticleInSteps(h)).sent).toEqual([
							{ cover: { delete: true } },
							{ cover: { connect: { id: otherImageId } } },
						])
					})
				})
			}

			it('reports a refused deletion on the row', async () => {
				const h = await mount({ order, article: articleWithCover })
				await h.update(() => {
					editedArticle(h).getEntity('cover').deleteEntity()
					editedArticle(h).getEntity('cover').getField('url').updateValue('new.png')
				})
				h.server.failNextMutation({
					errorMessage: 'Execution has failed',
					errors: [{ paths: [[]], type: 'ForeignKeyConstraintViolation', message: 'The image is in use' }],
				})

				await expect(h.persist()).rejects.toMatchObject({
					type: 'invalidInput',
					errors: expect.arrayContaining([{ type: 'execution', code: 'ForeignKeyConstraintViolation', developerMessage: 'The image is in use' }]),
				})
				expect(editedArticle(h).getField('cover.url').value).toBe('new.png')
				expect((await persistArticleInSteps(h)).sent).toHaveLength(2)
			})
		})

		describe('the other path declared but not rendered', () => {
			it('persists a new has-one entity', async () => {
				const h = await mount({ order, isOtherRendered: false })
				await h.update(() => {
					editedArticle(h).getEntity('cover').getField('url').updateValue('new.png')
				})

				expect((await persistArticle(h)).sent).toEqual({ cover: { create: { url: 'new.png' } } })
			})

			it('persists an edit of a has-one entity', async () => {
				const h = await mount({ order, article: articleWithCover, isOtherRendered: false })
				await h.update(() => {
					editedArticle(h).getEntity('cover').getField('url').updateValue('edited.png')
				})

				expect((await persistArticle(h)).sent).toEqual({ cover: { update: { url: 'edited.png' } } })
			})

			it('persists a deletion of a has-one entity', async () => {
				const h = await mount({ order, article: articleWithCover, isOtherRendered: false })
				await h.update(() => {
					editedArticle(h).getEntity('cover').deleteEntity()
				})

				expect((await persistArticle(h)).sent).toEqual({ cover: { delete: true } })
			})

			it('persists a new list item', async () => {
				const h = await mount({ order, isOtherRendered: false })
				await h.update(() => {
					editedArticle(h).getEntityList('tags').createNewEntity(getEntity => getEntity().getField('label').updateValue('new'))
				})

				expect((await persistArticle(h)).sent).toEqual({ tags: [{ create: { label: 'new' } }] })
			})

			it('persists an edit of a list item', async () => {
				const h = await mount({ order, article: articleWithTag, isOtherRendered: false })
				await h.update(() => {
					only(editedArticle(h).getEntityList('tags')).getField('label').updateValue('edited')
				})

				expect((await persistArticle(h)).sent).toEqual({ tags: [{ update: { by: { id: tagId }, data: { label: 'edited' } } }] })
			})

			it('persists a disconnected list item', async () => {
				const h = await mount({ order, article: articleWithTag, isOtherRendered: false })
				await h.update(() => {
					const tags = editedArticle(h).getEntityList('tags')
					tags.disconnectEntity(only(tags))
				})

				expect((await persistArticle(h)).sent).toEqual({ tags: [{ disconnect: { id: tagId } }] })
			})

			it('persists a deleted list item', async () => {
				const h = await mount({ order, article: articleWithTag, isOtherRendered: false })
				await h.update(() => {
					only(editedArticle(h).getEntityList('tags')).deleteEntity()
				})

				expect((await persistArticle(h)).sent).toEqual({ tags: [{ delete: { id: tagId } }] })
			})

			it('does not initialize an entity that has already been filled in', async () => {
				const fields = (
					<>
						<Field field="url" />
						<Field field="type" />
					</>
				)
				const h = await mount({
					order,
					isOtherRendered: false,
					edited: <HasOne field="cover">{fields}</HasOne>,
					other: <HasOne field="cover" onInitialize={getEntity => getEntity().getField('type').updateValue('photo')}>{fields}</HasOne>,
				})
				await h.update(() => {
					editedArticle(h).getField('cover.type').updateValue('video')
				})
				await h.update(() => {
					expect(otherArticle(h).getField('cover.type').value).toBe('video')
				})

				expect((await persistArticle(h)).sent).toEqual({ cover: { create: { type: 'video' } } })
			})

			it('does not replace a persisted value with a default one', async () => {
				const h = await mount({
					order,
					isOtherRendered: false,
					edited: (
						<>
							<Field field="title" />
							<HasOne field="cover">
								<Field field="type" />
							</HasOne>
						</>
					),
					other: (
						<>
							<Field field="title" />
							<HasOne field="cover">
								<Field field="type" defaultValue="photo" />
							</HasOne>
						</>
					),
				})
				await h.update(() => {
					editedArticle(h).getField('cover.type').updateValue('video')
				})
				await h.update(() => {
					expect(otherArticle(h).getField('cover.type').value).toBe('video')
				})
				expect((await persistArticle(h)).sent).toEqual({ cover: { create: { type: 'video' } } })
				await h.update(() => {
					editedArticle(h).getField('title').updateValue('Goodbye')
				})

				expect((await persistArticle(h)).sent).toEqual({ title: 'Goodbye' })
			})

			it('shows a value entered before the other path was asked for', async () => {
				const h = await mount({ order, isOtherRendered: false })
				await h.update(() => {
					editedArticle(h).getEntity('cover').getField('url').updateValue('new.png')
				})
				expect(otherArticle(h).getField('cover.url').value).toBe('new.png')

				await h.update(() => {
					otherArticle(h).getField('cover.url').updateValue(null)
				})
				expect(editedArticle(h).hasUnpersistedChanges).toBe(false)
				expect(h.getEntity('author').hasUnpersistedChanges).toBe(false)
			})

			it('persists a nonbearing value that is bearing in the other path', async () => {
				const h = await mount({
					order,
					isOtherRendered: false,
					edited: (
						<HasOne field="cover">
							<Field field="url" isNonbearing />
							<Field field="alt" />
						</HasOne>
					),
				})
				await h.update(() => {
					editedArticle(h).getField('cover.url').updateValue('new.png')
					editedArticle(h).getField('cover.alt').updateValue('Hello')
				})
				expect(otherArticle(h).getField('cover.url').value).toBe('new.png')

				expect((await persistArticle(h)).sent).toEqual({ cover: { create: { url: 'new.png', alt: 'Hello' } } })
			})

			it('persists an edit of an existing entity that the other path has loaded since', async () => {
				const h = await mount({ order, article: articleWithCover, isOtherRendered: false })
				await h.update(() => {
					editedArticle(h).getField('cover.url').updateValue('edited.png')
				})
				expect(otherArticle(h).getField('cover.url').value).toBe('edited.png')

				expect((await persistArticle(h)).sent).toEqual({ cover: { update: { url: 'edited.png' } } })
			})

			for (const isAuthorChanged of [false, true]) {
				it(`persists a connected list item${isAuthorChanged ? ' along with a change of the other path' : ''}`, async () => {
					const h = await mount({
						order,
						isOtherRendered: false,
						edited: (
							<HasMany field="tags">
								<Field field="label" />
							</HasMany>
						),
					})
					await h.update(() => {
						editedArticle(h).getEntityList('tags').connectEntity(h.getEntity('tag'))
						if (isAuthorChanged) {
							h.getEntity('author').getField('name').updateValue('John')
						}
					})
					expect(editedArticle(h).getEntityList('tags').length).toBe(1)

					expect((await persistArticleInSteps(h)).sent).toContainEqual({ tags: [{ connect: { id: otherTagId } }] })
				})
			}

			it('persists the changes through the path where they were made', async () => {
				const h = await mount({ order, article: articleWithTag, isOtherRendered: false })
				await h.update(() => {
					only(editedArticle(h).getEntityList('tags')).deleteEntity()
				})
				await h.persist()

				expect(h.server.requests.find(it => it.type === 'mutation')!.query).toContain('updateArticle')
			})
		})

		describe('has-many', () => {
			it('initializes a new item just once', async () => {
				const h = await mount({ order })
				let calls = 0
				await h.update(() => {
					editedArticle(h).getEntityList('tags').createNewEntity(getEntity => {
						calls++
						getEntity().getField('label').updateValue('new')
					})
				})

				expect(calls).toBe(1)
				expect(only(otherArticle(h).getEntityList('tags')).getField('label').value).toBe('new')
				expect((await persistArticle(h)).sent).toEqual({ tags: [{ create: { label: 'new' } }] })
			})

			it('persists an initial item that only one of the paths asks for', async () => {
				const h = await mount({
					order,
					edited: (
						<HasMany field="tags" initialEntityCount={1}>
							<Field field="label" />
						</HasMany>
					),
					other: (
						<HasMany field="tags">
							<Field field="label" />
						</HasMany>
					),
				})
				await h.update(() => {
					only(editedArticle(h).getEntityList('tags')).getField('label').updateValue('new')
				})

				expect((await persistArticle(h)).sent).toEqual({ tags: [{ create: { label: 'new' } }] })
			})

			it('shares an initial item that both paths ask for', async () => {
				const tags = (
					<HasMany field="tags" initialEntityCount={1}>
						<Field field="label" />
					</HasMany>
				)
				const h = await mount({ order, edited: tags, other: tags })
				await h.update(() => {
					only(editedArticle(h).getEntityList('tags')).getField('label').updateValue('new')
				})

				expect(only(otherArticle(h).getEntityList('tags')).getField('label').value).toBe('new')
				expect((await persistArticle(h)).sent).toEqual({ tags: [{ create: { label: 'new' } }] })
			})

			it('connects an item to both paths or to none', async () => {
				const h = await mount({
					order,
					edited: (
						<HasMany field="tags">
							<Field field="label" />
						</HasMany>
					),
				})
				await expect(
					h.update(() => {
						editedArticle(h).getEntityList('tags').connectEntity(h.getEntity('tag'))
					}),
				).rejects.toThrow("The field 'note' is missing")

				expect(editedArticle(h).getEntityList('tags').length).toBe(0)
				expect(editedArticle(h).hasUnpersistedChanges).toBe(false)
			})

			for (const editedThrough of [editedArticle, otherArticle]) {
				it(`persists a field that is nonbearing in the ${editedThrough === editedArticle ? 'other' : 'edited'} path only`, async () => {
					const h = await mount({
						order,
						edited: (
							<HasMany field="tags">
								<Field field="note" />
							</HasMany>
						),
						other: (
							<HasMany field="tags">
								<Field field="note" isNonbearing />
								<Field field="label" />
							</HasMany>
						),
					})
					await h.update(() => {
						editedArticle(h).getEntityList('tags').createNewEntity()
					})
					await h.update(() => {
						only(editedThrough(h).getEntityList('tags')).getField('note').updateValue('new')
					})

					expect((await persistArticle(h)).sent).toEqual({ tags: [{ create: { note: 'new' } }] })
				})
			}
		})

		describe('persisting again', () => {
			it('persists the original value once it is set back', async () => {
				const h = await mount({ order, article: articleWithCover, other: <Field field="title" /> })
				await h.update(() => {
					editedArticle(h).getField('title').updateValue('Goodbye')
					editedArticle(h).getEntity('cover').getField('url').updateValue('new.png')
				})
				await h.persist()
				await h.update(() => {
					editedArticle(h).getEntity('cover').getField('url').updateValue('old.png')
				})

				expect((await persistArticle(h)).sent).toEqual({ cover: { update: { url: 'old.png' } } })
			})

			it('persists a field of a just created entity that only one of the paths contains', async () => {
				const h = await mount({
					order,
					edited: (
						<HasOne field="cover">
							<Field field="url" />
						</HasOne>
					),
					other: (
						<HasOne field="cover">
							<Field field="alt" />
						</HasOne>
					),
				})
				await h.update(() => {
					editedArticle(h).getEntity('cover').getField('url').updateValue('new.png')
				})
				await h.persist()
				await h.update(() => {
					otherArticle(h).getEntity('cover').getField('alt').updateValue('Later')
				})

				expect((await persistArticle(h)).sent).toEqual({ cover: { update: { alt: 'Later' } } })
			})

			it('does not create a nested entity again', async () => {
				const h = await mount({
					order,
					edited: (
						<HasOne field="cover">
							<Field field="url" />
							<HasOne field="thumbnail">
								<Field field="url" />
							</HasOne>
						</HasOne>
					),
					other: (
						<HasOne field="cover">
							<Field field="url" />
						</HasOne>
					),
				})
				await h.update(() => {
					editedArticle(h).getEntity('cover').getField('url').updateValue('new.png')
					editedArticle(h).getEntity('cover.thumbnail').getField('url').updateValue('thumb.png')
				})
				await h.persist()
				await h.update(() => {
					editedArticle(h).getEntity('cover').getField('url').updateValue('newer.png')
				})

				expect((await persistArticle(h)).sent).toEqual({ cover: { update: { url: 'newer.png' } } })
			})
		})
	})
}

for (const order of ['edited path first', 'edited path last'] as const) {
	describe(`a nested row that is also the root of a sub-tree, ${order}`, () => {
		for (const isOtherRendered of [true, false]) {
			it(`is read back if it was persisted through its parent, path in between ${isOtherRendered ? 'rendered' : 'not rendered'}`, async () => {
				const h = await mount({
					order,
					article: articleWithCover,
					edited: <Field field="title" />,
					other: (
						<HasOne field="cover">
							<Field field="url" />
						</HasOne>
					),
					isOtherRendered,
					extraFirst: (
						<EntitySubTree entity={`Image(id = '${coverId}')`} alias="cover">
							<Field field="url" />
						</EntitySubTree>
					),
				})
				await h.update(() => {
					editedArticle(h).getField('title').updateValue('Goodbye')
					h.getEntity('cover').getField('url').updateValue('new.png')
				})
				await h.persist()

				expect(sentMutations(h)).toHaveLength(1)
				expect(sentMutations(h)).not.toContain('updateImage')
				expect(h.server.requests.findLast(it => it.type === 'mutation')?.query).toContain('getImage')
			})
		}

		it('is persisted through the path of the current change, not of one that has already been undone', async () => {
			const h = await mount({ order })
			await h.update(() => {
				editedArticle(h).getEntity('cover').getField('url').updateValue('new.png')
			})
			await h.update(() => {
				otherArticle(h).getEntity('cover').getField('url').updateValue(null)
			})
			await h.update(() => {
				otherArticle(h).getEntity('cover').getField('url').updateValue('newer.png')
			})
			await h.persist()

			expect(sentMutations(h)).toEqual(['updateAuthor'])
		})
	})
}

// A list with a filter doesn't have to contain the row anymore once it has been changed.
it('reads back a row changed as an item of a list, for the response to the mutation may lack it', async () => {
	const h = await mount({ order: 'edited path first', edited: <Field field="title" />, other: <Field field="title" /> })
	await h.update(() => {
		otherArticle(h).getField('title').updateValue('Goodbye')
	})
	await h.persist()

	expect(sentMutations(h)).toEqual(['updateAuthor'])
	expect(h.server.requests.findLast(it => it.type === 'mutation')?.query).toContain('getArticle')
})

describe('a row read as a list item and as a reduced has-one', () => {
	for (const editedField of ["locales(locale.code = 'en')", 'locales'] as const) {
		it(`persists a new has-one entity created through ${editedField}`, async () => {
			const getLocale = (article: EntityAccessor) => editedField === 'locales' ? only(article.getEntityList('locales')) : article.getEntity(editedField)
			const h = harness = await createBindingHarness({
				schema,
				data: {
					article: {
						...emptyArticle,
						locales: [{ id: articleLocaleId, locale: { id: localeId, code: 'en' }, cover: null }],
					},
				},
				node: (
					<EntitySubTree entity={`Article(id = '${articleId}')`} alias="article">
						<HasMany field="locales">
							<HasOne field="cover">
								<Field field="url" />
							</HasOne>
						</HasMany>
						<HasOne field="locales(locale.code = 'en')">
							<HasOne field="cover">
								<Field field="url" />
							</HasOne>
						</HasOne>
					</EntitySubTree>
				),
			})
			await h.update(() => {
				getLocale(h.getEntity('article')).getEntity('cover').getField('url').updateValue('new.png')
			})

			expect(await persistArticle(h)).toEqual({
				result: 'justSuccess',
				sent: { locales: [{ update: { by: { id: articleLocaleId }, data: { cover: { create: { url: 'new.png' } } } } }] },
			})
		})
	}
})

it('deletes a reduced has-one entity and creates its replacement', async () => {
	const field = "locales(locale.code = 'en')"
	const h = await mount({
		order: 'edited path first',
		article: { ...emptyArticle, locales: [{ id: articleLocaleId, locale: { id: localeId, code: 'en' }, cover: null }] },
		edited: (
			<HasOne field={field}>
				<HasOne field="cover">
					<Field field="url" />
				</HasOne>
			</HasOne>
		),
		other: <Field field="title" />,
	})
	await h.update(() => {
		editedArticle(h).getEntity(field).deleteEntity()
	})
	await h.update(() => {
		editedArticle(h).getEntity(field).getField('cover.url').updateValue('new.png')
	})

	expect((await persistArticle(h)).sent).toEqual({
		locales: [
			{ delete: { locale: { code: 'en' } } },
			{ create: { cover: { create: { url: 'new.png' } }, locale: { connect: { code: 'en' } } } },
		],
	})
})

describe('a has-one relation read with and without a filter', () => {
	const filtered = "cover[type != 'draft']"
	const mountFiltered = async (article: EntityFixture) =>
		await mount({
			order: 'edited path first',
			article,
			edited: (
				<>
					<HasOne field="cover">
						<Field field="url" />
					</HasOne>
					<HasOne field={filtered}>
						<Field field="url" />
					</HasOne>
				</>
			),
			other: <Field field="title" />,
		})

	for (const field of ['cover', filtered]) {
		it(`persists the replacement created through ${field}`, async () => {
			const h = await mountFiltered(articleWithCover)
			await h.update(() => {
				editedArticle(h).disconnectEntityAtField('cover')
			})
			await h.update(() => {
				editedArticle(h).getEntity(field).getField('url').updateValue('new.png')
			})
			await h.persist()

			const { variables } = h.server.requests.find(it => it.type === 'mutation')!
			expect(Object.values(variables)).toContainEqual({ cover: { create: { url: 'new.png' } } })
		})
	}

	it('ignores the default values of the occurrence that was left alone', async () => {
		for (const isFilteredFirst of [true, false]) {
			const plain = (
				<HasOne field="cover">
					<Field field="url" />
				</HasOne>
			)
			const withDefault = (
				<HasOne field={filtered}>
					<Field field="url" />
					<Field field="type" defaultValue="photo" />
				</HasOne>
			)
			const h = await mount({
				order: 'edited path first',
				edited: isFilteredFirst ? <>{withDefault}{plain}</> : <>{plain}{withDefault}</>,
				other: <Field field="title" />,
			})
			await h.update(() => {
				editedArticle(h).getEntity('cover').getField('url').updateValue('new.png')
			})

			expect(await persistArticle(h)).toEqual({ result: 'justSuccess', sent: { cover: { create: { url: 'new.png' } } } })
			h.unmount()
		}
	})

	it('refuses to persist two different entities', async () => {
		const h = await mountFiltered(emptyArticle)
		await h.update(() => {
			editedArticle(h).getEntity('cover').getField('url').updateValue('one.png')
			editedArticle(h).getEntity(filtered).getField('url').updateValue('two.png')
		})

		await expect(h.persist()).rejects.toMatchObject({
			type: 'invalidInput',
			errors: [{ message: expect.stringContaining("Cannot persist two different changes of the has-one relation 'Article.cover'") }],
		})
		expect(h.server.requests.filter(it => it.type === 'mutation')).toHaveLength(0)
		expect(editedArticle(h).hasUnpersistedChanges).toBe(true)

		await h.update(() => {
			editedArticle(h).getEntity(filtered).getField('url').updateValue(null)
		})
		await expect(h.persist()).resolves.toMatchObject({ type: 'justSuccess' })
	})
})

describe('a path added to the page later on', () => {
	const extend = async (h: BindingHarness) => {
		let treeRootId: string | undefined
		await h.update(async () => {
			treeRootId = await h.bindingOperations.extendTree(
				<EntitySubTree entity={`Article(id = '${articleId}')`} alias="late">{articleFields}</EntitySubTree>,
			)
		})
		return () => h.treeStore.getSubTreeState('entity', treeRootId, 'late', h.environment).getAccessor()
	}

	it('leads to the has-one entity that is already being created', async () => {
		const h = await mount({ order: 'edited path first' })
		await h.update(() => {
			editedArticle(h).getEntity('cover').getField('url').updateValue('new.png')
		})
		const getLate = await extend(h)
		await h.update(() => {
			getLate().getEntity('cover').getField('alt').updateValue('Later')
		})

		expect((await persistArticle(h)).sent).toEqual({ cover: { create: { url: 'new.png', alt: 'Later' } } })
	})

	it('persists its edit after an item has been removed from its list by a persist', async () => {
		const h = await mount({ order: 'edited path first', article: articleWithTag })
		await h.update(() => {
			const tags = editedArticle(h).getEntityList('tags')
			tags.disconnectEntity(only(tags))
		})
		const getLate = await extend(h)
		expect(getLate().getEntityList('tags').length).toBe(1)
		expect((await persistArticle(h)).sent).toEqual({ tags: [{ disconnect: { id: tagId } }] })
		expect(getLate().getEntityList('tags').length).toBe(0)
		await h.update(() => {
			getLate().getField('title').updateValue('Later')
		})

		expect((await persistArticle(h)).sent).toEqual({ title: 'Later' })
	})

	it('is not read back if the mutation has already loaded everything it contains', async () => {
		const h = await mount({
			order: 'edited path first',
			other: (
				<HasOne field="cover">
					<Field field="url" />
				</HasOne>
			),
		})
		await extend(h)
		await h.update(() => {
			editedArticle(h).getField('title').updateValue('Goodbye')
		})
		await h.persist()

		expect(h.server.requests.findLast(it => it.type === 'mutation')?.query).not.toContain('getArticle')
	})

	for (const isListRendered of [true, false]) {
		for (const isPersistedInBetween of [false, true]) {
			const variant = `other list ${isListRendered ? 'rendered' : 'not rendered'}${isPersistedInBetween ? ', persist in between' : ''}`

			it(`does not bring back an edit of an item that has been removed since, ${variant}`, async () => {
				const allTags = (
					<EntityListSubTree entities="Tag" alias="allTags">
						<Field field="note" />
					</EntityListSubTree>
				)
				const h = await mount({
					order: 'edited path first',
					article: articleWithTag,
					edited: (
						<>
							<Field field="title" />
							<HasMany field="tags">
								<Field field="label" />
							</HasMany>
						</>
					),
					other: <Field field="title" />,
					extra: isListRendered ? allTags : <Unrendered>{allTags}</Unrendered>,
				})
				await h.update(() => {
					only(editedArticle(h).getEntityList('tags')).getField('label').updateValue('typo')
				})
				await h.update(() => {
					const tags = editedArticle(h).getEntityList('tags')
					tags.disconnectEntity(only(tags))
				})
				if (isPersistedInBetween) {
					await h.persist()
				}
				const getDetail = await h.extendWithEntity(
					'detail',
					<EntitySubTree entity={`Tag(id = '${tagId}')`} alias="detail">
						<Field field="label" />
					</EntitySubTree>,
					{ detail: { id: tagId, label: 'news' } },
				)
				expect(getDetail().getField('label').value).toBe('news')
				expect(getDetail().hasUnpersistedChanges).toBe(false)

				await h.update(() => {
					editedArticle(h).getField('title').updateValue('Goodbye')
				})
				await h.persist()
				expect(JSON.stringify(h.server.requests)).not.toContain('typo')
			})
		}
	}

	it('keeps an edit of a removed item that another path still shows', async () => {
		const h = await mount({
			order: 'edited path first',
			article: articleWithTag,
			extra: (
				<EntityListSubTree entities="Tag" alias="allTags">
					<Field field="label" />
				</EntityListSubTree>
			),
		})
		await h.update(() => {
			only(editedArticle(h).getEntityList('tags')).getField('label').updateValue('sport')
		})
		await h.update(() => {
			const tags = editedArticle(h).getEntityList('tags')
			tags.disconnectEntity(only(tags))
		})
		const getDetail = await h.extendWithEntity(
			'detail',
			<EntitySubTree entity={`Tag(id = '${tagId}')`} alias="detail">
				<Field field="label" />
			</EntitySubTree>,
			{ detail: { id: tagId, label: 'news' } },
		)

		expect(getDetail().getField('label').value).toBe('sport')
		expect(getDetail().hasUnpersistedChanges).toBe(true)
	})

	it('reflects a has-one connection changed before, and also its undoing', async () => {
		const h = await mount({ order: 'edited path first' })
		await h.update(() => {
			editedArticle(h).connectEntityAtField('cover', h.getEntity('image'))
		})
		const getLate = await extend(h)
		expect(getLate().getEntity('cover').id).toBe(otherImageId)
		expect(getLate().hasUnpersistedChanges).toBe(true)

		await h.update(() => {
			editedArticle(h).disconnectEntityAtField('cover')
		})
		expect(getLate().getEntity('cover').existsOnServer).toBe(false)
		expect(getLate().hasUnpersistedChanges).toBe(false)
		expect(await persistArticle(h)).toEqual({ result: 'nothingToPersist', sent: undefined })
	})
})

it('initializes an unsaved entity again where it gets connected, but not what is nested in it', async () => {
	let thumbnailsCount = 0
	const initializeThumbnail = (getEntity: EntityAccessor.GetEntityAccessor) => {
		thumbnailsCount++
		getEntity().getField('id').updateValue(crypto.randomUUID())
	}
	const h = await mount({
		order: 'edited path first',
		edited: (
			<HasOne field="cover">
				<Field field="url" />
				<Field field="type" />
				<HasOne field="thumbnail" onInitialize={initializeThumbnail}>
					<Field field="id" />
				</HasOne>
			</HasOne>
		),
		other: <Field field="title" />,
		extra: (
			<EntitySubTree entity="Article" isCreating alias="new">
				<HasOne field="cover" onInitialize={getEntity => getEntity().getField('type').updateValue('photo')}>
					<Field field="url" />
					<Field field="type" />
					<HasOne field="thumbnail" onInitialize={initializeThumbnail}>
						<Field field="id" />
					</HasOne>
				</HasOne>
			</EntitySubTree>
		),
	})
	await h.update(() => {
		editedArticle(h).getEntity('cover').getField('url').updateValue('new.png')
	})
	const initialThumbnailsCount = thumbnailsCount
	await h.update(() => {
		h.getEntity('new').connectEntityAtField('cover', editedArticle(h).getEntity('cover'))
	})

	expect(thumbnailsCount).toBe(initialThumbnailsCount)
	expect(editedArticle(h).getField('cover.type').value).toBe('photo')
})

describe('a row nested in its own has-one relation', () => {
	const bobId = 'aaaaaaaa-0000-0000-0000-000000000002'
	const secondArticleId = 'bbbbbbbb-0000-0000-0000-000000000002'
	const jane = { id: authorId, name: 'Jane' }
	const bob = { id: bobId, name: 'Bob' }
	const first = { id: articleId, title: 'First' }
	const second = { id: secondArticleId, title: 'Second' }

	const mountNested = async (isNestedRendered: boolean) => {
		const nested = (
			<HasMany field="articles">
				<Field field="title" />
				<HasOne field="author">
					<Field field="name" />
				</HasOne>
			</HasMany>
		)
		const fields = (
			<>
				<Field field="title" />
				<HasOne field="author">
					<Field field="name" />
					{isNestedRendered ? nested : <Unrendered>{nested}</Unrendered>}
				</HasOne>
			</>
		)
		return harness = await createBindingHarness({
			schema,
			data: {
				first: { ...first, author: { ...jane, articles: [{ ...first, author: jane }] } },
				second: { ...second, author: { ...bob, articles: [{ ...second, author: bob }] } },
			},
			node: (
				<>
					<EntitySubTree entity={`Article(id = '${articleId}')`} alias="first">{fields}</EntitySubTree>
					<EntitySubTree entity={`Article(id = '${secondArticleId}')`} alias="second">{fields}</EntitySubTree>
				</>
			),
		})
	}

	for (const isNestedRendered of [true, false]) {
		describe(`the nested one ${isNestedRendered ? 'rendered' : 'not rendered'}`, () => {
			it('counts and persists a disconnection once', async () => {
				const h = await mountNested(isNestedRendered)
				await h.update(() => {
					h.getEntity('first').disconnectEntityAtField('author')
				})
				expect(h.getEntity('first').getEntity('author').existsOnServer).toBe(false)
				const state = h.treeStore.getSubTreeState('entity', undefined, 'first', h.environment)
				expect(state.type === 'entityRealm' && state.unpersistedChangesCount).toBe(1)

				await h.persist()
				expect(sentMutations(h)).toEqual(['updateArticle'])
				expect(JSON.stringify(h.server.requests.findLast(it => it.type === 'mutation')?.variables)).toContain('{"author":{"disconnect":true}}')
			})

			it('persists a connection', async () => {
				const h = await mountNested(isNestedRendered)
				await h.update(() => {
					h.getEntity('first').connectEntityAtField('author', h.getEntity('second').getEntity('author'))
				})
				await h.persist()

				expect(sentMutations(h)).toEqual(['updateArticle'])
				expect(JSON.stringify(h.server.requests.findLast(it => it.type === 'mutation')?.variables)).toContain(
					`{"author":{"connect":{"id":"${bobId}"}}}`,
				)
			})

			it('deletes the related entity', async () => {
				const h = await mountNested(isNestedRendered)
				await h.update(() => {
					h.getEntity('first').getEntity('author').deleteEntity()
				})
				expect(h.getEntity('first').getEntity('author').existsOnServer).toBe(false)
			})

			it('does not bring back a discarded edit of the related entity', async () => {
				const h = await mountNested(isNestedRendered)
				await h.update(() => {
					h.getEntity('first').connectEntityAtField('author', h.getEntity('second').getEntity('author'))
				})
				await h.update(() => {
					h.getEntity('first').getField('author.name').updateValue('typo')
				})
				await h.update(() => {
					h.getEntity('first').disconnectEntityAtField('author')
				})
				await h.update(() => {
					h.getEntity('second').disconnectEntityAtField('author')
				})
				const getLate = await h.extendWithEntity(
					'late',
					<EntitySubTree entity={`Author(id = '${bobId}')`} alias="late">
						<Field field="name" />
					</EntitySubTree>,
					{ late: bob },
				)
				expect(getLate().getField('name').value).toBe('Bob')
				expect(getLate().hasUnpersistedChanges).toBe(false)

				await h.persist()
				expect(JSON.stringify(h.server.requests)).not.toContain('typo')
			})
		})
	}
})
