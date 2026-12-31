import { describe, expect, test } from 'bun:test'
import { Acl, Actions, JSONObject, Model, Schema, Validation } from '@contember/schema'
import { c, createSchema } from '@contember/schema-definition'
import { emptySchema, normalizeSchema, restrictSchemaToModel, SchemaValidator } from '../../../src/index.js'

namespace BlogModel {
	export class Article {
		title = c.stringColumn()
		views = c.intColumn()
		author = c.manyHasOne(Author, 'articles')
	}

	export class Author {
		name = c.stringColumn()
		articles = c.oneHasMany(Article, 'author')
	}
}

const model: Model.Schema = createSchema(BlogModel).model

const restrictRoles = (roles: Acl.Roles): Acl.Roles => {
	const result = restrictSchemaToModel({ ...emptySchema, model, acl: { roles } })
	expect(SchemaValidator.validate(result)).toStrictEqual([])
	return result.acl.roles
}

const restrictArticle = (article: Acl.EntityPermissions, variables: Acl.Variables = {}) =>
	restrictRoles({ reader: { variables, stages: '*', entities: { Article: article } } }).reader.entities.Article

test('a schema that fits its model is unchanged', () => {
	const schema: Schema = {
		...emptySchema,
		model,
		acl: {
			roles: {
				reader: {
					variables: { author: { type: Acl.VariableType.entity, entityName: 'Author' } },
					stages: '*',
					entities: {
						Article: {
							predicates: { own: { author: { id: 'author' } } },
							operations: { read: { id: true, title: 'own' }, delete: 'own', through: { read: { views: 'own' } }, customPrimary: true },
						},
					},
				},
			},
		},
		validation: { Article: { title: [{ validator: { operation: 'defined', args: [] }, message: { text: 'Required' } }] } },
		actions: {
			targets: { hook: { type: 'webhook', name: 'hook', url: 'http://localhost' } },
			triggers: {
				watch: { type: 'watch', name: 'watch', entity: 'Article', target: 'hook', watch: ['title', ['author', {}, ['name']]] },
				basic: { type: 'basic', name: 'basic', entity: 'Article', target: 'hook', create: true, delete: false, update: ['title'] },
			},
		},
	}
	expect(restrictSchemaToModel(schema)).toStrictEqual(schema)
})

describe('rights', () => {
	test('rights to an unknown entity or field are left out', () => {
		const roles = restrictRoles({
			reader: {
				variables: {},
				stages: '*',
				entities: {
					Unknown: { predicates: {}, operations: { read: { id: true } } },
					Article: { predicates: {}, operations: { read: { id: true, unknown: true }, through: { update: { title: true, unknown: true } } } },
				},
			},
		})
		expect(roles.reader.entities).toStrictEqual({
			Article: { predicates: {}, operations: { read: { id: true }, through: { update: { title: true } } } },
		})
	})

	for (
		const [name, predicate] of Object.entries<Acl.PredicateDefinition>({
			'next to a known field': { title: { eq: 'a' }, unknown: { eq: true } },
			'in a negation': { not: { unknown: { eq: true } } },
			'in a disjunction': { or: [{ title: { eq: 'a' } }, { unknown: { eq: true } }] },
			'behind a relation': { author: { unknown: { eq: true } } },
			'with a condition of another type': { views: { eq: 'a' } },
		})
	) {
		test(`a predicate naming an unknown field ${name} denies its permissions instead of losing the condition`, () => {
			expect(restrictArticle({
				predicates: { broken: predicate, valid: { title: { eq: 'a' } } },
				operations: { read: { id: 'valid', title: 'broken' }, update: { title: true }, delete: 'broken' },
			})).toStrictEqual({
				predicates: { valid: { title: { eq: 'a' } } },
				operations: { read: { id: 'valid', title: false }, update: { title: true }, delete: false },
			})
		})
	}

	test('a denied `through` grant does not make room for a legacy `noRoot` grant of the same field', () => {
		expect(
			restrictArticle({
				predicates: { broken: { unknown: { eq: true } } },
				operations: { read: { title: true }, noRoot: ['read'], through: { read: { title: 'broken' } } },
			}).operations.through,
		).toStrictEqual({ read: { title: false } })
	})

	test('a role with a variable of an unknown entity, also an inherited one, may do nothing; it stays implicit', () => {
		const entities = { Article: { predicates: {}, operations: { read: { title: true } } } }
		const gone = { type: Acl.VariableType.entity, entityName: 'Unknown' } as const
		const roles = restrictRoles({
			base: { variables: { scope: gone }, stages: ['live'], entities, implicit: true, system: { assumeIdentity: true } },
			reader: { inherits: ['base'], variables: {}, stages: '*', entities, content: { assumeMembership: true } },
			other: { variables: { scope: { ...gone, entityName: 'Author' } }, stages: '*', entities },
		})
		expect(roles).toStrictEqual({
			base: { variables: {}, stages: ['live'], entities: {}, implicit: true },
			reader: { variables: {}, stages: '*', entities: {} },
			other: { variables: { scope: { ...gone, entityName: 'Author' } }, stages: '*', entities },
		})
	})

	for (const name of ['admin', 'content_admin']) {
		test(`${name} that may do nothing gets no default rights`, () => {
			const roles = restrictRoles({
				[name]: { variables: { scope: { type: Acl.VariableType.entity, entityName: 'Unknown' } }, entities: {}, content: { export: false } },
			})
			const { content, system, s3, debug } = normalizeSchema({ ...emptySchema, model, acl: { roles } }).acl.roles[name]
			expect({ content, system, s3, debug }).toStrictEqual({
				content: { export: false, import: false, refreshMaterializedView: false },
				system: { history: false, export: false, import: false },
				s3: {},
				debug: false,
			})
		})
	}

	test('a role that may do nothing keeps a stated `false`, also an inherited one, which holds for the other roles of an identity', () => {
		const roles = restrictRoles({
			base: { variables: {}, entities: { Article: { predicates: {}, operations: { read: { title: true }, customPrimary: false } } } },
			reader: {
				inherits: ['base'],
				variables: { scope: { type: Acl.VariableType.entity, entityName: 'Unknown' } },
				entities: {
					Unknown: { predicates: {}, operations: { customPrimary: false } },
					Article: { predicates: {}, operations: { refreshMaterializedView: false } },
					Author: { predicates: {}, operations: { read: { name: true }, customPrimary: true } },
				},
			},
		})
		expect(roles.reader.entities).toStrictEqual({
			Article: { predicates: {}, operations: { customPrimary: false, refreshMaterializedView: false } },
		})
	})
})

test('validation rules that name an unknown field are left out', () => {
	const required: Validation.ValidationRule = { validator: { operation: 'defined', args: [] }, message: { text: 'Required' } }
	const inContext = (field: string): Validation.ValidationRule => ({
		validator: {
			operation: 'inContext',
			args: [
				{ type: Validation.ArgumentType.path, path: [field] },
				{ type: Validation.ArgumentType.validator, validator: { operation: 'defined', args: [] } },
			],
		},
		message: { text: 'Required' },
	})
	const result = restrictSchemaToModel({
		...emptySchema,
		model,
		validation: { Unknown: { id: [required] }, Article: { unknown: [required], title: [required, inContext('unknown'), inContext('views')] } },
	})
	expect(result.validation).toStrictEqual({ Article: { title: [required, inContext('views')] } })
})

test('an `orderBy` of a trigger keeps only the items that the model can order by', () => {
	const select = (orderBy: JSONObject[]): Actions.SelectionNode => [['articles', { limit: 1, orderBy }, ['title']]]
	const known: JSONObject[] = [{ title: 'asc' }, { author: { name: 'desc' } }, { _random: true }]
	const result = restrictSchemaToModel({
		...emptySchema,
		model,
		actions: {
			targets: { hook: { type: 'webhook', name: 'hook', url: 'http://localhost' } },
			triggers: {
				watch: {
					type: 'watch',
					name: 'watch',
					entity: 'Author',
					target: 'hook',
					watch: select([{ unknown: 'asc' }, ...known, { author: { unknown: 'asc' } }]),
				},
			},
		},
	})
	expect(result.actions.triggers.watch).toMatchObject({ watch: select(known) })
})

test('triggers keep what the model has; a part whose arguments or fields are unknown is left out whole', () => {
	const target = 'hook'
	const targets: Actions.Schema['targets'] = { hook: { type: 'webhook', name: target, url: 'http://localhost' } }
	const result = restrictSchemaToModel({
		...emptySchema,
		model,
		actions: {
			targets,
			triggers: {
				gone: { type: 'basic', name: 'gone', entity: 'Unknown', target, create: true, delete: true, update: true },
				basic: {
					type: 'basic',
					name: 'basic',
					entity: 'Article',
					target,
					create: true,
					delete: false,
					update: ['unknown'],
					selection: ['title', 'unknown'],
				},
				watch: {
					type: 'watch',
					name: 'watch',
					entity: 'Author',
					target,
					watch: ['name', ['articles', {}, ['title', 'unknown']], ['unknown', {}, ['id']]],
					selection: ['id', ['articles', { filter: { unknown: { eq: 1 } } }, ['title']], ['articles', {}, ['unknown']]],
				},
			},
		},
	})
	expect(SchemaValidator.validate(result)).toStrictEqual([])
	expect(result.actions).toStrictEqual({
		targets,
		triggers: {
			basic: { type: 'basic', name: 'basic', entity: 'Article', target, create: true, delete: false, update: false, selection: ['title'] },
			watch: { type: 'watch', name: 'watch', entity: 'Author', target, watch: ['name', ['articles', {}, ['title']]], selection: ['id'] },
		},
	})
})
