import { graphql, GraphQLSchema, printSchema, validateSchema } from 'graphql'
import { Acl, Model } from '@contember/schema'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { AllowAllPermissionFactory, c, createSchema, SchemaBuilder, SchemaDefinition, SchemaDefinition as def } from '@contember/schema-definition'
import { Authorizator, GraphQlSchemaBuilderFactory, JsonContentSchemaBuilder, PermissionFactory } from '../../../../src/index.js'
import { toGraphQLJsSchema } from '@contember/graphql-json'
import * as model from './model.js'
import { SchemaValidator } from '@contember/schema-utils'
import { describe, expect, it } from 'bun:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

interface Test {
	schema: (builder: SchemaBuilder) => SchemaBuilder | Model.Schema
	/** Shapes the types - pass the nested set, the one that includes `through` grants. */
	permissions: (schema: Model.Schema) => Acl.Permissions
	/** Gates the root query and mutation fields. Defaults to `permissions` when the two coincide. */
	rootPermissions?: (schema: Model.Schema) => Acl.Permissions
	graphQlSchemaFile: string
}

const testSchema = async (test: Test) => {
	const schemaResult = test.schema(new SchemaBuilder())

	const schema = schemaResult instanceof SchemaBuilder ? schemaResult.buildSchema() : schemaResult
	const schemaWithAcl = { ...schema, acl: { roles: {}, variables: {} } }
	const permissions = test.permissions(schemaWithAcl)
	const rootPermissions = test.rootPermissions ? test.rootPermissions(schemaWithAcl) : permissions
	const authorizator = new Authorizator(permissions, false, false)
	const rootAuthorizator = new Authorizator(rootPermissions, false, false)
	const graphQlJsSchema = new GraphQlSchemaBuilderFactory().create(schemaWithAcl, authorizator, rootAuthorizator).build()
	const result = await graphql({ schema: graphQlJsSchema, source: '{ _info { description } }' })
	expect((result.errors ?? []).map(it => it.message)).toStrictEqual([])

	const jsonSchema = toGraphQLJsSchema(new JsonContentSchemaBuilder(schemaWithAcl, authorizator, rootAuthorizator).build().schema)
	expect(validateSchema(jsonSchema).map(it => it.message)).toStrictEqual([])

	// the files were recorded on main's graphql-js builder; clients see this exact SDL and order on both engines
	const textSchema = printSchema(graphQlJsSchema) + '\n'

	const filename = path.join(dirname(fileURLToPath(import.meta.url)), test.graphQlSchemaFile)
	let expectedSchema: string
	try {
		expectedSchema = await fs.readFile(filename, { encoding: 'utf8' })
	} catch (e) {
		await fs.writeFile(filename, textSchema, { encoding: 'utf8' })
		throw new Error(`Schema file ${filename} not found, creating with current schema`)
	}
	expect(textSchema).toStrictEqual(expectedSchema)
	expect(printSchema(jsonSchema) + '\n').toStrictEqual(expectedSchema)
}
describe('GraphQL schema builder', () => {
	it('column types', async () => {
		await testSchema({
			schema: () =>
				createSchema({
					Columns: class Columns {
						string = c.stringColumn()
						int = c.intColumn()
						float = c.doubleColumn()
						boolean = c.boolColumn()
						date = c.dateColumn()
						dateTime = c.dateTimeColumn()
						json = c.jsonColumn()
						uuid = c.uuidColumn()
						time = c.timeColumn()
						enum = c.enumColumn(c.createEnum('a', 'b', 'c'))
					},
				}).model,
			permissions: schema => new AllowAllPermissionFactory().create(schema),
			graphQlSchemaFile: 'schema-column-types.gql',
		})
	})

	it('basic schema', async () => {
		await testSchema({
			schema: builder =>
				builder
					.entity('Author', e =>
						e
							.column('name', c => c.type(Model.ColumnType.String))
							.oneHasMany('posts', r => r.target('Post').ownedBy('author')))
					.entity('Category', e => e.column('name', c => c.type(Model.ColumnType.String)))
					.entity('Post', e =>
						e
							.column('publishedAt', c => c.type(Model.ColumnType.DateTime))
							.oneHasMany('locales', r => r.target('PostLocale', e => e.column('title', c => c.type(Model.ColumnType.String))))
							.manyHasMany('categories', r => r.target('Category').inversedBy('posts'))),
			permissions: schema => new AllowAllPermissionFactory().create(schema),
			graphQlSchemaFile: 'schema-basic.gql',
		})
	})

	it('restricted access to fields by permissions', async () => {
		await testSchema({
			schema: builder =>
				builder.entity('Test', e =>
					e
						.column('a', c => c.type(Model.ColumnType.String))
						.column('b', c => c.type(Model.ColumnType.String))
						.column('c', c => c.type(Model.ColumnType.String))),
			permissions: () => ({
				Test: {
					predicates: {},
					operations: {
						create: {
							id: true,
							a: true,
						},
						update: {
							id: true,
							b: true,
						},
						read: {
							id: true,
							c: true,
						},
					},
				},
			}),
			graphQlSchemaFile: 'schema-acl.gql',
		})
	})

	it('read only', async () => {
		await testSchema({
			schema: builder =>
				builder.entity('Test', e =>
					e
						.column('a', c => c.type(Model.ColumnType.String))
						.column('b', c => c.type(Model.ColumnType.String))),
			permissions: () => ({
				Test: {
					predicates: {},
					operations: {
						read: {
							id: true,
							a: true,
							b: true,
						},
					},
				},
			}),
			graphQlSchemaFile: 'schema-read-only.gql',
		})
	})

	it('conditionally restricted read of some fields', async () => {
		await testSchema({
			schema: builder =>
				builder.entity('Test', e =>
					e
						.column('a', c => c.type(Model.ColumnType.String).notNull())),
			permissions: () => ({
				Test: {
					predicates: {
						testPredicate: {
							a: { eq: 'Foo' },
						},
					},
					operations: {
						read: {
							id: true,
							a: 'testPredicate',
						},
					},
				},
			}),
			graphQlSchemaFile: 'schema-acl-predicate.gql',
		})
	})

	it('conditionally restricted read of whole row', async () => {
		await testSchema({
			schema: builder =>
				builder.entity('Test', e =>
					e
						.column('a', c => c.type(Model.ColumnType.String).notNull())),
			permissions: () => ({
				Test: {
					predicates: {
						testPredicate: {
							a: { eq: 'Foo' },
						},
					},
					operations: {
						read: {
							id: 'testPredicate',
							a: 'testPredicate',
						},
					},
				},
			}),
			graphQlSchemaFile: 'schema-acl-predicate2.gql',
		})
	})

	const oneHasManySchema = (builder: SchemaBuilder) =>
		builder.entity('Root', e =>
			e
				.column('foo', c => c.type(Model.ColumnType.String))
				.oneHasMany('r', r => r.target('OneHasManyEntity', e => e.column('a', c => c.type(Model.ColumnType.String))).ownedBy('r2')))

	it('ACL with relations - everything allowed', async () => {
		await testSchema({
			schema: oneHasManySchema,
			permissions: schema => new AllowAllPermissionFactory().create(schema),
			graphQlSchemaFile: 'schema-acl-allowed.gql',
		})
	})

	it('ACL with relations - restricted delete', async () => {
		await testSchema({
			schema: oneHasManySchema,
			permissions: () => ({
				Root: {
					predicates: {},
					operations: {
						create: { id: true },
						update: { id: true },
						read: { id: true },
						delete: true,
					},
				},
				OneHasManyEntity: {
					predicates: {},
					operations: {
						create: { id: true, a: true, r2: true },
						update: { id: true, a: true, r2: true },
						read: { id: true, a: true },
					},
				},
			}),
			graphQlSchemaFile: 'schema-acl-restricted-delete.gql',
		})
	})

	// `set` diffs the current members against the input, so a role that cannot read the target
	// could only ever add to the collection - the operation is not offered at all.
	it('ACL with relations - restricted read hides set', async () => {
		await testSchema({
			schema: oneHasManySchema,
			permissions: () => ({
				Root: {
					predicates: {},
					operations: {
						create: { id: true },
						update: { id: true },
						read: { id: true },
						delete: true,
					},
				},
				OneHasManyEntity: {
					predicates: {},
					operations: {
						create: { id: true, a: true, r2: true },
						update: { id: true, a: true, r2: true },
						delete: true,
					},
				},
			}),
			graphQlSchemaFile: 'schema-acl-restricted-read.gql',
		})
	})

	it('ACL with relations - restricted update', async () => {
		await testSchema({
			schema: oneHasManySchema,
			permissions: () => ({
				Root: {
					predicates: {},
					operations: {
						create: { id: true, r: true },
						update: { id: true, r: true },
						read: { id: true, r: true },
						delete: true,
					},
				},
				OneHasManyEntity: {
					predicates: {},
					operations: {
						create: { id: true, a: true, r2: true },
						read: { id: true, a: true },
						delete: true,
					},
				},
			}),
			graphQlSchemaFile: 'schema-acl-restricted-update.gql',
		})
	})

	it('ACL with relations - restricted create', async () => {
		await testSchema({
			schema: oneHasManySchema,
			permissions: () => ({
				Root: {
					predicates: {},
					operations: {
						update: { id: true, r: true },
						read: { id: true, r: true },
						delete: true,
					},
				},
				OneHasManyEntity: {
					predicates: {},
					operations: {
						update: { id: true, a: true, r2: true },
						read: { id: true, a: true },
						delete: true,
					},
				},
			}),
			graphQlSchemaFile: 'schema-acl-restricted-create.gql',
		})
	})

	it('has many relation reduction', async () => {
		await testSchema({
			schema: builder =>
				builder.entity('Post', e =>
					e
						.column('publishedAt', c => c.type(Model.ColumnType.DateTime))
						.oneHasMany('locales', r =>
							r.ownedBy('post').target('PostLocale', e =>
								e
									.unique(['locale', 'post'])
									.column('locale', c => c.type(Model.ColumnType.String))
									.column('title', c => c.type(Model.ColumnType.String))))),
			permissions: schema => new AllowAllPermissionFactory().create(schema),
			graphQlSchemaFile: 'schema-has-many-reduction.gql',
		})
	})

	it('bug with multiple relations 66', async () => {
		await testSchema({
			schema: builder =>
				builder
					.enum('one', ['one'])
					.entity('Video', entity => entity.column('vimeoId'))
					.entity('FrontPage', entity =>
						entity
							.column('unique', column => column.type(Model.ColumnType.Enum, { enumName: 'one' }).unique().notNull())
							.oneHasOne('introVideo', relation => relation.target('Video').notNull().inversedBy('frontPageForIntro'))
							.oneHasMany('inHouseVideos', relation => relation.target('Video').ownedBy('frontPage'))),
			permissions: schema => new AllowAllPermissionFactory().create(schema),
			graphQlSchemaFile: 'schema-bug-66.gql',
		})
	})

	it('basic schema with new builder', async () => {
		const schema1 = SchemaDefinition.createModel(model)
		const relation = schema1.entities['Author'].fields['posts']
		expect((relation as Model.OneHasManyRelation).orderBy).toStrictEqual([
			{ path: ['publishedAt'], direction: Model.OrderDirection.desc },
		])
		await testSchema({
			schema: () => schema1,
			permissions: schema => new AllowAllPermissionFactory().create(schema),
			graphQlSchemaFile: 'schema-new-builder.gql',
		})
	})

	it('allow only create', async () => {
		const schema = SchemaDefinition.createModel(model)
		await testSchema({
			schema: () => schema,
			permissions: schema => new AllowAllPermissionFactory([Acl.Operation.create]).create(schema),
			graphQlSchemaFile: 'schema-acl-create-only.gql',
		})
	})

	it('custom primary allowed', async () => {
		await testSchema({
			schema: builder =>
				builder
					.entity('Author', e =>
						e
							.column('name', c => c.type(Model.ColumnType.String))
							.oneHasMany('posts', r => r.target('Post').ownedBy('author')))
					.entity('Category', e => e.column('name', c => c.type(Model.ColumnType.String)))
					.entity('Post', e =>
						e
							.column('publishedAt', c => c.type(Model.ColumnType.DateTime))
							.oneHasMany('locales', r => r.target('PostLocale', e => e.column('title', c => c.type(Model.ColumnType.String))))
							.manyHasMany('categories', r => r.target('Category').inversedBy('posts'))),
			permissions: schema => new AllowAllPermissionFactory().create(schema, true),
			graphQlSchemaFile: 'schema-custom-primary.gql',
		})
	})

	it('aliased type', async () => {
		await testSchema({
			schema: builder => builder.entity('Author', e => e.column('name', c => c.type(Model.ColumnType.String).typeAlias('AuthorName'))),
			permissions: schema => new AllowAllPermissionFactory().create(schema),
			graphQlSchemaFile: 'schema-aliased-type.gql',
		})
	})

	it('view entity', async () => {
		await testSchema({
			schema: () => SchemaDefinition.createModel(ViewEntity),
			permissions: schema => new AllowAllPermissionFactory().create(schema),
			graphQlSchemaFile: 'schema-view-entity.gql',
		})
	})

	it('no root ops', async () => {
		const schema = createSchema(NoRootOperation)
		const { root, all } = new PermissionFactory().createContextual(schema, ['editor'])

		await testSchema({
			schema: () => schema.model,
			permissions: () => all,
			rootPermissions: () => root,
			graphQlSchemaFile: 'schema-no-root-ops.gql',
		})
	})

	it('root and through grants on the same entity', async () => {
		const schema = createSchema(MixedRootAndThrough)
		const { root, all } = new PermissionFactory().createContextual(schema, ['editor'])

		await testSchema({
			schema: () => schema.model,
			permissions: () => all,
			rootPermissions: () => root,
			graphQlSchemaFile: 'schema-mixed-root-through.gql',
		})
	})

	it('relations whose row may not be exchanged', async () => {
		const schema = createSchema(RestrictedLink)
		const { root, all } = new PermissionFactory().createContextual(schema, ['editor'])

		await testSchema({
			schema: () => schema.model,
			permissions: () => all,
			rootPermissions: () => root,
			graphQlSchemaFile: 'schema-acl-restricted-link.gql',
		})
	})

	it('not null columns with root and through grants', async () => {
		const schema = createSchema(NotNullRootAndThrough)
		const { root, all } = new PermissionFactory().createContextual(schema, ['editor'])

		await testSchema({
			schema: () => schema.model,
			permissions: () => all,
			rootPermissions: () => root,
			graphQlSchemaFile: 'schema-not-null-through.gql',
		})
	})

	it('root writes that locate a row need a read grant in the nested set', async () => {
		const schema = createSchema(RootWriteLookupRead)
		const { root, all } = new PermissionFactory().createContextual(schema, ['editor'])
		const authorizator = new Authorizator(all, false, false)
		const rootAuthorizator = new Authorizator(root, false, false)
		const schemas: GraphQLSchema[] = [
			new GraphQlSchemaBuilderFactory().create(schema.model, authorizator, rootAuthorizator).build(),
			toGraphQLJsSchema(new JsonContentSchemaBuilder(schema.model, authorizator, rootAuthorizator).build().schema),
		]

		for (const graphQlSchema of schemas) {
			const mutationNames = Object.keys(graphQlSchema.getMutationType()?.getFields() ?? {})
			expect(mutationNames.filter(it => it.endsWith('Comment'))).toStrictEqual(['createComment', 'deleteComment', 'updateComment', 'upsertComment'])
			expect(mutationNames.filter(it => it.endsWith('Note'))).toStrictEqual(['createNote'])
		}
	})

	it('array', async () => {
		const schema = createSchema({
			Foo: class Foo {
				stringArrayValue = c.stringColumn().list()
				enumArrayValue = c.enumColumn(c.createEnum('a', 'b', 'c')).list()
				intArrayValue = c.intColumn().list()
			},
		})

		await testSchema({
			schema: () => schema.model,
			permissions: schema => new AllowAllPermissionFactory().create(schema),
			graphQlSchemaFile: 'schema-array.gql',
		})
	})

	it('descriptions', async () => {
		expect(SchemaValidator.validate(createSchema(ModelWithDescriptions))).toEqual([])
		await testSchema({
			schema: () => SchemaDefinition.createModel(ModelWithDescriptions),
			permissions: schema => new AllowAllPermissionFactory().create(schema),
			graphQlSchemaFile: 'schema-description.gql',
		})
	})

	it('deprecation', async () => {
		expect(SchemaValidator.validate(createSchema(ModelWithDeprecation))).toEqual([])
		await testSchema({
			schema: () => SchemaDefinition.createModel(ModelWithDeprecation),
			permissions: schema => new AllowAllPermissionFactory().create(schema),
			graphQlSchemaFile: 'schema-deprecation.gql',
		})
	})
})

namespace ViewEntity {
	@def.View("SELECT null as id, 'John' AS name")
	export class Author {
		name = def.stringColumn()
	}
}

/**
 * `title` is readable at the root, `secret` only through a relation. Both belong to the same role,
 * entity and operation - a combination the ACL factory used to reject outright.
 */
namespace MixedRootAndThrough {
	export const editorRole = c.createRole('editor')

	@c.Allow(editorRole, {
		read: true,
		update: true,
	})
	export class Article {
		title = c.stringColumn()
		author = c.manyHasOne(Author)
	}

	@c.Allow(editorRole, { read: ['name'] })
	@c.Allow(editorRole, { through: true, read: ['secret'], update: ['secret'] })
	export class Author {
		name = c.stringColumn()
		secret = c.stringColumn()
	}
}

/** The inputs differ from a full `update` only by the missing `disconnect`, also on the other side of the relation. */
namespace RestrictedLink {
	export const editorRole = c.createRole('editor')

	@c.Allow(editorRole, { read: true, create: true, update: ['author', 'editor'], link: ['editor'] })
	export class Article {
		author = c.manyHasOne(Author, 'articles')
		editor = c.manyHasOne(Author)
	}

	@c.Allow(editorRole, { read: true, create: true, update: true, delete: true })
	export class Author {
		name = c.stringColumn()
		articles = c.oneHasMany(Article, 'author')
	}
}

/**
 * Every column is `notNull`, so this pins down which of them may stay non-null. The type is shared
 * by the root and the nested scope, so only a column the root scope always fills qualifies - unless
 * the entity is unreachable at the root, in which case the root scope constrains nothing.
 */
namespace NotNullRootAndThrough {
	export const editorRole = c.createRole('editor')

	@c.Allow(editorRole, {
		read: true,
	})
	export class Article {
		title = c.stringColumn().notNull()
		author = c.manyHasOne(Author).notNull()
		image = c.manyHasOne(Image).notNull()
	}

	@c.Allow(editorRole, { read: ['name'] })
	@c.Allow(editorRole, { through: true, read: ['secret'] })
	@c.Allow(editorRole, { through: true, when: { disclosed: { eq: true } }, read: ['classified'] })
	export class Author {
		name = c.stringColumn().notNull()
		secret = c.stringColumn().notNull()
		classified = c.stringColumn().notNull()
		disclosed = c.boolColumn().notNull()
	}

	@c.Allow(editorRole, { through: true, read: ['url'] })
	export class Image {
		url = c.stringColumn().notNull()
	}
}

/**
 * Both entities carry root write grants. `Comment` is readable only through a relation, which is enough for the
 * lookup of a root update, delete or upsert. `Note` is not readable at all, so only `createNote` is exposed.
 */
namespace RootWriteLookupRead {
	export const editorRole = c.createRole('editor')

	@c.Allow(editorRole, {
		create: true,
		update: true,
		delete: true,
	})
	@c.Allow(editorRole, { through: true, read: true })
	export class Comment {
		text = c.stringColumn()
	}

	@c.Allow(editorRole, {
		create: true,
		update: true,
		delete: true,
	})
	export class Note {
		text = c.stringColumn()
	}
}

namespace NoRootOperation {
	export const editorRole = c.createRole('editor')

	@c.Allow(editorRole, {
		read: true,
		create: true,
		delete: true,
		update: true,
	})
	export class Article {
		title = c.stringColumn()
		coverImage = c.oneHasOne(Image)
	}

	@c.Allow(editorRole, {
		through: true,
		read: true,
		create: true,
		delete: true,
		update: true,
	})
	export class Image {
		url = c.stringColumn()
	}
}

namespace ModelWithDescriptions {
	@c.Description('description of entity Article')
	export class Article {
		title = c.stringColumn().description('description of Article.title')
		category = c.manyHasOne(Category, 'articles').description('description of Article.category')
		tags = c.manyHasMany(Tag, 'articles').description('description of Article.tags')
		stats = c.oneHasOne(ArticleStats, 'article').description('description of Article.stats')
	}

	@c.Description('description of entity ArticleStats')
	export class ArticleStats {
		article = c.oneHasOneInverse(Article, 'stats').description('description of ArticleStats.article')
	}

	@c.Description('description of entity Category')
	export class Category {
		name = c.stringColumn().description('description of Category.name')
		articles = c.oneHasMany(Article, 'category').description('description of Category.articles')
	}

	@c.Description('description of entity Tag')
	export class Tag {
		name = c.stringColumn().description('description of Tag.name')
		articles = c.manyHasManyInverse(Article, 'tags').description('description of Tag.articles')
	}
}

namespace ModelWithDeprecation {
	@c.Deprecated('deprecated entity Article')
	export class Article {
		title = c.stringColumn().deprecated('deprecated Article.title')
		category = c.manyHasOne(Category, 'articles').deprecated('deprecated Article.category')
		tags = c.manyHasMany(Tag, 'articles').deprecated('deprecated Article.tags')
		stats = c.oneHasOne(ArticleStats, 'article').deprecated('deprecated Article.stats')
	}

	@c.Deprecated('deprecated entity ArticleStats')
	export class ArticleStats {
		article = c.oneHasOneInverse(Article, 'stats').deprecated('deprecated ArticleStats.article')
	}

	@c.Deprecated('deprecated entity Category')
	export class Category {
		name = c.stringColumn().notNull().deprecated('deprecated Category.name')
		articles = c.oneHasMany(Article, 'category').deprecated('deprecated Category.articles')
	}

	@c.Deprecated()
	export class Tag {
		name = c.stringColumn().deprecated()
		articles = c.manyHasManyInverse(Article, 'tags').deprecated()
	}
}
