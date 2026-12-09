import { describe, expect, test } from 'bun:test'
import { c, createSchema } from '@contember/schema-definition'
import { Schema } from '@contember/schema'
import {
	MigrationDescriber,
	ModificationHandlerFactory,
	removeUniqueConstraintModification,
	SchemaUpdateError,
	VERSION_LATEST,
} from '../../../src/index.js'
import { removeIndexModification } from '../../../src/modifications/indexes/index.js'
import { Migration } from '../../../src/Migration.js'

namespace Model {
	@c.Unique({ fields: ['email'] })
	@c.Index({ fields: ['name'] })
	export class Author {
		email = c.stringColumn()
		name = c.stringColumn()
	}
}

const definedSchema = createSchema(Model)
const author = definedSchema.model.entities.Author
// The definition API names neither; a name only comes from a schema built by older migrations.
const schema: Schema = {
	...definedSchema,
	model: {
		...definedSchema.model,
		entities: {
			...definedSchema.model.entities,
			Author: {
				...author,
				unique: author.unique.map(it => ({ ...it, name: 'author_email' })),
				indexes: author.indexes.map(it => ({ ...it, name: 'author_name' })),
			},
		},
	},
}
const describer = new MigrationDescriber(new ModificationHandlerFactory(ModificationHandlerFactory.defaultFactoryMap))

const describe_ = (modification: Migration.Modification) => () =>
	describer.describeModification(schema, modification, { formatVersion: VERSION_LATEST })

describe('removing a constraint or index the schema does not have', () => {
	const cases: [string, Migration.Modification, string][] = [
		[
			'unique constraint by name',
			removeUniqueConstraintModification.createModification({ entityName: 'Author', constraintName: 'author_title' }),
			'Unique constraint named "author_title" not found on entity Author',
		],
		[
			'unique constraint by fields',
			removeUniqueConstraintModification.createModification({ entityName: 'Author', fields: ['name'] }),
			'Unique constraint on fields (name) not found on entity Author',
		],
		[
			'unique constraint on an unknown entity',
			removeUniqueConstraintModification.createModification({ entityName: 'Book', constraintName: 'author_email' }),
			'Entity Book not found',
		],
		[
			'unique constraint by fields on an unknown entity',
			removeUniqueConstraintModification.createModification({ entityName: 'Book', fields: ['email'] }),
			'Entity Book not found',
		],
		[
			'index by name',
			removeIndexModification.createModification({ entityName: 'Author', indexName: 'author_title' }),
			'Index named "author_title" not found on entity Author',
		],
		[
			'index on an unknown entity',
			removeIndexModification.createModification({ entityName: 'Book', indexName: 'author_name' }),
			'Entity Book not found',
		],
		[
			'index with neither a name nor fields',
			// stored migration JSON, which the typed factory would not produce
			{ modification: removeIndexModification.id, entityName: 'Author' },
			'removeIndex modification on entity Author requires either "indexName" or "fields"',
		],
	]

	for (const [name, modification, message] of cases) {
		test(`${name} is a schema update error naming it`, () => {
			expect(describe_(modification)).toThrow(SchemaUpdateError)
			expect(describe_(modification)).toThrow(message)
		})
	}

	test('an existing unique constraint and index are still removed by name', () => {
		const withoutUnique = describe_(removeUniqueConstraintModification.createModification({ entityName: 'Author', constraintName: 'author_email' }))()
		expect(withoutUnique.schema.model.entities.Author.unique).toEqual([])
		const withoutIndex = describe_(removeIndexModification.createModification({ entityName: 'Author', indexName: 'author_name' }))()
		expect(withoutIndex.schema.model.entities.Author.indexes).toEqual([])
	})
})
