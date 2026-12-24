import { VariableInjector } from '../../../src/acl'
import { SchemaBuilder } from '@contember/schema-definition'
import { Acl, Model } from '@contember/schema'
import { describe, it } from 'bun:test'
import { assert } from '../../src/assert'

describe('Variable injector', () => {
	it('injects variable', () => {
		const schema = new SchemaBuilder()
			.enum('locale', ['cs', 'en'])
			.entity('PostLocale', e =>
				e
					.column('locale', c => c.type(Model.ColumnType.Enum, { enumName: 'locale' }))
					.column('foo', c => c.type(Model.ColumnType.String))
					.column('public', c => c.type(Model.ColumnType.Bool))
					.manyHasOne('post', r => r.target('Post', e => e.manyHasOne('site', r => r.target('Site', e => e)))))
			.buildSchema()

		const ids = ['91528a5c-839b-4114-9952-d661914a607f', '1e2f3937-a0b1-4105-8aae-6da8ac9fc146']
		const injector = new VariableInjector(schema, {
			site: { in: ids },
			locale: { eq: 'cs' },
		})
		const result = injector.inject(schema.entities['PostLocale'], {
			or: [
				{
					public: { eq: true },
				},
				{
					and: [
						{
							post: {
								site: 'site',
							},
						},
						{
							locale: 'locale',
						},
						{
							foo: 'bar',
						},
					],
				},
			],
		})

		assert.deepStrictEqual(result, {
			or: [
				{
					public: { eq: true },
				},
				{
					and: [
						{
							post: {
								site: { id: { in: ids } },
							},
						},
						{
							locale: { eq: 'cs' },
						},
						{
							foo: { never: true },
						},
					],
				},
			],
		})
	})

	it('narrows the rule when a variable has no value, on either side of a not', () => {
		const schema = new SchemaBuilder()
			.entity('Post', e => e.column('status').manyHasOne('author', r => r.target('Author', e => e.column('name'))))
			.buildSchema()
		const injector = new VariableInjector(schema, { empty: { in: [] } })
		const inject = (where: Acl.PredicateDefinition) => injector.inject(schema.entities.Post, where)

		assert.deepStrictEqual(inject({ status: 'missing' }), { status: { never: true } })
		assert.deepStrictEqual(inject({ not: { status: 'missing' } }), { not: { status: { always: true } } })
		assert.deepStrictEqual(inject({ not: { author: { id: 'missing' } } }), { not: { author: { id: { always: true } } } })
		assert.deepStrictEqual(inject({ not: { author: 'missing' } }), { not: { author: { id: { always: true } } } })
		assert.deepStrictEqual(inject({ author: { not: { name: 'missing' } } }), { author: { not: { name: { always: true } } } })
		assert.deepStrictEqual(inject({ not: { author: { not: { name: 'missing' } } } }), { not: { author: { not: { name: { never: true } } } } })
		assert.deepStrictEqual(inject({ not: { status: 'empty' } }), { not: { status: { in: [] } } })
	})
})
