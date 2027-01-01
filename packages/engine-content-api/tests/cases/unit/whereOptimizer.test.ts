import { Input } from '@contember/schema'
import { describe, it } from 'bun:test'
import { ConditionOptimizer } from '../../../src/mapper/select/optimizer/ConditionOptimizer'
import { SchemaDefinition as def } from '@contember/schema-definition'
import { WhereOptimizer } from '../../../src/mapper/select/optimizer/WhereOptimizer'
import { acceptFieldVisitor } from '@contember/schema-utils'
import { FIELD_GUARD_KEY, MASKED_CELL_KEY, READ_GUARD_KEY } from '../../../src/acl/PredicatesInjector'
import { assert } from '../../src/assert'

namespace TestModel {
	export class Author {
		name = def.stringColumn()
		isPublic = def.boolColumn().notNull()
		image = def.manyHasOne(Image, 'authors')
		articles = def.oneHasMany(Article, 'author')
	}

	export class Article {
		title = def.stringColumn()
		isPublic = def.boolColumn().notNull()
		image = def.manyHasOne(Image, 'articles')
		author = def.manyHasOne(Author, 'articles')
	}

	export class Image {
		url = def.stringColumn().notNull()

		articles = def.oneHasMany(Article, 'image')
		authors = def.oneHasMany(Author, 'image')
	}
}

describe('where optimized', () => {
	const conditionOptimizer = new ConditionOptimizer()
	const model = def.createModel(TestModel)
	const whereOptimizer = new WhereOptimizer(model, conditionOptimizer)

	it('keeps asking for a related row in an alternative', () => {
		assert.deepStrictEqual(
			whereOptimizer.optimize({
				or: [
					{
						authors: { isPublic: { eq: true } },
					},
					{
						articles: { isPublic: { always: true } },
					},
				],
			}, model.entities.Image),
			{
				or: [
					{ authors: { isPublic: { eq: true } } },
					{ articles: { id: { isNull: false } } },
				],
			},
		)
	})

	it('keep condition', () => {
		assert.deepStrictEqual(
			whereOptimizer.optimize({
				or: [
					{
						authors: { isPublic: { eq: true } },
					},
				],
			}, model.entities.Image),
			{
				authors: { isPublic: { eq: true } },
			},
		)
	})

	it('do not swap AND and a field', () => {
		assert.deepStrictEqual(
			whereOptimizer.optimize({
				authors: {
					and: [
						{ isPublic: { eq: true } },
						{ name: { eq: 'bar' } },
					],
				},
			}, model.entities.Image),
			{
				authors: {
					and: [
						{ isPublic: { eq: true } },
						{ name: { eq: 'bar' } },
					],
				},
			},
		)
	})

	it('keep never', () => {
		assert.deepStrictEqual(
			whereOptimizer.optimize({
				and: [
					{
						or: [
							{ url: { never: true } },
							{ url: { never: true } },
						],
					},
				],
			}, model.entities.Image),
			{
				id: { never: true },
			},
		)
	})

	const A = { name: { eq: 'A' } }
	const B = { name: { eq: 'B' } }
	const C = { name: { eq: 'C' } }
	const D = { name: { eq: 'D' } }
	const E = { name: { eq: 'E' } }

	it('minimize: A || (A && B) => A', () => {
		assert.deepStrictEqual(
			whereOptimizer.optimize({
				or: [
					A,
					{ and: [A, B] },
				],
			}, model.entities.Author),
			A,
		)
	})

	it('minimize: (A && B) || A => A', () => {
		assert.deepStrictEqual(
			whereOptimizer.optimize({
				or: [
					{ and: [A, B] },
					A,
				],
			}, model.entities.Author),
			A,
		)
	})

	it('minimize: A && (A || B) => A', () => {
		assert.deepStrictEqual(
			whereOptimizer.optimize({
				and: [
					A,
					{ or: [A, B] },
				],
			}, model.entities.Author),
			A,
		)
	})

	it('minimize: (A || B) && A => A', () => {
		assert.deepStrictEqual(
			whereOptimizer.optimize({
				and: [
					{ or: [A, B] },
					A,
				],
			}, model.entities.Author),
			A,
		)
	})

	it('not minimize: A && (!A || B), a NULL A makes it NULL, not FALSE', () => {
		const where = { and: [A, { or: [{ not: A }, B] }] }
		assert.deepStrictEqual(whereOptimizer.optimize(where, model.entities.Author), where)
	})

	it('not minimize: A || (!A && B), a NULL A makes it NULL, not B', () => {
		const where = { or: [A, { and: [{ not: A }, B] }] }
		assert.deepStrictEqual(whereOptimizer.optimize(where, model.entities.Author), where)
	})

	it('not minimize: A || !A, a NULL A makes it NULL', () => {
		const where = { or: [A, { not: A }] }
		assert.deepStrictEqual(whereOptimizer.optimize(where, model.entities.Author), where)
	})

	it('not minimize: A && !A, a NULL A makes it NULL', () => {
		const where = { and: [A, { not: A }] }
		assert.deepStrictEqual(whereOptimizer.optimize(where, model.entities.Author), where)
	})

	it('minimize: !A && !A => !A', () => {
		assert.deepStrictEqual(
			whereOptimizer.optimize({
				and: [
					{ not: A },
					{ not: A },
				],
			}, model.entities.Author),
			{ not: A },
		)
	})

	it('not minimize: (A && B) || (A && C)', () => {
		assert.deepStrictEqual(
			whereOptimizer.optimize({
				or: [
					{ and: [A, B] },
					{ and: [A, C] },
				],
			}, model.entities.Author),
			{
				or: [
					{ and: [A, B] },
					{ and: [A, C] },
				],
			},
		)
	})

	it('minimize: (A || B) && (A || B || C) => A || B', () => {
		assert.deepStrictEqual(
			whereOptimizer.optimize({
				and: [
					{
						or: [A, B],
					},
					{
						or: [A, B, C],
					},
				],
			}, model.entities.Author),
			{ or: [A, B] },
		)
	})

	it('not minimize: (A || B) && (A || C)', () => {
		assert.deepStrictEqual(
			whereOptimizer.optimize({
				and: [
					{
						or: [A, B],
					},
					{
						or: [A, C],
					},
				],
			}, model.entities.Author),
			{ and: [{ or: [A, B] }, { or: [A, C] }] },
		)
	})

	it('minimize: (A && B) || (A && B && C) => A && B', () => {
		assert.deepStrictEqual(
			whereOptimizer.optimize({
				or: [
					{
						and: [A, B],
					},
					{
						and: [A, B, C],
					},
				],
			}, model.entities.Author),
			{ and: [A, B] },
		)
	})

	it('minimize: (A && B) || (A && B) || (A && B) => A && B', () => {
		assert.deepStrictEqual(
			whereOptimizer.optimize({
				or: [
					{
						and: [A, B],
					},
					{
						and: [A, B],
					},
					{
						and: [A, B],
					},
				],
			}, model.entities.Author),
			{ and: [A, B] },
		)
	})

	it('minimize: (a && b) || (a && b && c) || (a && c) => (a && b) || (a && c)', () => {
		assert.deepStrictEqual(
			whereOptimizer.optimize({
				or: [
					{
						and: [A, B],
					},
					{
						and: [A, B, C],
					},
					{
						and: [A, C],
					},
				],
			}, model.entities.Author),
			{
				or: [
					{
						and: [A, B],
					},
					{
						and: [A, C],
					},
				],
			},
		)
	})

	it('minimize: (a && b) || (c && (d || (a && b && e))) => (a && b) || (c && d)', () => {
		assert.deepStrictEqual(
			whereOptimizer.optimize({
				or: [
					{
						and: [A, B],
					},
					{
						and: [C, { or: [D, { and: [A, B, E] }] }],
					},
				],
			}, model.entities.Author),
			{ or: [{ and: [A, B] }, { and: [C, D] }] },
		)
	})

	it('minimize: (a || b) && (c || (d && (a || b || e))) => (A || B) && (C || D)', () => {
		assert.deepStrictEqual(
			whereOptimizer.optimize({
				and: [
					{
						or: [A, B],
					},
					{
						or: [C, { and: [D, { or: [A, B, E] }] }],
					},
				],
			}, model.entities.Author),
			{ and: [{ or: [A, B] }, { or: [C, D] }] },
		)
	})

	it('an evaluated AND does not prove an AND with one more operand', () => {
		const where = { and: [A, B, { image: { url: { eq: 'a' } } }] }
		assert.deepStrictEqual(whereOptimizer.optimize(where, model.entities.Author, { evaluatedPredicates: [{ and: [A, B] }] }), where)
	})

	describe('an empty condition, which compiles to no SQL', () => {
		const empty = [{ name: {} }, { not: { name: {} } }, { image: { url: {} } }]

		it('does not prove the same condition in a sibling', () => {
			for (const it of empty) {
				const where = { and: [it, { or: [it, A] }] }
				assert.deepStrictEqual(whereOptimizer.optimize(where, model.entities.Author), where)
			}
		})

		it('does not prove the same condition as an evaluated predicate', () => {
			for (const it of empty) {
				const where = { or: [it, A] }
				assert.deepStrictEqual(whereOptimizer.optimize(where, model.entities.Author, { evaluatedPredicates: [it] }), where)
			}
		})

		it('does not disprove a branch that needs the same condition', () => {
			for (const it of [...empty, { image: { [READ_GUARD_KEY]: { url: { eq: 'a' } } } }, { image: { [FIELD_GUARD_KEY]: A } }]) {
				const where = { or: [it, { and: [it, A] }] }
				assert.deepStrictEqual(whereOptimizer.optimize(where, model.entities.Author), where)
			}
		})

		it('does not replace the proved part of a NOT', () => {
			for (const it of empty) {
				const where = { not: { and: [A, it] } }
				assert.deepStrictEqual(whereOptimizer.optimize(where, model.entities.Author, { evaluatedPredicates: [A] }), where)
				const guarded = { and: [A, { [MASKED_CELL_KEY]: [{ guard: where, where: B }] }] }
				assert.deepStrictEqual(whereOptimizer.optimize(guarded, model.entities.Author), guarded)
			}
		})

		it('is not all that is left of a NOT around a constant', () => {
			for (const it of empty) {
				const where = { not: { and: [{ isPublic: { always: true } }, it] } }
				assert.deepStrictEqual(
					whereOptimizer.optimize(where, model.entities.Author),
					{ not: { and: [{ id: { always: true } }, it] } },
				)
			}
		})

		it('does not keep the other parts of a NOT unoptimized', () => {
			assert.deepStrictEqual(
				whereOptimizer.optimize({ not: { name: { gte: 'A', lte: 'B' }, articles: {} } }, model.entities.Author),
				{ not: { and: [{ name: { and: [{ gte: 'A' }, { lte: 'B' }] } }, { articles: {} }] } },
			)
		})

		it('does not replace the disproved part of an OR', () => {
			for (const it of empty) {
				const where = { or: [{ not: A }, it] }
				assert.deepStrictEqual(whereOptimizer.optimize(where, model.entities.Author, { evaluatedPredicates: [A] }), where)
				const guarded = { and: [A, { [MASKED_CELL_KEY]: [{ guard: where, where: B }] }] }
				assert.deepStrictEqual(whereOptimizer.optimize(guarded, model.entities.Author), guarded)
			}
		})
	})

	describe('remove id predicates', () => {
		it('remove ID predicate when traversing from a relation - always', () => {
			const relationPath = [acceptFieldVisitor(model, 'Image', 'authors', {
				visitColumn: () => {
					throw new Error()
				},
				visitRelation: context => context,
			})]
			assert.deepStrictEqual(
				whereOptimizer.optimize(
					{
						image: { id: { isNull: false } },
					},
					model.entities.Author,
					{ relationPath },
				),
				{
					id: { always: true },
				},
			)
		})

		it('remove ID predicate when traversing from a relation - never', () => {
			assert.deepStrictEqual(
				whereOptimizer.optimize(
					{
						image: { id: { isNull: true } },
					},
					model.entities.Author,
					{
						relationPath: [acceptFieldVisitor(model, 'Image', 'authors', {
							visitColumn: () => {
								throw new Error()
							},
							visitRelation: context => context,
						})],
					},
				),
				{
					id: { never: true },
				},
			)
		})

		it('reduces an ID predicate of the way back to the existence of the related row', () => {
			assert.deepStrictEqual(
				whereOptimizer.optimize({
					authors: { image: { id: { isNull: false } } },
				}, model.entities.Image),
				{
					authors: { id: { isNull: false } },
				},
			)
		})

		it('do not remove ID predicate when traversing from a has-many relation', () => {
			const relationPath = [acceptFieldVisitor(model, 'Author', 'image', {
				visitColumn: () => {
					throw new Error()
				},
				visitRelation: context => context,
			})]
			assert.deepStrictEqual(
				whereOptimizer.optimize(
					{
						authors: { id: { isNull: false } },
					},
					model.entities.Image,
					{ relationPath },
				),
				{
					authors: { id: { isNull: false } },
				},
			)
		})

		it('do not remove ID predicate when traversing from a nested has-many relation', () => {
			const relationPath = [
				acceptFieldVisitor(model, 'Author', 'articles', {
					visitColumn: () => {
						throw new Error()
					},
					visitRelation: context => context,
				}),
				acceptFieldVisitor(model, 'Article', 'image', {
					visitColumn: () => {
						throw new Error()
					},
					visitRelation: context => context,
				}),
			]
			assert.deepStrictEqual(
				whereOptimizer.optimize(
					{
						articles: { author: { id: { isNull: false } } },
					},
					model.entities.Image,
					{ relationPath },
				),
				{
					articles: { author: { id: { isNull: false } } },
				},
			)
		})

		it('do not remove ID predicate when traversing in where over has-many relation', () => {
			assert.deepStrictEqual(
				whereOptimizer.optimize({
					image: { authors: { id: { isNull: false } } },
				}, model.entities.Author),
				{
					image: { authors: { id: { isNull: false } } },
				},
			)
		})

		it('do not remove ID predicate when traversing in where over has-many relation - nested', () => {
			assert.deepStrictEqual(
				whereOptimizer.optimize({
					image: { authors: { image: { id: { isNull: false } } } },
				}, model.entities.Author),
				{
					image: { authors: { image: { id: { isNull: false } } } },
				},
			)
		})
	})

	it('reduces a way back to the existence of the row in between', () => {
		const optimize = (where: Input.OptionalWhere, entity: string) => whereOptimizer.optimize(where, model.entities[entity])
		const exists = { id: { isNull: false } }

		// back to the same row, or to a list with that row in it
		assert.deepStrictEqual(optimize({ articles: { image: { articles: { author: exists } } } }, 'Author'), {
			articles: { image: { articles: { author: exists } } },
		})
		assert.deepStrictEqual(optimize({ image: { authors: { not: { id: { in: [] } } } } }, 'Author'), { image: exists })
		assert.deepStrictEqual(optimize({ articles: { author: { id: { isNull: true } } } }, 'Author'), { id: { never: true } })
		// the way back leads to other articles, which may have no image
		assert.deepStrictEqual(
			optimize({ articles: { author: { articles: { image: exists } } } }, 'Image'),
			{ articles: { author: { articles: { image: exists } } } },
		)
		assert.deepStrictEqual(
			optimize({ image: { authors: { ...exists, [READ_GUARD_KEY]: { isPublic: { eq: true } } } } }, 'Author'),
			{ image: { authors: { ...exists, [READ_GUARD_KEY]: { isPublic: { eq: true } } } } },
		)
	})

	it('never asks a list for a missing row on the way back', () => {
		const optimize = (where: Input.OptionalWhere) => whereOptimizer.optimize(where, model.entities.Author)
		const toImage = (isNull: boolean) => ({ image: { id: { isNull } } })

		// deeper than the first relation, where the way back is not decided
		assert.deepStrictEqual(optimize({ image: { articles: { not: toImage(false) } } }), { image: { articles: { not: toImage(false) } } })
		assert.deepStrictEqual(optimize({ image: { articles: toImage(true) } }), { image: { articles: toImage(true) } })
	})

	it('decides only a way back to the row in a read guard, not a rule that asks whether the row exists', () => {
		const optimize = (guard: Input.OptionalWhere) =>
			whereOptimizer.optimize({ author: { name: { isNull: true }, [READ_GUARD_KEY]: guard } }, model.entities.Article)
		const isPublic = { isPublic: { eq: true } }
		const exists = { id: { isNull: false } }

		assert.deepStrictEqual(optimize({ or: [{ articles: { not: { id: { in: [] } } } }, isPublic] }), { author: { name: { isNull: true } } })
		assert.deepStrictEqual(optimize(exists), { author: { name: { isNull: true }, [READ_GUARD_KEY]: exists } })
	})

	it('keeps asking for a related row when the condition on it always holds', () => {
		const optimize = (where: Input.OptionalWhere) => whereOptimizer.optimize(where, model.entities.Author)
		const hasArticle = { articles: { id: { isNull: false } } }

		assert.deepStrictEqual(optimize({ articles: { not: { id: { in: [] } } } }), hasArticle)
		assert.deepStrictEqual(optimize({ articles: { author: { id: { isNull: false } } } }), hasArticle)
		assert.deepStrictEqual(optimize({ not: { articles: { not: { id: { in: [] } } } } }), { not: hasArticle })
		assert.deepStrictEqual(optimize({ articles: { id: { never: true } } }), { id: { never: true } })
		assert.deepStrictEqual(
			optimize({ articles: { not: { id: { in: [] } }, [READ_GUARD_KEY]: { isPublic: { eq: true } } } }),
			{ articles: { id: { isNull: false }, [READ_GUARD_KEY]: { isPublic: { eq: true } } } },
		)
	})
})
