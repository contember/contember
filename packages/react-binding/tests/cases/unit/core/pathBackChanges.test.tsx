import { afterEach, describe, expect, it } from 'bun:test'
import { c, createSchema } from '@contember/schema-definition'
import { EntityAccessor } from '@contember/binding-legacy'
import { ReactNode } from 'react'
import { EntityListSubTree, EntitySubTree, Field, HasMany, HasOne } from '../../../../src/index.js'
import { convertModelToAdminSchema } from '../../../lib/convertModelToAdminSchema.js'
import { BindingHarness, createBindingHarness, EntityFixture } from '../../../lib/harness/index.js'

/*
 * `card.column.cards` leads back to the card the page has started from, but it holds the other cards of that column as well.
 */

namespace BoardModel {
	export class Column {
		title = c.stringColumn()
		cards = c.oneHasMany(Card, 'column')
	}

	export class Card {
		label = c.stringColumn()
		note = c.stringColumn()
		slug = c.stringColumn().unique()
		column = c.manyHasOne(Column, 'cards')
		cover = c.manyHasOne(Image)
		comments = c.oneHasMany(Comment, 'card')
		tags = c.manyHasMany(Tag, 'cards')
	}

	export class Comment {
		text = c.stringColumn()
		card = c.manyHasOne(Card, 'comments')
	}

	export class Tag {
		name = c.stringColumn()
		cards = c.manyHasManyInverse(Card, 'tags')
	}

	export class Image {
		url = c.stringColumn()
	}
}

const schema = convertModelToAdminSchema(createSchema(BoardModel).model)
const columnId = 'aaaaaaaa-0000-0000-0000-000000000001'
const otherColumnId = 'aaaaaaaa-0000-0000-0000-000000000002'
const firstCardId = 'bbbbbbbb-0000-0000-0000-000000000001'
const secondCardId = 'bbbbbbbb-0000-0000-0000-000000000002'
const thirdCardId = 'bbbbbbbb-0000-0000-0000-000000000003'
const coverId = 'cccccccc-0000-0000-0000-000000000001'
const tagId = 'dddddddd-0000-0000-0000-000000000001'
const commentId = 'eeeeeeee-0000-0000-0000-000000000001'

const column = { id: columnId, title: 'To do' }
const cardFixture = (id: string, label: string): EntityFixture => ({
	id,
	label,
	note: null,
	slug: label,
	column,
	cover: null,
	comments: [],
	tags: [{ id: tagId, name: 'bug' }],
})
const firstCard = cardFixture(firstCardId, 'first')
const secondCard: EntityFixture = {
	...cardFixture(secondCardId, 'second'),
	cover: { id: coverId, url: 'old.png' },
	comments: [{ id: commentId, text: 'old' }],
}
const thirdCard = cardFixture(thirdCardId, 'third')
const cards = [firstCard, secondCard, thirdCard]

let harness: BindingHarness | undefined

afterEach(() => {
	harness?.unmount()
	harness = undefined
})

const mount = async (node: ReactNode, cardsOfColumn: EntityFixture | EntityFixture[] = cards) => {
	return harness = await createBindingHarness({
		schema,
		data: {
			card: { ...firstCard, column: { ...column, cards: cardsOfColumn }, tags: [{ id: tagId, name: 'bug', cards }] },
			column: { ...column, cards },
			otherColumn: { id: otherColumnId, title: 'Done', cards: [] },
			cards,
			images: [],
		},
		node,
	})
}

const cardTree = (cardsOfColumn: ReactNode) => (
	<EntitySubTree entity={`Card(id = '${firstCardId}')`} alias="card">
		<Field field="label" />
		<HasOne field="column">
			<Field field="title" />
			{cardsOfColumn}
		</HasOne>
	</EntitySubTree>
)
const cardsWithLabel = (
	<HasMany field="cards">
		<Field field="label" />
	</HasMany>
)

const cardOf = (harness: BindingHarness) => harness.getEntity('card')
const columnCard = (harness: BindingHarness, id: string) => cardOf(harness).getEntity('column').getEntityList('cards').getChildEntityById(id)
const setValue = (entity: EntityAccessor, field: string, value: string) => entity.getField<string>(field).updateValue(value)

const persist = async (harness: BindingHarness) => {
	const previousCount = harness.server.requests.length
	const { type } = await harness.persist()
	const mutation = harness.server.requests.slice(previousCount).find(it => it.type === 'mutation')
	return {
		type,
		sent: Object.entries(mutation?.variables ?? {}).filter(([name]) => name.includes('Input')).map(([, data]) => data),
	}
}

const updateOf = (id: string, data: object) => ({ alias: expect.any(String), update: { by: { id }, data } })
const updateOfColumnCards = (...updates: object[]) => ({ column: { update: { cards: updates } } })

describe('changes on the way back to the parent', () => {
	it('sends a change of another row along with a change of the row the page has started from', async () => {
		const harness = await mount(cardTree(cardsWithLabel))

		await harness.update(() => {
			setValue(cardOf(harness), 'label', 'first changed')
			setValue(columnCard(harness, secondCardId), 'label', 'second changed')
		})
		const { type, sent } = await persist(harness)

		expect(type).toBe('justSuccess')
		expect(sent).toEqual([{ label: 'first changed', ...updateOfColumnCards(updateOf(secondCardId, { label: 'second changed' })) }])
	})

	it('sends a change of another row when there is nothing else to send', async () => {
		const harness = await mount(cardTree(cardsWithLabel))

		await harness.update(() => setValue(columnCard(harness, secondCardId), 'label', 'second changed'))

		expect((await persist(harness)).sent).toEqual([updateOfColumnCards(updateOf(secondCardId, { label: 'second changed' }))])
		expect(columnCard(harness, secondCardId).getField<string>('label').value).toBe('second changed')
		expect((await persist(harness)).type).toBe('nothingToPersist')
	})

	it('sends the row the page has started from only once', async () => {
		const harness = await mount(cardTree(
			<HasMany field="cards">
				<Field field="label" />
				<Field field="note" />
			</HasMany>,
		))

		await harness.update(() => {
			setValue(columnCard(harness, firstCardId), 'label', 'first changed')
			setValue(columnCard(harness, firstCardId), 'note', 'only in the list')
			setValue(columnCard(harness, thirdCardId), 'note', 'third changed')
		})

		expect((await persist(harness)).sent).toEqual([{
			label: 'first changed',
			note: 'only in the list',
			...updateOfColumnCards(updateOf(thirdCardId, { note: 'third changed' })),
		}])
	})

	it('sends what is nested in the other rows', async () => {
		const harness = await mount(cardTree(
			<HasMany field="cards">
				<HasOne field="cover">
					<Field field="url" />
				</HasOne>
				<HasMany field="comments">
					<Field field="text" />
				</HasMany>
			</HasMany>,
		))

		await harness.update(() => {
			const second = columnCard(harness, secondCardId)
			setValue(second.getEntity('cover'), 'url', 'new.png')
			second.getEntityList('comments').getChildEntityById(commentId).deleteEntity()
			second.getEntityList('comments').createNewEntity(getAccessor => setValue(getAccessor(), 'text', 'new'))
			setValue(columnCard(harness, thirdCardId).getEntity('cover'), 'url', 'created.png')
		})

		expect((await persist(harness)).sent).toEqual([updateOfColumnCards(
			updateOf(secondCardId, {
				cover: { update: { url: 'new.png' } },
				comments: [
					{ alias: expect.any(String), create: { text: 'new' } },
					{ alias: expect.any(String), delete: { id: commentId } },
				],
			}),
			updateOf(thirdCardId, { cover: { create: { url: 'created.png' } } }),
		)])
	})

	it('sends another row of a many-has-many relation', async () => {
		const harness = await mount(
			<EntitySubTree entity={`Card(id = '${firstCardId}')`} alias="card">
				<HasMany field="tags">
					<Field field="name" />
					{cardsWithLabel}
				</HasMany>
			</EntitySubTree>,
		)

		await harness.update(() => {
			const tag = cardOf(harness).getEntityList('tags').getChildEntityById(tagId)
			setValue(tag.getEntityList('cards').getChildEntityById(secondCardId), 'label', 'second changed')
		})

		expect((await persist(harness)).sent).toEqual([{
			tags: [updateOf(tagId, { cards: [updateOf(secondCardId, { label: 'second changed' })] })],
		}])
	})

	it('sends another row that a has-many is reduced to', async () => {
		const harness = await mount(
			cardTree(
				<HasOne field="cards(slug = 'second')">
					<Field field="label" />
				</HasOne>,
			),
			secondCard,
		)

		await harness.update(() => setValue(cardOf(harness).getEntity("column.cards(slug = 'second')"), 'label', 'second changed'))

		expect((await persist(harness)).sent).toEqual([updateOfColumnCards({
			alias: expect.any(String),
			update: { by: { slug: 'second' }, data: { label: 'second changed' } },
		})])
	})

	it('leaves a row where it is when another path sends it', async () => {
		const harness = await mount(
			<>
				<EntityListSubTree entities="Card" alias="cards">
					<Field field="label" />
				</EntityListSubTree>
				{cardTree(cardsWithLabel)}
			</>,
		)

		await harness.update(() => {
			setValue(cardOf(harness), 'label', 'first changed')
			setValue(columnCard(harness, secondCardId), 'label', 'second changed')
		})

		expect((await persist(harness)).sent).toEqual([{ label: 'first changed' }, { label: 'second changed' }])
	})

	it('does not replace a relation by a new row that another path creates', async () => {
		const cardsWithCover = (
			<HasMany field="cards">
				<HasOne field="cover">
					<Field field="url" />
				</HasOne>
			</HasMany>
		)
		const harness = await mount(
			<>
				<EntityListSubTree entities="Image" alias="images">
					<Field field="url" />
				</EntityListSubTree>
				{cardTree(cardsWithCover)}
			</>,
		)

		await harness.update(() => {
			harness.getEntityList('images').createNewEntity(getAccessor => setValue(getAccessor(), 'url', 'shared.png'))
		})
		await harness.update(() => {
			const [image] = Array.from(harness.getEntityList('images'))
			columnCard(harness, secondCardId).connectEntityAtField('cover', image)
		})

		expect((await persist(harness)).sent).toEqual([{ url: 'shared.png' }])
	})

	it('leaves a moved row to the path that moves it', async () => {
		const harness = await mount(
			<>
				{cardTree(cardsWithLabel)}
				<EntitySubTree entity={`Column(id = '${otherColumnId}')`} alias="otherColumn">{cardsWithLabel}</EntitySubTree>
			</>,
		)

		await harness.update(() => {
			setValue(columnCard(harness, secondCardId), 'label', 'second changed')
			harness.getEntity('otherColumn').getEntityList('cards').connectEntity(columnCard(harness, secondCardId))
			setValue(columnCard(harness, thirdCardId), 'label', 'third changed')
		})

		expect((await persist(harness)).sent).toEqual([
			{ cards: [{ alias: expect.any(String), connect: { id: secondCardId } }] },
			updateOfColumnCards(updateOf(thirdCardId, { label: 'third changed' })),
		])
	})

	it('still leaves out a change of the relation itself', async () => {
		const harness = await mount(cardTree(cardsWithLabel))

		await harness.update(() => {
			const list = cardOf(harness).getEntity('column').getEntityList('cards')
			list.createNewEntity(getAccessor => setValue(getAccessor(), 'label', 'new'))
			list.disconnectEntity(list.getChildEntityById(secondCardId))
			list.getChildEntityById(thirdCardId).deleteEntity()
			setValue(cardOf(harness), 'label', 'first changed')
		})

		expect((await persist(harness)).sent).toEqual([{ label: 'first changed' }])
	})
})
