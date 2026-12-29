import { expect, test } from 'bun:test'
import { Acl, Schema } from '@contember/schema'
import { c, createSchema } from '@contember/schema-definition'
import { emptySchema, normalizeSchema, SchemaValidator } from '@contember/schema-utils'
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

/** `Site` is removed, `Stats` waits for its new definition. */
namespace Between {
	export class Article {
		title = c.stringColumn()
	}

	@c.View('SELECT 1 AS id, 0 AS total', { materialized: true })
	export class Report {
		total = c.intColumn()
	}
}

namespace After {
	export class Article {
		title = c.stringColumn()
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

/** Gives `admin` nothing, so that no right comes early. */
const target = SchemaStateManager.schemaStateFromSchema({ ...emptySchema, acl: { roles: { admin: { variables: {}, entities: {} } } } })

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
	const schemas = [between, after].map((it, index): Schema => ({ ...it, ...states[index] }))
	for (const schema of schemas) {
		expect(SchemaValidator.validate(schema)).toStrictEqual([])
	}
	return schemas
}

/** What an identity with all the roles together may do, as the engine evaluates it. */
const getRights = (schema: Schema, roles: readonly string[]): Set<string> => {
	const normalized = normalizeSchema(schema)
	const factory = new PermissionFactory()
	const rights = new Set<string>()
	for (const scope of ['root', 'all'] as const) {
		const authorizator = new Authorizator(
			factory.create(normalized, roles, undefined, scope),
			normalized.acl.customPrimary ?? false,
			factory.isRefreshMaterializedViewAllowed(normalized, roles),
		)
		for (const entity of Object.values(normalized.model.entities)) {
			const add = (right: string, result: string) => result === 'yes' && rights.add(`${scope} ${entity.name} ${right}`)
			for (const field of Object.keys(entity.fields)) {
				for (const operation of [Acl.Operation.read, Acl.Operation.create, Acl.Operation.update] as const) {
					add(`${operation} ${field}`, authorizator.getFieldPermissions(operation, entity.name, field))
				}
			}
			add('delete', authorizator.getEntityPermission(Acl.Operation.delete, entity.name))
			if (authorizator.isCustomPrimaryAllowed(entity.name)) {
				add('create with a custom primary key', authorizator.getEntityPermission(Acl.Operation.create, entity.name))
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
							for (const administrator of ['admin', 'content_admin']) {
								yield {
									customPrimary,
									roles: {
										base: { variables: {}, entities: { Article: { predicates: {}, operations: { customPrimary: baseCustomPrimary } } } },
										editor: {
											inherits: ['base'],
											variables,
											entities: {
												Article: { predicates: {}, operations: { read: { title: true }, customPrimary: editorCustomPrimary } },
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
											entities: {},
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
		for (const roles of getCombinations(Object.keys(acl.roles))) {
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
