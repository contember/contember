import { expect, test } from 'bun:test'
import { Acl, Schema } from '@contember/schema'
import { c, createSchema } from '@contember/schema-definition'
import { AllowAllPermissionFactory, emptySchema, normalizeSchema, SchemaValidator } from '@contember/schema-utils'
import { Authorizator, PermissionFactory } from '@contember/engine-content-api'
import { GraphQlClient } from '@contember/graphql-client'
import {
	MigrationContent,
	MigrationExecutor,
	MigrationFilesManager,
	MigrationsResolver,
	MigrationState,
	ModificationHandlerFactory,
	SchemaDiffer,
	SchemaMigrator,
	SchemaState,
	SchemaStateManager,
	SchemaVersionBuilder,
	SystemClient,
	VERSION_LATEST,
} from '@contember/migrations-client'

const migrator = new SchemaMigrator(new ModificationHandlerFactory(ModificationHandlerFactory.defaultFactoryMap))
const differ = new SchemaDiffer(migrator)

namespace Before {
	export class Article {
		title = c.stringColumn()
		isPublic = c.boolColumn()
		comments = c.oneHasMany(Comment, 'article')
	}
	export class Comment {
		text = c.stringColumn()
		article = c.manyHasOne(Article, 'comments')
	}
	export class Site {
		name = c.stringColumn()
	}

	@c.View('SELECT 1 AS id, 1 AS total', { materialized: true })
	export class Stats {
		total = c.intColumn()
	}

	@c.View('SELECT 1 AS id, 0 AS total', { materialized: true })
	export class Report {
		total = c.intColumn()
	}
}

/** `Site` and `Article.isPublic` are removed, `Stats` waits for its new definition. `Article.slug` and `Note` are new. */
namespace Between {
	export class Article {
		title = c.stringColumn()
		slug = c.stringColumn()
		comments = c.oneHasMany(Comment, 'article')
		notes = c.oneHasMany(Note, 'article')
	}
	export class Comment {
		text = c.stringColumn()
		article = c.manyHasOne(Article, 'comments')
	}
	export class Note {
		text = c.stringColumn()
		article = c.manyHasOne(Article, 'notes')
	}

	@c.View('SELECT 1 AS id, 0 AS total', { materialized: true })
	export class Report {
		total = c.intColumn()
	}
}

namespace After {
	export class Article {
		title = c.stringColumn()
		slug = c.stringColumn()
		comments = c.oneHasMany(Comment, 'article')
		notes = c.oneHasMany(Note, 'article')
	}
	export class Comment {
		text = c.stringColumn()
		article = c.manyHasOne(Article, 'comments')
	}
	export class Note {
		text = c.stringColumn()
		article = c.manyHasOne(Article, 'notes')
	}

	@c.View('SELECT 1 AS id, 2 AS total', { materialized: true })
	export class Stats {
		total = c.intColumn()
	}

	@c.View('SELECT 1 AS id, 3 AS total', { materialized: true })
	export class Trends {
		total = c.intColumn()
	}

	@c.View('SELECT 1 AS id, 0 AS total', { materialized: true })
	export class Report {
		total = c.intColumn()
	}
}

const initial = createSchema(Before)
const between = createSchema(Between)
const after = createSchema(After)
const migrations = [
	differ.diffSchemas(initial, between, { skipNonModelDiffers: true }),
	null,
	differ.diffSchemas(between, after, { skipNonModelDiffers: true }),
	null,
].map((modifications, index) => {
	const version = `2024-01-0${index + 1}-120000`
	const content: MigrationContent = modifications
		? { type: 'schema', version, name: version, formatVersion: VERSION_LATEST, modifications }
		: { type: 'factory', factory: async () => ({ type: 'content', version, name: version, queries: [] }) }
	const localMigration = { version, name: version, path: version, getContent: async () => content }
	return { state: MigrationState.TO_EXECUTE_OK as const, version, name: version, localMigration }
})

/** Gives every role everything, so that any right that comes early is a new one. */
const everything: Acl.RolePermissions = {
	variables: {},
	entities: new AllowAllPermissionFactory().create(after.model, true),
	content: { export: true, import: true, refreshMaterializedView: true },
	system: { history: true, export: true, import: true },
	s3: { '**': { read: true, upload: true } },
	debug: true,
}
const target = SchemaStateManager.schemaStateFromSchema({
	...emptySchema,
	acl: {
		customPrimary: true,
		roles: Object.fromEntries(['base', 'editor', 'importer', 'admin', 'content_admin', 'added'].map(it => [it, everything])),
	},
})

/** The states the server has while the factories run, each with the model of that time. */
const getSchemasBetweenBatches = async (acl: Acl.Schema): Promise<Schema[]> => {
	const states: SchemaState[] = []
	const client = new class extends SystemClient {
		constructor() {
			super(new GraphQlClient({ url: 'http://system.test' }))
		}
		override async getSchema() {
			return { ...initial, acl }
		}
		override async migrate(_migrations: unknown[], _force?: boolean, state?: SchemaState) {
			if (state) {
				states.push(state)
			}
		}
	}()
	await new MigrationExecutor(migrator).executeMigrations({
		client,
		migrations,
		schemaState: target,
		log: () => undefined,
		contentMigrationFactoryArgs: {
			apiToken: '',
			apiBaseUrl: '',
			projectName: '',
			schemaVersionBuilder: new SchemaVersionBuilder(
				new MigrationsResolver(new MigrationFilesManager('/nonexistent', {})),
				migrator,
				new SchemaStateManager('/nonexistent'),
			),
		},
	})
	expect(states.at(-1)).toStrictEqual(target)
	const schemas = [between, after].map((it, index): Schema => ({ ...it, ...states[index] }))
	for (const schema of schemas) {
		expect(SchemaValidator.validate(schema)).toStrictEqual([])
	}
	return schemas
}

const rows = ['a', 'b'].flatMap(title => [true, false].map(isPublic => ({ title, isPublic, text: title, article: { isPublic } })))

/** Only what the predicates here use. */
const matches = (row: Record<string, any>, where: Record<string, any>): boolean =>
	Object.entries(where).every(([key, value]) => {
		if (key === 'or') {
			return value.some((it: Record<string, any>) => matches(row, it))
		}
		return typeof row[key] === 'object' ? matches(row[key], value) : row[key] === value.eq
	})

/** What an identity with all the roles together may do, as the engine evaluates it; conditional rights by the row. */
const getRights = (schema: Schema, ownRoles: readonly string[]): Set<string> => {
	const normalized = normalizeSchema(schema)
	const roles = [...ownRoles, ...Object.keys(normalized.acl.roles).filter(it => normalized.acl.roles[it].implicit)]
	const factory = new PermissionFactory()
	const rights = new Set<string>()
	for (const scope of ['root', 'all'] as const) {
		const permissions = factory.create(normalized, roles, undefined, scope)
		const authorizator = new Authorizator(
			permissions,
			normalized.acl.customPrimary ?? false,
			factory.isRefreshMaterializedViewAllowed(normalized, roles),
		)
		for (const entity of Object.values(normalized.model.entities)) {
			const add = (right: string, predicate: Acl.Predicate | undefined) => {
				for (const row of rows) {
					if (predicate === true || (predicate && matches(row, permissions[entity.name].predicates[predicate]))) {
						rights.add(`${scope} ${entity.name} ${right} ${JSON.stringify(row)}`)
					}
				}
			}
			for (const field of Object.keys(entity.fields)) {
				for (const operation of [Acl.Operation.read, Acl.Operation.create, Acl.Operation.update] as const) {
					add(`${operation} ${field}`, authorizator.getFieldPredicate(operation, entity.name, field))
				}
			}
			add('delete', permissions[entity.name]?.operations.delete)
			if (authorizator.isCustomPrimaryAllowed(entity.name)) {
				add('create with a custom primary key', authorizator.getEntityPermission(Acl.Operation.create, entity.name) !== 'no')
			}
			if (entity.view?.materialized && authorizator.isRefreshMaterializedViewAllowed(entity.name)) {
				rights.add(`refresh ${entity.name}`)
			}
		}
	}
	for (const { content, system, debug, s3 } of roles.flatMap(it => normalized.acl.roles[it] ?? [])) {
		for (const [name, value] of Object.entries({ ...content, ...system, debug, s3: JSON.stringify(s3 ?? {}) !== '{}' })) {
			if (value) {
				rights.add(name)
			}
		}
	}
	return rights
}

const getCombinations = (roles: string[]): string[][] => roles.reduce<string[][]>((acc, role) => [...acc, ...acc.map(it => [...it, role])], [[]])

const stated = [undefined, true, false]
const scoped: Acl.Variables = { site: { type: Acl.VariableType.entity, entityName: 'Site' } }

function* getAcls(): Iterable<Acl.Schema> {
	for (const customPrimary of [undefined, true]) {
		for (const variables of [{}, scoped]) {
			for (const editorCustomPrimary of stated) {
				for (const importerCustomPrimary of stated) {
					for (const baseCustomPrimary of [undefined, false]) {
						for (const refreshMaterializedView of [undefined, false]) {
							for (const administrator of ['admin', 'content_admin', 'guard']) {
								yield {
									customPrimary,
									roles: {
										base: {
											variables: {},
											entities: {
												Article: {
													predicates: { b: { title: { eq: 'b' } } },
													operations: { read: { title: 'b', isPublic: true }, noRoot: ['read'], customPrimary: baseCustomPrimary },
												},
											},
										},
										editor: {
											inherits: ['base'],
											variables,
											entities: {
												Article: {
													predicates: { public: { title: { eq: 'a' }, isPublic: { eq: true } }, a: { title: { eq: 'a' } } },
													operations: {
														read: { title: 'public', comments: 'public' },
														update: { title: 'a' },
														delete: 'public',
														customPrimary: editorCustomPrimary,
													},
												},
												Comment: {
													predicates: { ofPublic: { text: { eq: 'a' }, article: { isPublic: { eq: true } } } },
													operations: { through: { read: { text: true, article: true } }, update: { text: 'ofPublic' } },
												},
												Stats: { predicates: {}, operations: { read: { total: true }, refreshMaterializedView } },
												Report: { predicates: {}, operations: { read: { total: true }, refreshMaterializedView } },
											},
										},
										importer: {
											variables: {},
											entities: { Article: { predicates: {}, operations: { create: { title: true }, customPrimary: importerCustomPrimary } } },
											content: { refreshMaterializedView: true },
										},
										// `normalizeSchema` allows this role whatever it does not state.
										[administrator]: {
											variables: scoped,
											implicit: administrator === 'guard',
											entities: administrator === 'guard' ? { Article: { predicates: {}, operations: { customPrimary: false } } } : {},
											content: { export: false, import: false, refreshMaterializedView: false },
											system: { history: false, export: false, import: false },
											s3: {},
											debug: false,
										},
									},
								}
							}
						}
					}
				}
			}
		}
	}
}

test('between batches, no combination of roles may do what it could not before', async () => {
	const wider: unknown[] = []
	for (const acl of getAcls()) {
		const schemas = await getSchemasBetweenBatches(acl)
		for (const roles of getCombinations(Object.keys(acl.roles).filter(it => !acl.roles[it].implicit))) {
			const before = getRights({ ...initial, acl }, roles)
			for (const [batch, schema] of schemas.entries()) {
				const gained = [...getRights(schema, roles)].filter(it => !before.has(it))
				if (gained.length > 0) {
					wider.push({ roles, batch, gained, acl })
				}
			}
		}
	}
	expect(wider.slice(0, 3)).toStrictEqual([])
	expect(wider.length).toBe(0)
})
