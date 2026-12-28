import { afterEach, expect, it, spyOn } from 'bun:test'
import { EntityAccessor, MutationGenerator, TreeStore } from '@contember/binding-legacy'
import { c, createSchema } from '@contember/schema-definition'
import { ReactNode } from 'react'
import { Component, EntityListSubTree, EntitySubTree, Field, HasMany, HasOne } from '../../../../src/index.js'
import { convertModelToAdminSchema } from '../../../lib/convertModelToAdminSchema.js'
import { BindingHarness, createBindingHarness, EntityFixture } from '../../../lib/harness/index.js'

/*
 * Random edits of random trees in which rows are read through several paths and are nested in their own relations. After each
 * step, whatever is kept on a row has to match the paths that are really there.
 *
 * To search further: SHARED_ROWS_SEED=5000 SHARED_ROWS_RUNS=2000 bun test … --timeout 600000
 */
const firstSeed = Number(process.env.SHARED_ROWS_SEED ?? 1)
const runsCount = Number(process.env.SHARED_ROWS_RUNS ?? 60)
const stepsCount = 25
// The random steps don't care whether the paths are compatible, or whether an initializer has the field that it sets.
const expectedErrors = ['incompatible with entities found', 'has not been registered during the static rendering process']

namespace Model {
	export class Author {
		name = c.stringColumn()
		articles = c.oneHasMany(Article, 'author')
	}

	export class Article {
		title = c.stringColumn()
		note = c.stringColumn()
		author = c.manyHasOne(Author, 'articles')
		cover = c.manyHasOne(Image)
		tags = c.oneHasMany(Tag, 'article')
	}

	export class Image {
		url = c.stringColumn()
		alt = c.stringColumn()
		thumbnail = c.manyHasOne(Image)
	}

	export class Tag {
		label = c.stringColumn()
		note = c.stringColumn()
		article = c.manyHasOne(Article, 'tags')
		image = c.manyHasOne(Image)
	}
}

const schema = convertModelToAdminSchema(createSchema(Model).model)

type EntityName = 'Author' | 'Article' | 'Image' | 'Tag'
type Shape = { fields: string[]; hasOne: [string, EntityName][]; hasMany: [string, EntityName][] }
const shapes: Record<EntityName, Shape> = {
	Author: { fields: ['name'], hasOne: [], hasMany: [['articles', 'Article']] },
	Article: { fields: ['title', 'note'], hasOne: [['author', 'Author'], ['cover', 'Image']], hasMany: [['tags', 'Tag']] },
	Image: { fields: ['url', 'alt'], hasOne: [['thumbnail', 'Image']], hasMany: [] },
	Tag: { fields: ['label', 'note'], hasOne: [['article', 'Article'], ['image', 'Image']], hasMany: [] },
}
const isEntityName = (name: string): name is EntityName => name in shapes

const janeId = 'aaaaaaaa-0000-0000-0000-000000000001'
const articleId = 'bbbbbbbb-0000-0000-0000-000000000001'
const coverId = 'cccccccc-0000-0000-0000-000000000001'
const thumbnailId = 'cccccccc-0000-0000-0000-000000000002'
const otherImageId = 'cccccccc-0000-0000-0000-000000000003'
const tagId = 'dddddddd-0000-0000-0000-000000000001'
const otherTagId = 'dddddddd-0000-0000-0000-000000000002'

const thumbnail: EntityFixture = { id: thumbnailId, url: 'thumbnail.png', alt: null, thumbnail: null }
const cover: EntityFixture = { id: coverId, url: 'cover.png', alt: null, thumbnail }
const otherImage: EntityFixture = { id: otherImageId, url: 'other.png', alt: null, thumbnail: null }
const jane: EntityFixture = { id: janeId, name: 'Jane' }
const article: EntityFixture = { id: articleId, title: 'Hello', note: null, author: jane, cover }
const tag: EntityFixture = { id: tagId, label: 'news', note: null, article, image: thumbnail }
const otherTag: EntityFixture = { id: otherTagId, label: 'sport', note: null, article, image: cover }
// The rows refer to one another.
jane.articles = [article]
article.tags = [tag, otherTag]

const roots: { alias: string; entityName: EntityName; id?: string; data: EntityFixture | EntityFixture[] }[] = [
	{ alias: 'article', entityName: 'Article', id: articleId, data: article },
	{ alias: 'author', entityName: 'Author', id: janeId, data: jane },
	{ alias: 'cover', entityName: 'Image', id: coverId, data: cover },
	{ alias: 'otherImage', entityName: 'Image', id: otherImageId, data: otherImage },
	{ alias: 'tag', entityName: 'Tag', id: tagId, data: tag },
	{ alias: 'tags', entityName: 'Tag', data: [tag, otherTag] },
	{ alias: 'images', entityName: 'Image', data: [cover, thumbnail, otherImage] },
]

/** Declares its children in the static render, but never asks for their data. */
const Unrendered = Component<{ children?: ReactNode }>(() => null, ({ children }) => <>{children}</>)

type Realm = Parameters<TreeStore['disposeOfRealm']>[0]
type InitializedRealm = Extract<Realm, { type: 'entityRealm' }>
type RealmChild = InitializedRealm['children'] extends Map<string, infer Child> ? Child : never
type State = ReturnType<TreeStore['getSubTreeState']> | RealmChild

const createRandom = (seed: number) => {
	let state = seed
	const next = () => {
		state = (state + 0x6D2B79F5) | 0
		let hash = Math.imul(state ^ (state >>> 15), 1 | state)
		hash = (hash + Math.imul(hash ^ (hash >>> 7), 61 | hash)) ^ hash
		return ((hash ^ (hash >>> 14)) >>> 0) / 4294967296
	}
	return {
		chance: (probability: number) => next() < probability,
		pick: <Item,>(items: readonly Item[]): Item | undefined => items[Math.floor(next() * items.length)],
	}
}
type Random = ReturnType<typeof createRandom>

const createFields = (random: Random, entityName: EntityName, depth: number): ReactNode => {
	const { fields, hasOne, hasMany } = shapes[entityName]
	const maybeUnrendered = (key: string, node: ReactNode) => random.chance(0.5) ? node : <Unrendered key={key}>{node}</Unrendered>
	return (
		<>
			<Field field="id" />
			{fields.filter(() => random.chance(0.7)).map(field => <Field key={field} field={field} />)}
			{hasOne.filter(() => depth > 0 && random.chance(0.6)).map(([field, target]) =>
				maybeUnrendered(field, <HasOne key={field} field={field}>{createFields(random, target, depth - 1)}</HasOne>)
			)}
			{hasMany.filter(() => depth > 0 && random.chance(0.7)).map(([field, target]) =>
				maybeUnrendered(field, <HasMany key={field} field={field}>{createFields(random, target, depth - 1)}</HasMany>)
			)}
		</>
	)
}

const createRoot = (random: Random, { alias, entityName, id }: typeof roots[number], depth: number): ReactNode => {
	const fields = createFields(random, entityName, depth)
	const node = id === undefined
		? <EntityListSubTree key={alias} entities={entityName} alias={alias}>{fields}</EntityListSubTree>
		: <EntitySubTree key={alias} entity={`${entityName}(id = '${id}')`} alias={alias}>{fields}</EntitySubTree>
	return random.chance(0.6) ? node : <Unrendered key={alias}>{node}</Unrendered>
}

const getReachableRealms = ({ subTreeStatesByRoot }: TreeStore): Set<Realm> => {
	const realms = new Set<Realm>()
	const visit = (state: State) => {
		if (state.type === 'entityRealm' || state.type === 'entityRealmStub') {
			realms.add(state)
		}
		if (state.type === 'entityRealm' || state.type === 'entityList') {
			for (const child of state.children.values()) {
				visit(child)
			}
		}
	}
	for (const rootStates of subTreeStatesByRoot.values()) {
		for (const rootState of rootStates.values()) {
			visit(rootState)
		}
	}
	return realms
}

const isInitialized = (realm: Realm): realm is InitializedRealm => realm.type === 'entityRealm'

/** Returns what is wrong, if anything. */
const findInconsistency = (treeStore: TreeStore): string | undefined => {
	const reachable = getReachableRealms(treeStore)
	for (const realm of reachable) {
		if (realm.entity.realms.get(realm.realmKey) !== realm) {
			return `a realm of ${realm.entity.entityName} is in the tree but its row does not know about it`
		}
	}
	for (const { entityName, realms, changedFields } of treeStore.entityStore.values()) {
		const changedPlaceholders = new Set<string>()
		for (const realm of realms.values()) {
			if (!reachable.has(realm)) {
				return `a realm of ${entityName} is not in the tree but its row still knows about it`
			}
			for (const [placeholder, child] of isInitialized(realm) ? realm.children : []) {
				if (child.type !== 'field' || !child.hasUnpersistedChanges) {
					continue
				}
				changedPlaceholders.add(placeholder)
				if (changedFields.get(placeholder)?.value !== child.value) {
					return `the value entered in ${entityName}.${placeholder} is not kept`
				}
			}
		}
		for (const placeholder of changedFields.keys()) {
			if (!changedPlaceholders.has(placeholder)) {
				return `the value kept for ${entityName}.${placeholder} is not in any of the paths`
			}
		}
	}
	return undefined
}

/** Returns a description of the step, or undefined if there was nothing to do. */
const performStep = (random: Random, { treeStore }: BindingHarness): string | undefined => {
	const realms = Array.from(getReachableRealms(treeStore))
	const realm = random.pick(realms.filter(isInitialized))
	if (realm === undefined || !isEntityName(realm.entity.entityName)) {
		return undefined
	}
	const { entityName } = realm.entity
	const { fields, hasOne } = shapes[entityName]
	const children = Array.from(realm.children.values())
	const target = random.pick(children.filter(it => it.type === 'entityRealm' || it.type === 'entityRealmStub'))
	const list = random.pick(children.filter(it => it.type === 'entityList'))
	const targetMarker = target?.blueprint.type === 'hasOne' ? target.blueprint.marker : undefined
	const relation = targetMarker?.parameters.field
	const targetName = hasOne.find(([name]) => name === relation)?.[1]
	const createInitializer = (markers: ReadonlyMap<string, unknown> | undefined) => {
		const field = random.pick(Array.from(markers?.keys() ?? []).filter(it => ['name', 'title', 'url', 'label'].includes(it)))
		return field !== undefined && random.chance(0.5)
			? (getEntity: EntityAccessor.GetEntityAccessor) => getEntity().getField(field).updateValue('new')
			: undefined
	}

	switch (random.pick(['edit', 'edit', 'edit', 'materialize', 'disconnect', 'connect', 'delete', 'remove', 'create', 'add'])) {
		case 'edit': {
			const field = random.pick(children.filter(it => it.type === 'field').filter(it => fields.includes(it.placeholderName)))
			const value = random.pick(['first', 'second', null, field?.persistedValue ?? null])
			field?.getAccessor().updateValue(value ?? null)
			return field && `${entityName}.${field.placeholderName} = ${value}`
		}
		case 'materialize': {
			const stub = random.pick(realms.filter(it => it.type === 'entityRealmStub'))
			stub?.getAccessor()
			return stub && `materialize ${stub.entity.entityName}`
		}
		case 'disconnect': {
			if (relation === undefined) {
				return undefined
			}
			realm.getAccessor().disconnectEntityAtField(relation, createInitializer(targetMarker?.fields.markers))
			return `${entityName}: disconnect ${relation}`
		}
		case 'connect': {
			const other = random.pick(realms.filter(it => it.entity.entityName === targetName && it.entity !== target?.entity))
			if (relation === undefined || other === undefined) {
				return undefined
			}
			realm.getAccessor().connectEntityAtField(relation, other.getAccessor())
			return `${entityName}: connect ${relation}`
		}
		case 'delete': {
			realm.getAccessor().deleteEntity()
			return `delete ${entityName}`
		}
		case 'remove': {
			if (realm.blueprint.type !== 'listEntity') {
				return undefined
			}
			realm.blueprint.parent.getAccessor().disconnectEntity(realm.getAccessor())
			return `remove ${entityName} from a list`
		}
		case 'create': {
			if (list === undefined) {
				return undefined
			}
			list.getAccessor().createNewEntity(createInitializer(list.blueprint.marker.fields.markers))
			return `create ${list.entityName} in a list`
		}
		case 'add': {
			const other = random.pick(realms.filter(it => it.entity.entityName === list?.entityName && !list.children.has(it.entity.id.value)))
			if (list === undefined || other === undefined) {
				return undefined
			}
			list.getAccessor().connectEntity(other.getAccessor())
			return `add ${list.entityName} to a list`
		}
	}
	return undefined
}

let harness: BindingHarness | undefined

afterEach(() => {
	harness?.unmount()
	harness = undefined
})

it(`keeps the rows consistent, seeds ${firstSeed} to ${firstSeed + runsCount - 1}`, async () => {
	// The fake API answers with a mutation generated anew, but generating one may initialize more of the tree. Give it the one really sent.
	const generate = MutationGenerator.getPersistMutation.bind(MutationGenerator)
	let sentMutation: ReturnType<typeof generate> | undefined
	const generatorSpy = spyOn(MutationGenerator, 'getPersistMutation').mockImplementation((...args) => {
		const result = sentMutation ?? generate(...args)
		sentMutation = sentMutation === undefined && result.operations.length > 0 ? result : undefined
		return result
	})
	const unexpected: string[] = []

	for (let seed = firstSeed; seed < firstSeed + runsCount && unexpected.length === 0; seed++) {
		const random = createRandom(seed)
		const chosenRoots = roots.filter(() => random.chance(0.5))
		const h = harness = await createBindingHarness({
			schema,
			data: Object.fromEntries(roots.map(({ alias, data }) => [alias, data])),
			node: <>{(chosenRoots.length > 0 ? chosenRoots : roots).map(it => createRoot(random, it, random.pick([1, 2, 3]) ?? 1))}</>,
		})
		const log: string[] = []

		for (let step = 0; step < stepsCount && unexpected.length === 0; step++) {
			const kind = random.pick(['step', 'step', 'step', 'step', 'step', 'batch', 'persist', 'extend'])
			try {
				if (kind === 'persist') {
					sentMutation = undefined
					log.push('persist')
					await h.persist()
				} else if (kind === 'extend') {
					const root = random.pick(roots.filter(it => it.id !== undefined))
					if (root !== undefined) {
						const alias = `late${step}`
						log.push(`extend ${root.alias}`)
						await h.extendWithEntity(alias, createRoot(random, { ...root, alias }, 2), { [alias]: root.data })
					}
				} else {
					await h.update(() => {
						for (let i = 0; i < (kind === 'batch' ? 4 : 1); i++) {
							log.push(performStep(random, h) ?? '-')
						}
					})
				}
			} catch (e) {
				const message = e instanceof Error ? e.message : JSON.stringify(e)
				log.push(`threw ${message}`)
				if (!expectedErrors.some(it => message.includes(it))) {
					unexpected.push(`seed ${seed}: threw\n${log.join('\n')}`)
				}
			}
			const inconsistency = findInconsistency(h.treeStore)
			if (inconsistency !== undefined) {
				unexpected.push(`seed ${seed}: ${inconsistency}\n${log.join('\n')}`)
			}
		}
		h.unmount()
		harness = undefined
	}
	generatorSpy.mockRestore()
	expect(unexpected).toEqual([])
})
