import { describe, expect, it } from 'bun:test'
import { PathFactory } from '../../../src/mapper/index.js'

describe('select path aliases', () => {
	it('keep engine-owned columns apart from field aliases after truncation', () => {
		const factory = new PathFactory()
		const name = 'p'.repeat(80)
		const internal = factory.create([]).forInternal('predicate').for(name).alias
		const field = factory.create([]).for(name).for(name).alias
		expect(internal.length).toBe(63)
		expect(field.length).toBe(63)
		expect(field).not.toBe(internal)
	})

	it('stay unique within the PostgreSQL byte limit for multi-byte names', () => {
		const factory = new PathFactory()
		const name = 'x' + 'é'.repeat(23)
		// 63 and 64 bytes untruncated: PostgreSQL would cut the second to the first
		const first = factory.create([]).forInternal('predicate').for(name).alias
		const second = factory.create([]).forInternal('predicate').for(name + 'x').alias
		const encoder = new TextEncoder()
		expect(encoder.encode(first).length).toBe(63)
		expect(encoder.encode(second).length).toBe(63)
		expect(second).not.toBe(first)
	})

	it('differ for a name that reads like a path of two others', () => {
		const root = new PathFactory().create([])
		const nested = root.for('author').for('company')
		const direct = root.for('author_company')
		expect(nested.alias).toBe('root_author_company')
		expect(direct.alias).not.toBe(nested.alias)
		expect(direct.for('name').alias).not.toBe(nested.for('name').alias)
		expect(root.for('author').for('company_name').alias).not.toBe(nested.for('name').alias)
	})

	it('are the same for the same path', () => {
		const root = new PathFactory().create([])
		const nested = root.for('author').for('company')
		const direct = root.for('author_company')
		expect(root.for('author_company').alias).toBe(direct.alias)
		expect(direct.for('name').back().alias).toBe(direct.alias)
		expect(root.for('author').for('company').alias).toBe(nested.alias)
	})

	it('differ also when they are too long', () => {
		const root = new PathFactory().create([])
		const [a, b] = ['a'.repeat(40), 'b'.repeat(40)]
		const nested = root.for(a).for(b).alias
		const direct = root.for(`${a}_${b}`).alias
		expect(nested.length).toBe(63)
		expect(direct.length).toBe(63)
		expect(direct).not.toBe(nested)
	})

	it('fit the limit with the index', () => {
		const root = new PathFactory().create([])
		// 62 bytes, the longest alias that is not cut
		const nested = root.for('a'.repeat(28)).for('b'.repeat(28)).alias
		const direct = root.for(`${'a'.repeat(28)}_${'b'.repeat(28)}`).alias
		expect(nested.length).toBe(62)
		expect(direct.length).toBeLessThanOrEqual(63)
		expect(direct).not.toBe(nested)
	})

	it('of an engine table differ from a field of the same name', () => {
		const root = new PathFactory().create([])
		const table = root.for('tags').forTable('junction_')
		expect(table.alias).toBe('root_tags_junction_')
		expect(root.for('tags').for('junction_').alias).not.toBe(table.alias)
	})
})
