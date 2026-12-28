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
		photo = c.oneHasOne(Photo, 'card')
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

	export class Photo {
		url = c.stringColumn()
		card = c.oneHasOneInverse(Card, 'photo')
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
const secondPhotoId = 'ffffffff-0000-0000-0000-000000000002'
const otherPhotoId = 'ffffffff-0000-0000-0000-000000000003'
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
	note: '',
	cover: { id: coverId, url: 'old.png' },
	photo: { id: secondPhotoId, url: 'second.jpg' },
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
			otherPhoto: { id: otherPhotoId, url: 'other.jpg', card: null },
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

/** The mutations in the order they run, without the aliases. Only updates by id are ever sent here. */
const persist = async (harness: BindingHarness) => {
	const previousCount = harness.server.requests.length
	const { type } = await harness.persist()
	const mutation = harness.server.requests.slice(previousCount).find(it => it.type === 'mutation')
	const values = Object.entries(mutation?.variables ?? {})
	const ids = values.filter(([name]) => name.includes('UniqueWhere')).map(([, value]) => value)
	const inputs = values.filter(([name]) => name.includes('UpdateInput')).map(([, value]) => value)
	return { type, sent: inputs.map((data, index) => [ids[index], data]) }
}

describe('changes on the way back to the parent', () => {
	it('sends a change of another row along with a change of the row the page has started from', async () => {
		const harness = await mount(cardTree(cardsWithLabel))

		await harness.update(() => {
			setValue(cardOf(harness), 'label', 'first changed')
			setValue(columnCard(harness, secondCardId), 'label', 'second changed')
		})
		const { type, sent } = await persist(harness)

		expect(type).toBe('justSuccess')
		expect(sent).toEqual([
			[{ id: firstCardId }, { label: 'first changed' }],
			[{ id: secondCardId }, { label: 'second changed' }],
		])
	})

	it('sends a change of another row when there is nothing else to send', async () => {
		const harness = await mount(cardTree(cardsWithLabel))

		await harness.update(() => setValue(columnCard(harness, secondCardId), 'label', 'second changed'))

		expect((await persist(harness)).sent).toEqual([[{ id: secondCardId }, { label: 'second changed' }]])
		expect(columnCard(harness, secondCardId).getField<string>('label').value).toBe('second changed')
		expect(cardOf(harness).hasUnpersistedChanges).toBe(false)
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

		expect((await persist(harness)).sent).toEqual([
			[{ id: firstCardId }, { label: 'first changed', note: 'only in the list' }],
			[{ id: thirdCardId }, { note: 'third changed' }],
		])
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

		expect((await persist(harness)).sent).toEqual([
			[{ id: secondCardId }, {
				cover: { update: { url: 'new.png' } },
				comments: [
					{ alias: expect.any(String), create: { text: 'new' } },
					{ alias: expect.any(String), delete: { id: commentId } },
				],
			}],
			[{ id: thirdCardId }, { cover: { create: { url: 'created.png' } } }],
		])
	})

	it('knows the saved value of a field that only another list shows', async () => {
		const harness = await mount(cardTree(
			<>
				<HasMany field="cards">
					<Field field="label" />
				</HasMany>
				<HasMany field="cards[label != 'x']">
					<Field field="note" />
				</HasMany>
			</>,
		))
		const setNote = (value: string) =>
			harness.update(() => {
				const list = cardOf(harness).getEntity('column').getEntityList("cards[label != 'x']")
				setValue(list.getChildEntityById(secondCardId), 'note', value)
			})

		await setNote('changed')
		expect((await persist(harness)).sent).toEqual([[{ id: secondCardId }, { note: 'changed' }]])

		await setNote('')
		expect((await persist(harness)).sent).toEqual([[{ id: secondCardId }, { note: '' }]])
	})

	it('knows the saved value of a nested field that only another part of the page shows', async () => {
		const harness = await mount(
			<EntitySubTree entity={`Card(id = '${firstCardId}')`} alias="card">
				<HasMany field="tags">
					<HasMany field="cards">
						<Field field="label" defaultValue="a" />
						<HasOne field="cover">
							<Field field="url" />
						</HasOne>
					</HasMany>
				</HasMany>
				<HasOne field="column">
					<HasMany field="cards">
						<Field field="label" defaultValue="b" />
						<HasOne field="cover">
							<Field field="id" />
						</HasOne>
					</HasMany>
				</HasOne>
			</EntitySubTree>,
		)
		const setUrl = (value: string) =>
			harness.update(() => {
				const list = cardOf(harness).getEntityList('tags').getChildEntityById(tagId).getEntityList('cards')
				setValue(list.getChildEntityById(secondCardId).getEntity('cover'), 'url', value)
			})

		await setUrl('new.png')
		expect((await persist(harness)).sent).toEqual([[{ id: secondCardId }, { cover: { update: { url: 'new.png' } } }]])

		await setUrl('old.png')
		expect((await persist(harness)).sent).toEqual([[{ id: secondCardId }, { cover: { update: { url: 'old.png' } } }]])
	})

	it('does not send a row that nobody has changed, not even its default values', async () => {
		const harness = await mount(cardTree(
			<HasMany field="cards">
				<Field field="label" />
				<Field field="note" defaultValue="default" />
				<HasOne field="cover">
					<Field field="url" defaultValue="default.png" />
				</HasOne>
			</HasMany>,
		))

		await harness.update(() => setValue(columnCard(harness, secondCardId), 'label', 'second changed'))

		// The starting row has always been sent with its default values.
		expect((await persist(harness)).sent).toEqual([
			[{ id: firstCardId }, { note: 'default', cover: { create: { url: 'default.png' } } }],
			[{ id: secondCardId }, { label: 'second changed' }],
		])
	})

	it('does not send the default values of a row that only shows a changed shared one', async () => {
		const harness = await mount(
			<EntitySubTree entity={`Card(id = '${firstCardId}')`} alias="card">
				<HasMany field="tags">
					<Field field="name" />
				</HasMany>
				<HasOne field="column">
					<Field field="title" />
					<HasMany field="cards">
						<Field field="note" defaultValue="default" />
						<HasOne field="cover">
							<Field field="url" defaultValue="default.png" />
						</HasOne>
						<HasMany field="comments" initialEntityCount={1}>
							<Field field="text" defaultValue="default" />
						</HasMany>
						<HasMany field="tags">
							<Field field="name" />
						</HasMany>
						<HasOne field="column">
							<Field field="title" />
						</HasOne>
					</HasMany>
				</HasOne>
			</EntitySubTree>,
			[secondCard, thirdCard],
		)

		await harness.update(() => {
			setValue(cardOf(harness).getEntityList('tags').getChildEntityById(tagId), 'name', 'renamed')
			setValue(cardOf(harness).getEntity('column'), 'title', 'Renamed')
		})

		expect((await persist(harness)).sent).toEqual([
			[{ id: firstCardId }, {
				tags: [{ alias: expect.any(String), update: { by: { id: tagId }, data: { name: 'renamed' } } }],
				column: { update: { title: 'Renamed' } },
			}],
		])
	})

	it('does not create a relation that holds only default values, even if it leads back to a changed row', async () => {
		const harness = await mount(cardTree(
			<HasMany field="cards">
				<Field field="label" />
				<HasOne field="photo">
					<Field field="url" defaultValue="default.jpg" />
					<HasOne field="card">
						<Field field="label" />
						<HasOne field="photo">
							<Field field="url" defaultValue="default.jpg" />
						</HasOne>
					</HasOne>
				</HasOne>
			</HasMany>,
		))

		await harness.update(() => setValue(columnCard(harness, thirdCardId), 'label', 'third changed'))

		expect((await persist(harness)).sent.at(-1)).toEqual([{ id: thirdCardId }, { label: 'third changed' }])
	})

	it('creates a connected new row even if it holds only default values', async () => {
		const harness = await mount(
			<>
				{cardTree(
					<HasMany field="cards">
						<HasOne field="cover">
							<Field field="url" defaultValue="default.png" />
						</HasOne>
					</HasMany>,
				)}
				<EntitySubTree entity="Image" alias="newImage" isCreating isUnpersisted>
					<Field field="url" defaultValue="default.png" />
				</EntitySubTree>
			</>,
		)

		await harness.update(() => columnCard(harness, secondCardId).connectEntityAtField('cover', harness.getEntity('newImage')))

		expect((await persist(harness)).sent.at(-1)).toEqual([{ id: secondCardId }, { cover: { create: { url: 'default.png' } } }])
	})

	it('sends the default values of a row that is added to another row', async () => {
		const harness = await mount(cardTree(
			<HasMany field="cards">
				<Field field="label" />
				<Field field="note" defaultValue="default" />
				<HasOne field="cover">
					<Field field="url" />
				</HasOne>
				<HasMany field="comments">
					<Field field="text" defaultValue="default" />
				</HasMany>
			</HasMany>,
		))

		await harness.update(() => {
			const third = columnCard(harness, thirdCardId)
			setValue(third.getEntity('cover'), 'url', 'created.png')
			third.getEntityList('comments').createNewEntity()
		})

		expect((await persist(harness)).sent.at(-1)).toEqual([{ id: thirdCardId }, {
			cover: { create: { url: 'created.png' } },
			comments: [{ alias: expect.any(String), create: { text: 'default' } }],
		}])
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

		expect((await persist(harness)).sent).toEqual([[{ id: secondCardId }, { label: 'second changed' }]])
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

		expect((await persist(harness)).sent).toEqual([[{ id: secondCardId }, { label: 'second changed' }]])
	})

	it('puts a server error on the field of the other row and reports it once', async () => {
		const harness = await mount(cardTree(
			<>
				{cardsWithLabel}
				<HasMany field="cards[label != 'x']">
					<Field field="label" />
				</HasMany>
			</>,
		))
		harness.server.failNextMutation({
			errorMessage: 'Refused',
			errors: [{ type: 'UniqueConstraintViolation', message: 'Duplicate', paths: [[{ field: 'label' }]] }],
		})
		await harness.update(() => setValue(columnCard(harness, secondCardId), 'label', 'second changed'))

		await expect(harness.persist()).rejects.toMatchObject({ type: 'invalidInput', errors: [{ code: 'UniqueConstraintViolation' }] })

		expect(columnCard(harness, secondCardId).getField('label').errors?.errors).toMatchObject([{ code: 'UniqueConstraintViolation' }])
		expect(cardOf(harness).getField('label').errors).toBeUndefined()
	})

	it('puts a server error on a field that only another list shows', async () => {
		const harness = await mount(cardTree(
			<>
				<HasMany field="cards">
					<Field field="note" />
				</HasMany>
				<HasMany field="cards[label != 'x']">
					<Field field="label" />
				</HasMany>
			</>,
		))
		harness.server.failNextMutation({
			errorMessage: 'Refused',
			errors: [{ type: 'UniqueConstraintViolation', message: 'Duplicate', paths: [[{ field: 'label' }]] }],
		})
		const second = () => cardOf(harness).getEntity('column').getEntityList("cards[label != 'x']").getChildEntityById(secondCardId)
		await harness.update(() => setValue(second(), 'label', 'second changed'))

		await expect(harness.persist()).rejects.toMatchObject({ type: 'invalidInput', errors: [{ code: 'UniqueConstraintViolation' }] })

		expect(second().getField('label').errors?.errors).toMatchObject([{ code: 'UniqueConstraintViolation' }])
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

		expect((await persist(harness)).sent).toEqual([
			[{ id: firstCardId }, { label: 'first changed' }],
			[{ id: secondCardId }, { label: 'second changed' }],
		])
	})

	it('sends another row even if the starting one moves to a different parent', async () => {
		const harness = await mount(
			<>
				{cardTree(cardsWithLabel)}
				<EntitySubTree entity={`Column(id = '${otherColumnId}')`} alias="otherColumn">{cardsWithLabel}</EntitySubTree>
			</>,
		)

		await harness.update(() => {
			setValue(columnCard(harness, secondCardId), 'label', 'second changed')
			harness.getEntity('otherColumn').getEntityList('cards').connectEntity(columnCard(harness, firstCardId))
		})

		expect((await persist(harness)).sent).toEqual([
			[{ id: otherColumnId }, { cards: [{ alias: expect.any(String), connect: { id: firstCardId } }] }],
			[{ id: secondCardId }, { label: 'second changed' }],
		])
	})

	it('does not write to a row that has taken the place of the changed one', async () => {
		const harness = await mount(
			<>
				{cardTree(
					<HasMany field="cards">
						<Field field="label" />
						<HasOne field="photo">
							<Field field="url" />
						</HasOne>
					</HasMany>,
				)}
				<EntitySubTree entity={`Photo(id = '${otherPhotoId}')`} alias="otherPhoto">
					<HasOne field="card">
						<Field field="label" />
					</HasOne>
				</EntitySubTree>
			</>,
		)

		await harness.update(() => {
			setValue(columnCard(harness, secondCardId).getEntity('photo'), 'url', 'second changed.jpg')
			harness.getEntity('otherPhoto').connectEntityAtField('card', columnCard(harness, secondCardId))
		})

		expect((await persist(harness)).sent).toEqual([
			[{ id: otherPhotoId }, { card: { connect: { id: secondCardId } } }],
			[{ id: secondPhotoId }, { url: 'second changed.jpg' }],
		])
	})

	it('does not disconnect a relation in favour of a new row that is created elsewhere', async () => {
		const harness = await mount(cardTree(
			<HasMany field="cards">
				<HasOne field="cover">
					<Field field="url" />
				</HasOne>
			</HasMany>,
		))

		await harness.update(() => setValue(columnCard(harness, thirdCardId).getEntity('cover'), 'url', 'shared.png'))
		await harness.update(() => {
			columnCard(harness, secondCardId).connectEntityAtField('cover', columnCard(harness, thirdCardId).getEntity('cover'))
		})

		const { sent } = await persist(harness)
		expect(sent).toEqual([[{ id: secondCardId }, { cover: { create: { url: 'shared.png' } } }]])
	})

	it('moves a nested row from one of the other rows to another', async () => {
		const harness = await mount(
			cardTree(
				<HasMany field="cards">
					<HasMany field="comments">
						<Field field="text" />
					</HasMany>
				</HasMany>,
			),
			[secondCard, thirdCard, firstCard].toReversed(),
		)

		await harness.update(() => {
			const from = columnCard(harness, secondCardId).getEntityList('comments')
			const comment = from.getChildEntityById(commentId)
			columnCard(harness, thirdCardId).getEntityList('comments').connectEntity(comment)
			from.disconnectEntity(comment)
		})

		expect((await persist(harness)).sent).toEqual([
			[{ id: thirdCardId }, { comments: [{ alias: expect.any(String), connect: { id: commentId } }] }],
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

		expect((await persist(harness)).sent).toEqual([[{ id: firstCardId }, { label: 'first changed' }]])
	})
})
