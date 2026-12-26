import { afterEach, describe, expect, it } from 'bun:test'
import { c, createSchema } from '@contember/schema-definition'
import { ReactNode } from 'react'
import { EntityAccessor, EntityListAccessor } from '@contember/binding-legacy'
import { Component, EntitySubTree, Field, HasMany, HasOne } from '../../../../src/index.js'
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
	harness?.unmount()
	harness = undefined
})

type Order = 'edited path first' | 'edited path last'

const mount = async ({ order, article = emptyArticle, edited = articleFields, other = articleFields, isOtherRendered = true }: {
	order: Order
	article?: EntityFixture
	edited?: ReactNode
	other?: ReactNode
	isOtherRendered?: boolean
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
			image: { id: otherImageId, url: 'other.png', alt: 'Other' },
		},
		node: (
			<>
				{order === 'edited path first' ? <>{editedTree}{otherTree}</> : <>{otherTree}{editedTree}</>}
				<EntitySubTree entity={`Image(id = '${otherImageId}')`} alias="image">
					<Field field="url" />
					<Field field="alt" />
				</EntitySubTree>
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

/** Persists and returns what has been sent for the article, regardless of the path that the mutation went through. */
const persistArticle = async (h: BindingHarness) => {
	const requestCount = h.server.requests.length
	const result = await h.persist()
	const mutations = h.server.requests.slice(requestCount).filter(it => it.type === 'mutation')
	if (mutations.length === 0) {
		return { result: result.type, sent: undefined }
	}
	expect(mutations).toHaveLength(1)
	const { query, variables } = mutations[0]
	const inputs = Array.from(query.matchAll(/\$(\w+): \w+UpdateInput!/g), ([, name]) => withoutAliases(variables[name]) as Record<string, unknown>)
		.map(it => 'articles' in it ? (it.articles as { update: { data: unknown } }[])[0].update.data : it)
	expect(inputs).toHaveLength(1)
	return { result: result.type, sent: inputs[0] }
}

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

				const mutation = h.server.requests.find(it => it.type === 'mutation')!
				expect(mutation.query).toContain('updateArticle')
				expect(mutation.query).not.toContain('updateAuthor')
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
