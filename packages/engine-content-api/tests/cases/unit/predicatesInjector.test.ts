import {
	FIELD_GUARD_KEY,
	MASKED_CELL_KEY,
	NOTHING_HIDDEN_KEY,
	PermissionFactory,
	PredicateFactory,
	PredicatesInjector,
	READ_GUARD_KEY,
	VariableInjector,
} from '../../../src/acl'
import { AclDefinition as acl, createSchema, PermissionsBuilder, SchemaBuilder, SchemaDefinition as def } from '@contember/schema-definition'
import { Acl, Input, Model } from '@contember/schema'
import { describe, it } from 'bun:test'
import { WhereOptimizer } from '../../../src/mapper/select/optimizer/WhereOptimizer'
import { ConditionOptimizer } from '../../../src/mapper/select/optimizer/ConditionOptimizer'
import { acceptFieldVisitor, AllowAllPermissionFactory } from '@contember/schema-utils'
import { testUuid } from '../../src/testUuid'
import { assert } from '../../src/assert'

const maskedCell = (where: Input.OptionalWhere, guard: Input.OptionalWhere): Input.OptionalWhere => ({ guard, where })

const schema = new SchemaBuilder()
	.enum('locale', ['cs', 'en'])
	.entity('Post', entityBuilder => entityBuilder.oneHasMany('locales', c => c.target('PostLocale')))
	.entity('PostLocale', entity =>
		entity
			.column('title', column => column.type(Model.ColumnType.String))
			.column('content', column => column.type(Model.ColumnType.String))
			.column('locale', column => column.type(Model.ColumnType.Enum, { enumName: 'locale' })))
	.buildSchema()

const permissions: Acl.Permissions = {
	Post: {
		predicates: {},
		operations: {
			read: {
				id: true,
				locales: true,
			},
		},
	},
	PostLocale: {
		predicates: {
			localePredicate: {
				locale: 'localeVariable',
			},
			localePredicate2: {
				locale: 'localeVariable',
			},
		},
		operations: {
			read: {
				id: 'localePredicate',
				title: 'localePredicate2',
				content: 'localePredicate',
			},
		},
	},
}

describe('Predicates injector', () => {
	const variables: Acl.VariablesMap = {
		localeVariable: { in: ['cs'] },
	}
	it('injects predicate', () => {
		const injector = new PredicatesInjector(
			schema,
			new PredicateFactory(permissions, schema, new VariableInjector(schema, variables)),
		)
		const result = injector.inject(schema.entities['PostLocale'], {})

		assert.deepStrictEqual(result, {
			locale: { in: ['cs'] },
		})
	})

	it('merges predicate with explicit where', () => {
		const injector = new PredicatesInjector(
			schema,
			new PredicateFactory(permissions, schema, new VariableInjector(schema, variables)),
		)
		const result = injector.inject(schema.entities['PostLocale'], { id: { in: [1, 2] } })

		assert.deepStrictEqual(result, {
			and: [
				{
					id: { in: [1, 2] },
				},
				{
					locale: { in: ['cs'] },
				},
			],
		})
	})

	it('injects predicate to where', () => {
		const injector = new PredicatesInjector(
			schema,
			new PredicateFactory(permissions, schema, new VariableInjector(schema, variables)),
		)

		const result = injector.inject(schema.entities['PostLocale'], { title: { eq: 'abc' } })

		assert.deepStrictEqual(result, {
			and: [{ [MASKED_CELL_KEY]: [maskedCell({ title: { eq: 'abc' } }, { locale: { in: ['cs'] } })] }, { locale: { in: ['cs'] } }],
		})
	})

	it('keeps the cell guard of an empty field condition', () => {
		const injector = new PredicatesInjector(
			schema,
			new PredicateFactory(permissions, schema, new VariableInjector(schema, variables)),
		)

		const result = injector.inject(schema.entities['PostLocale'], { title: {} })

		assert.deepStrictEqual(result, {
			and: [{ [MASKED_CELL_KEY]: [maskedCell({ title: {} }, { locale: { in: ['cs'] } })] }, { locale: { in: ['cs'] } }],
		})
	})
})

namespace DeepFilterModel {
	export const readerRole = acl.createRole('reader')

	@acl.allow(readerRole, {
		when: { isPublished: { eq: true } },
		read: ['coverPhoto'],
	})
	export class Article {
		isPublished = def.boolColumn()
		title = def.stringColumn()
		coverPhoto = def.manyHasOne(ImageUse, 'articles')
	}

	@acl.allow(readerRole, {
		when: { articles: acl.canRead('coverPhoto') },
		read: true,
	})
	export class ImageUse {
		articles = def.oneHasMany(Article, 'coverPhoto')
		image = def.manyHasOne(Image, 'uses')
	}

	@acl.allow(readerRole, {
		when: { uses: acl.canRead('image') },
		read: true,
	})
	export class Image {
		uses = def.oneHasMany(ImageUse, 'image')
		url = def.stringColumn()
		tags = def.manyHasMany(Tag)
	}

	@acl.allow(readerRole, {
		read: true,
	})
	export class Tag {
		label = def.stringColumn()
	}
}

describe('predicates injector elimination', () => {
	const schema = createSchema(DeepFilterModel)
	const permissions = new PermissionFactory().create(schema, ['reader'])

	const injector = new PredicatesInjector(
		schema.model,
		new PredicateFactory(permissions, schema.model, new VariableInjector(schema.model, {})),
	)
	it('eliminates predicates in where', () => {
		const injected = injector.inject(schema.model.entities.Article, {
			coverPhoto: { image: { tags: { label: { eq: 'foo' } } } },
		})
		const optimizer = new WhereOptimizer(schema.model, new ConditionOptimizer())
		const result = optimizer.optimize(injected, schema.model.entities.Article)

		assert.deepStrictEqual(result, { and: [{ coverPhoto: { image: { tags: { label: { eq: 'foo' } } } } }, { isPublished: { eq: true } }] })
	})

	it('keeps sibling row predicate on to-many back-reference filter, eliminates the own row predicate', () => {
		const relation = acceptFieldVisitor(schema.model, schema.model.entities.Article, 'coverPhoto', {
			visitColumn: () => {
				throw new Error()
			},
			visitRelation: ctx => ctx,
		})
		// Pass ancestorPath to indicate Article->coverPhoto is in our traversal path
		const ancestorPath = [relation]
		const injected = injector.inject(
			schema.model.entities.ImageUse,
			{
				articles: { id: { in: [testUuid(1)] } },
			},
			relation,
			ancestorPath,
		)

		// SECURITY: `articles` (ImageUse -> oneHasMany Article) is a TO-MANY back-hop, so the user
		// filter reaches sibling Articles that are NOT guaranteed readable — their row predicate
		// { isPublished: true } MUST be kept as the hop's read guard (previously wrongly dropped to { id: always }).
		// ImageUse's own predicate reduces to an already-verified ancestor witness, so that
		// ACL-derived back-reference can still be eliminated without inspecting a sibling.
		assert.deepStrictEqual(injected, {
			and: [
				{
					articles: {
						id: { in: [testUuid(1)] },
						[READ_GUARD_KEY]: { isPublished: { eq: true } },
					},
				},
				{
					id: { always: true },
				},
			],
		})
	})
})

// Self-referencing model to test edge cases
namespace SelfReferencingModel {
	export const readerRole = acl.createRole('reader')

	@acl.allow(readerRole, {
		when: { isActive: { eq: true } },
		read: true,
	})
	export class Category {
		name = def.stringColumn()
		isActive = def.boolColumn()
		parent = def.manyHasOne(Category, 'children')
		children = def.oneHasMany(Category, 'parent')
	}
}

// Model with multiple relations between same entities
namespace MultipleRelationsModel {
	export const readerRole = acl.createRole('reader')

	@acl.allow(readerRole, {
		when: { isPublished: { eq: true } },
		read: true,
	})
	export class Article {
		title = def.stringColumn()
		isPublished = def.boolColumn()
		author = def.manyHasOne(Person, 'authoredArticles')
		editor = def.manyHasOne(Person, 'editedArticles')
	}

	@acl.allow(readerRole, {
		when: { isActive: { eq: true } },
		read: true,
	})
	export class Person {
		name = def.stringColumn()
		isActive = def.boolColumn()
		authoredArticles = def.oneHasMany(Article, 'author')
		editedArticles = def.oneHasMany(Article, 'editor')
	}
}

describe('predicates injector - self referencing relations', () => {
	const schema = createSchema(SelfReferencingModel)
	const permissions = new PermissionFactory().create(schema, ['reader'])

	const injector = new PredicatesInjector(
		schema.model,
		new PredicateFactory(permissions, schema.model, new VariableInjector(schema.model, {})),
	)

	// Helper to get relation context and ancestors for Category -> children -> Category
	const getChildrenContext = () => {
		const relation = acceptFieldVisitor(schema.model, schema.model.entities.Category, 'children', {
			visitColumn: () => {
				throw new Error()
			},
			visitRelation: ctx => ctx,
		})
		const ancestorPath = [relation] // Path contains the relation we traversed
		return { relation, ancestorPath }
	}

	it('should handle back-reference inside OR block', () => {
		const { relation, ancestorPath } = getChildrenContext()

		const injected = injector.inject(
			schema.model.entities.Category,
			{
				or: [
					{ parent: { name: { eq: 'Root' } } },
					{ name: { eq: 'Special' } },
				],
			},
			relation,
			ancestorPath,
		)

		assert.deepStrictEqual(injected, {
			and: [
				{
					or: [
						{ parent: { name: { eq: 'Root' } } },
						{ name: { eq: 'Special' } },
					],
				},
				{ isActive: { eq: true } },
			],
		})
	})

	it('should handle back-reference inside AND block', () => {
		const { relation, ancestorPath } = getChildrenContext()

		const injected = injector.inject(
			schema.model.entities.Category,
			{
				and: [
					{ parent: { name: { eq: 'Root' } } },
					{ name: { contains: 'test' } },
				],
			},
			relation,
			ancestorPath,
		)

		assert.deepStrictEqual(injected, {
			and: [
				{
					and: [
						{ parent: { name: { eq: 'Root' } } },
						{ name: { contains: 'test' } },
					],
				},
				{ isActive: { eq: true } },
			],
		})
	})

	it('should handle back-reference inside NOT block', () => {
		const { relation, ancestorPath } = getChildrenContext()

		const injected = injector.inject(
			schema.model.entities.Category,
			{
				not: { parent: { name: { eq: 'Excluded' } } },
			},
			relation,
			ancestorPath,
		)

		assert.deepStrictEqual(injected, {
			and: [
				{
					not: { parent: { name: { eq: 'Excluded' } } },
				},
				{ isActive: { eq: true } },
			],
		})
	})

	it('should handle mix of back-reference and forward-reference at same level', () => {
		const { relation, ancestorPath } = getChildrenContext()

		const injected = injector.inject(
			schema.model.entities.Category,
			{
				parent: { name: { eq: 'Root' } },
				children: { name: { eq: 'Grandchild' } },
			},
			relation,
			ancestorPath,
		)

		assert.deepStrictEqual(injected, {
			and: [
				{
					parent: { name: { eq: 'Root' } },
					children: { name: { eq: 'Grandchild' }, [READ_GUARD_KEY]: { isActive: { eq: true } } },
				},
				{ isActive: { eq: true } },
			],
		})
	})

	it('should handle empty filter on back-reference relation', () => {
		const { relation, ancestorPath } = getChildrenContext()

		const injected = injector.inject(
			schema.model.entities.Category,
			{
				parent: {},
			},
			relation,
			ancestorPath,
		)

		// Empty filter stays empty - back-reference simplification only affects predicates
		assert.deepStrictEqual(injected, {
			and: [
				{ parent: {} },
				{ isActive: { eq: true } },
			],
		})
	})

	it('should NOT simplify forward reference in self-referencing relation', () => {
		const { relation, ancestorPath } = getChildrenContext()

		const injected = injector.inject(
			schema.model.entities.Category,
			{
				children: { name: { eq: 'Grandchild' } },
			},
			relation,
			ancestorPath,
		)

		assert.deepStrictEqual(injected, {
			and: [
				{
					children: { name: { eq: 'Grandchild' }, [READ_GUARD_KEY]: { isActive: { eq: true } } },
				},
				{ isActive: { eq: true } },
			],
		})
	})

	it('should NOT eliminate predicate for self-referencing - children have their own predicate', () => {
		const { relation, ancestorPath } = getChildrenContext()

		// Query child categories with a filter
		const injected = injector.inject(
			schema.model.entities.Category,
			{
				name: { eq: 'test' },
			},
			relation,
			ancestorPath,
		)

		// The child Category should still have its own predicate { isActive: true }
		// It should NOT be replaced with { id: { always: true } }
		assert.deepStrictEqual(injected, {
			and: [
				{ name: { eq: 'test' } },
				{ isActive: { eq: true } },
			],
		})
	})

	it('should preserve user filter when filtering on parent relation', () => {
		const { relation, ancestorPath } = getChildrenContext()

		// Query child categories with filter on parent (back-reference)
		const injected = injector.inject(
			schema.model.entities.Category,
			{
				parent: { id: { in: [testUuid(1)] } },
			},
			relation,
			ancestorPath,
		)

		// User's filter { parent: { id: ... } } should be preserved
		// The nested parent predicate can be simplified since we came from parent
		assert.deepStrictEqual(injected, {
			and: [
				{
					parent: { id: { in: [testUuid(1)] } },
				},
				{ isActive: { eq: true } },
			],
		})
	})
})

describe('predicates injector - multiple relations between entities', () => {
	const schema = createSchema(MultipleRelationsModel)
	const permissions = new PermissionFactory().create(schema, ['reader'])

	const injector = new PredicatesInjector(
		schema.model,
		new PredicateFactory(permissions, schema.model, new VariableInjector(schema.model, {})),
	)

	it('should NOT eliminate predicate when filtering on different relation than we came from', () => {
		// We came from Person via authoredArticles relation
		const relation = acceptFieldVisitor(schema.model, schema.model.entities.Person, 'authoredArticles', {
			visitColumn: () => {
				throw new Error()
			},
			visitRelation: ctx => ctx,
		})
		const ancestorPath = [relation]

		// Query articles with filter on editor (different relation to Person)
		const injected = injector.inject(
			schema.model.entities.Article,
			{
				editor: { name: { eq: 'John' } },
			},
			relation,
			ancestorPath,
		)

		// Editor filter should have full predicate (not simplified)
		// because we came via author, not editor
		assert.deepStrictEqual(injected, {
			and: [
				{
					editor: { name: { eq: 'John' }, [READ_GUARD_KEY]: { isActive: { eq: true } } },
				},
				{ isPublished: { eq: true } },
			],
		})
	})

	it('should eliminate predicate only for the relation we came from', () => {
		// We came from Person via authoredArticles relation
		const relation = acceptFieldVisitor(schema.model, schema.model.entities.Person, 'authoredArticles', {
			visitColumn: () => {
				throw new Error()
			},
			visitRelation: ctx => ctx,
		})
		const ancestorPath = [relation]

		// Query articles with filter on author (same relation we came from)
		const injected = injector.inject(
			schema.model.entities.Article,
			{
				author: { name: { eq: 'John' } },
			},
			relation,
			ancestorPath,
		)

		// Author filter should have simplified predicate
		// because we came via author
		assert.deepStrictEqual(injected, {
			and: [
				{
					author: { name: { eq: 'John' } },
				},
				{ isPublished: { eq: true } },
			],
		})
	})
})

describe('predicates injector - non back-reference filter', () => {
	const schema = createSchema(DeepFilterModel)
	const permissions = new PermissionFactory().create(schema, ['reader'])

	const injector = new PredicatesInjector(
		schema.model,
		new PredicateFactory(permissions, schema.model, new VariableInjector(schema.model, {})),
	)

	it('should NOT eliminate predicate when filtering on unrelated relation', () => {
		// We came from Article via coverPhoto
		const relation = acceptFieldVisitor(schema.model, schema.model.entities.Article, 'coverPhoto', {
			visitColumn: () => {
				throw new Error()
			},
			visitRelation: ctx => ctx,
		})
		const ancestorPath = [relation]

		// Query ImageUse with filter on image (not the back-reference)
		const injected = injector.inject(
			schema.model.entities.ImageUse,
			{
				image: { url: { eq: 'test.jpg' } },
			},
			relation,
			ancestorPath,
		)

		// The ACL-derived back-references reduce to already-verified ancestor witnesses.
		assert.deepStrictEqual(injected, {
			and: [
				{
					image: { url: { eq: 'test.jpg' }, [READ_GUARD_KEY]: { id: { always: true } } },
				},
				{ id: { always: true } },
			],
		})
	})
})

// Multi-level back-reference model for testing deep ancestry
namespace MultiLevelModel {
	export const readerRole = acl.createRole('reader')

	@acl.allow(readerRole, {
		when: { isActive: { eq: true } },
		read: true,
	})
	export class Company {
		name = def.stringColumn()
		isActive = def.boolColumn()
		departments = def.oneHasMany(Department, 'company')
	}

	@acl.allow(readerRole, {
		when: { company: { isActive: { eq: true } } },
		read: true,
	})
	export class Department {
		name = def.stringColumn()
		company = def.manyHasOne(Company, 'departments')
		employees = def.oneHasMany(Employee, 'department')
	}

	@acl.allow(readerRole, {
		when: { department: { company: { isActive: { eq: true } } } },
		read: true,
	})
	export class Employee {
		name = def.stringColumn()
		department = def.manyHasOne(Department, 'employees')
	}
}

describe('predicates injector - multi-level back-reference', () => {
	const schema = createSchema(MultiLevelModel)
	const permissions = new PermissionFactory().create(schema, ['reader'])

	const injector = new PredicatesInjector(
		schema.model,
		new PredicateFactory(permissions, schema.model, new VariableInjector(schema.model, {})),
	)

	// Helper to build ancestor path for Company -> departments -> Department -> employees -> Employee
	const buildEmployeePath = () => {
		const companyDepartmentsRelation = acceptFieldVisitor(schema.model, schema.model.entities.Company, 'departments', {
			visitColumn: () => {
				throw new Error()
			},
			visitRelation: ctx => ctx,
		})
		const departmentEmployeesRelation = acceptFieldVisitor(schema.model, schema.model.entities.Department, 'employees', {
			visitColumn: () => {
				throw new Error()
			},
			visitRelation: ctx => ctx,
		})
		return {
			relation: departmentEmployeesRelation,
			ancestorPath: [companyDepartmentsRelation, departmentEmployeesRelation],
		}
	}

	it('should simplify predicate when ancestor entity is in the path', () => {
		// Simulating: Company -> departments -> Department -> employees -> Employee
		// Employee has predicate: { department: { company: { isActive: true } } }
		const { relation, ancestorPath } = buildEmployeePath()

		const injected = injector.inject(schema.model.entities.Employee, {}, relation, ancestorPath)

		// The predicate { department: { company: { isActive: true } } } is simplified because:
		// 1. department is back-reference (we came from Department via employees)
		// 2. Department->employees is in ancestorPath with targetRelation='department'
		// 3. Since Department was already verified (its predicate includes company.isActive check),
		//    the entire department predicate becomes { id: always }
		assert.deepStrictEqual(injected, {
			department: { id: { always: true } },
		})
	})

	it('should simplify Department predicate when Company is ancestor', () => {
		// Simulating: Company -> departments -> Department
		// Department has predicate: { company: { isActive: true } }

		const relation = acceptFieldVisitor(schema.model, schema.model.entities.Company, 'departments', {
			visitColumn: () => {
				throw new Error()
			},
			visitRelation: ctx => ctx,
		})
		const ancestorPath = [relation]

		const injected = injector.inject(schema.model.entities.Department, {}, relation, ancestorPath)

		// company is back-reference matching Company->departments in path -> simplify
		assert.deepStrictEqual(injected, {
			company: { id: { always: true } },
		})
	})

	it('should NOT simplify when filtering via non-ancestor relation', () => {
		// If we query Employee directly (not through Company->Department chain)
		// the predicate should NOT be simplified — it is applied verbatim.
		// Relation hops inside the predicate are the author's rule (as-definer semantics),
		// so Department's/Company's own read predicates are NOT re-applied inside it.
		const injected = injector.inject(schema.model.entities.Employee, {})

		assert.deepStrictEqual(injected, {
			department: { company: { isActive: { eq: true } } },
		})
	})

	it('should handle user filter combined with multi-level back-reference', () => {
		const { relation, ancestorPath } = buildEmployeePath()

		const injected = injector.inject(
			schema.model.entities.Employee,
			{
				name: { eq: 'Alice' },
			},
			relation,
			ancestorPath,
		)

		// User filter preserved, predicate simplified (Department is back-reference,
		// so entire department predicate becomes { id: always })
		assert.deepStrictEqual(injected, {
			and: [
				{ name: { eq: 'Alice' } },
				{ department: { id: { always: true } } },
			],
		})
	})

	it('should NOT simplify predicate for entity not in ancestors', () => {
		// Query: Company -> departments -> Department with filter on employees
		const relation = acceptFieldVisitor(schema.model, schema.model.entities.Company, 'departments', {
			visitColumn: () => {
				throw new Error()
			},
			visitRelation: ctx => ctx,
		})
		const ancestorPath = [relation] // Only Company->departments, not Department->employees

		// Query Department with filter on employees
		const injected = injector.inject(
			schema.model.entities.Department,
			{
				employees: { name: { eq: 'Alice' } },
			},
			relation,
			ancestorPath,
		)

		// employees is NOT back-reference (we came via Company->departments, not via employees)
		// Inside employees filter, Employee.department IS a back-reference because we're
		// traversing Department->employees->Employee and the ancestorPath grows to include
		// the employees relation context
		// So Employee predicate { department: { company: ... } } gets simplified:
		// - department becomes { id: always } because it matches the traversal
		assert.deepStrictEqual(injected, {
			and: [
				{
					employees: { name: { eq: 'Alice' }, [READ_GUARD_KEY]: { department: { id: { always: true } } } },
				},
				{ company: { id: { always: true } } },
			],
		})
	})
})

// Edge case: Company with subsidiaries (self-reference) where we must NOT
// incorrectly simplify predicates for different instances of the same entity
namespace SubsidiaryModel {
	export const readerRole = acl.createRole('reader')

	@acl.allow(readerRole, {
		when: { isActive: { eq: true } },
		read: true,
	})
	export class Company {
		name = def.stringColumn()
		isActive = def.boolColumn()
		subsidiaries = def.oneHasMany(Company, 'parent')
		parent = def.manyHasOne(Company, 'subsidiaries')
		departments = def.oneHasMany(Department, 'company')
	}

	@acl.allow(readerRole, {
		// Department's predicate checks its company's isActive
		when: { company: { isActive: { eq: true } } },
		read: true,
	})
	export class Department {
		name = def.stringColumn()
		company = def.manyHasOne(Company, 'departments')
	}
}

describe('predicates injector - subsidiary edge case', () => {
	const schema = createSchema(SubsidiaryModel)
	const permissions = new PermissionFactory().create(schema, ['reader'])

	const injector = new PredicatesInjector(
		schema.model,
		new PredicateFactory(permissions, schema.model, new VariableInjector(schema.model, {})),
	)

	it('should NOT simplify predicate when traversing through different Company instance', () => {
		// Query path: Company[root] -> subsidiaries -> Company[subsidiary] -> departments -> Department
		// Department's predicate: { company: { isActive: true } }
		// The "company" in the predicate refers to Company[subsidiary], NOT Company[root]
		// So we MUST check isActive on the subsidiary, not assume it's verified

		// Build the path: Company -> subsidiaries -> Company -> departments
		const companySubsidiariesRelation = acceptFieldVisitor(schema.model, schema.model.entities.Company, 'subsidiaries', {
			visitColumn: () => {
				throw new Error()
			},
			visitRelation: ctx => ctx,
		})
		const companyDepartmentsRelation = acceptFieldVisitor(schema.model, schema.model.entities.Company, 'departments', {
			visitColumn: () => {
				throw new Error()
			},
			visitRelation: ctx => ctx,
		})

		// Path represents: root Company -> subsidiaries (to subsidiary Company) -> departments (to Department)
		const ancestorPath = [companySubsidiariesRelation, companyDepartmentsRelation]

		const injected = injector.inject(schema.model.entities.Department, {}, companyDepartmentsRelation, ancestorPath)

		// Department's predicate { company: { isActive: true } }:
		// - "company" relation points to Company[subsidiary]
		// - Company[subsidiary] was traversed via "departments" relation
		// - In ancestorPath, Company->departments has targetRelation='company'
		// - So this IS a back-reference to the subsidiary Company
		// Therefore it gets simplified
		assert.deepStrictEqual(injected, {
			company: { id: { always: true } },
		})
	})

	it('should correctly handle predicate when Company in predicate is NOT in path', () => {
		// Query Department directly (not through Company chain)
		// Department's predicate: { company: { isActive: true } }
		// Since we didn't traverse through Company, the predicate MUST be fully applied —
		// verbatim, without re-applying Company's own predicate inside it (as-definer semantics)

		const injected = injector.inject(schema.model.entities.Department, {})

		assert.deepStrictEqual(injected, {
			company: { isActive: { eq: true } },
		})
	})

	it('should NOT confuse root Company with subsidiary Company in nested predicates', () => {
		// Query: Company[root] -> subsidiaries -> Company[subsidiary]
		// Company predicate: { isActive: true }
		// When querying subsidiaries, we must check EACH subsidiary's isActive

		const companySubsidiariesRelation = acceptFieldVisitor(schema.model, schema.model.entities.Company, 'subsidiaries', {
			visitColumn: () => {
				throw new Error()
			},
			visitRelation: ctx => ctx,
		})

		const ancestorPath = [companySubsidiariesRelation]

		// Query subsidiary Companies with a filter
		const injected = injector.inject(
			schema.model.entities.Company,
			{
				name: { eq: 'Sub Co' },
			},
			companySubsidiariesRelation,
			ancestorPath,
		)

		// Subsidiary Company is NOT a back-reference (subsidiaries != parent)
		// So the full predicate { isActive: true } must be applied
		assert.deepStrictEqual(injected, {
			and: [
				{ name: { eq: 'Sub Co' } },
				{ isActive: { eq: true } },
			],
		})
	})

	it('should simplify only when filtering back through parent relation', () => {
		// Query: Company[root] -> subsidiaries -> Company[subsidiary]
		// with filter on parent (back to root)

		const companySubsidiariesRelation = acceptFieldVisitor(schema.model, schema.model.entities.Company, 'subsidiaries', {
			visitColumn: () => {
				throw new Error()
			},
			visitRelation: ctx => ctx,
		})

		const ancestorPath = [companySubsidiariesRelation]

		// Query subsidiary with filter on parent (the back-reference)
		const injected = injector.inject(
			schema.model.entities.Company,
			{
				parent: { name: { eq: 'Root Co' } },
			},
			companySubsidiariesRelation,
			ancestorPath,
		)

		// Parent IS a back-reference (subsidiaries.targetRelation = parent)
		// So parent predicate gets simplified
		assert.deepStrictEqual(injected, {
			and: [
				{
					parent: { name: { eq: 'Root Co' } }, // Parent Company predicate simplified
				},
				{ isActive: { eq: true } }, // Subsidiary's own predicate still applied
			],
		})
	})
})

// SECURITY TEST: Child predicate checks DIFFERENT field than parent predicate
// This tests the scenario where simplification would be INCORRECT
namespace InconsistentPredicateModel {
	export const readerRole = acl.createRole('reader')

	@acl.allow(readerRole, {
		// Company predicate checks isActive
		when: { isActive: { eq: true } },
		read: true,
	})
	export class Company {
		name = def.stringColumn()
		isActive = def.boolColumn()
		departments = def.oneHasMany(Department, 'company')
	}

	@acl.allow(readerRole, {
		// Department predicate checks company.isActive (consistent with Company predicate)
		when: { company: { isActive: { eq: true } } },
		read: true,
	})
	export class Department {
		name = def.stringColumn()
		company = def.manyHasOne(Company, 'departments')
		employees = def.oneHasMany(Employee, 'department')
	}

	@acl.allow(readerRole, {
		// SECURITY CONCERN: Employee predicate checks company.NAME, not company.isActive!
		// This is DIFFERENT from what Company's predicate checks.
		// If we simplify this predicate just because we came through Company,
		// we would skip the name='Acme' check, exposing employees of other companies!
		when: { department: { company: { name: { eq: 'Acme' } } } },
		read: true,
	})
	export class Employee {
		name = def.stringColumn()
		department = def.manyHasOne(Department, 'employees')
	}
}

describe('predicates injector - SECURITY: inconsistent predicates must NOT be simplified', () => {
	const schema = createSchema(InconsistentPredicateModel)
	const permissions = new PermissionFactory().create(schema, ['reader'])

	const injector = new PredicatesInjector(
		schema.model,
		new PredicateFactory(permissions, schema.model, new VariableInjector(schema.model, {})),
	)

	it('should NOT simplify Employee predicate when it checks DIFFERENT field than Company predicate', () => {
		// Query path: Company -> departments -> Department -> employees -> Employee
		// Company predicate: { isActive: true } - verified when querying Company
		// Employee predicate: { department: { company: { name: 'Acme' } } } - checks DIFFERENT field!
		//
		// SECURITY: The name='Acme' condition MUST be preserved (not simplified) —
		// Employee itself is not a back-reference, so its predicate is applied verbatim.

		const companyDepartmentsRelation = acceptFieldVisitor(schema.model, schema.model.entities.Company, 'departments', {
			visitColumn: () => {
				throw new Error()
			},
			visitRelation: ctx => ctx,
		})
		const departmentEmployeesRelation = acceptFieldVisitor(schema.model, schema.model.entities.Department, 'employees', {
			visitColumn: () => {
				throw new Error()
			},
			visitRelation: ctx => ctx,
		})

		const ancestorPath = [companyDepartmentsRelation, departmentEmployeesRelation]

		const injected = injector.inject(schema.model.entities.Employee, {}, departmentEmployeesRelation, ancestorPath)

		assert.deepStrictEqual(injected, {
			department: { company: { name: { eq: 'Acme' } } },
		})
	})

	it('direct Employee query: predicate is applied verbatim (as-definer, no nested re-application)', () => {
		// Query Employee DIRECTLY (not through Company -> Department path).
		// The predicate is the author's rule: its relation hops are NOT additionally
		// guarded by Department's/Company's own read predicates (as-definer semantics).

		const injected = injector.inject(schema.model.entities.Employee, {})

		assert.deepStrictEqual(injected, {
			department: { company: { name: { eq: 'Acme' } } },
		})
	})

	it('user filter on back-reference: Company predicate CAN be simplified (already verified at root)', () => {
		// Query: Company -> departments -> Department
		// User filter: { company: { name: { eq: 'Test' } } }
		//
		// The Company was already verified at root level (isActive=true).
		// The user's filter traverses back to that same Company.
		// So Company's predicate CAN be simplified inside the user filter.
		// This is NOT a security issue - the Company is the same one we already verified.

		const relation = acceptFieldVisitor(schema.model, schema.model.entities.Company, 'departments', {
			visitColumn: () => {
				throw new Error()
			},
			visitRelation: ctx => ctx,
		})
		const ancestorPath = [relation]

		const injected = injector.inject(
			schema.model.entities.Department,
			{
				company: { name: { eq: 'Test' } },
			},
			relation,
			ancestorPath,
		)

		// The user's filter { company: { name: 'Test' } } is preserved
		// Company's predicate inside user filter is simplified (already verified)
		// Department's own predicate is also simplified (references same verified Company)
		assert.deepStrictEqual(injected, {
			and: [
				{
					company: { name: { eq: 'Test' } }, // Company predicate simplified - already verified
				},
				{
					company: { id: { always: true } }, // Department predicate simplified (duplicates optimized away)
				},
			],
		})
	})
})

// Many-to-many relation model
namespace ManyToManyModel {
	export const readerRole = acl.createRole('reader')

	@acl.allow(readerRole, {
		when: { isPublished: { eq: true } },
		read: true,
	})
	export class Post {
		title = def.stringColumn()
		isPublished = def.boolColumn()
		tags = def.manyHasMany(Tag, 'posts')
	}

	@acl.allow(readerRole, {
		when: { isActive: { eq: true } },
		read: true,
	})
	export class Tag {
		name = def.stringColumn()
		isActive = def.boolColumn()
		posts = def.manyHasManyInverse(Post, 'tags')
	}
}

describe('predicates injector - many-to-many relations', () => {
	const schema = createSchema(ManyToManyModel)
	const permissions = new PermissionFactory().create(schema, ['reader'])

	const injector = new PredicatesInjector(
		schema.model,
		new PredicateFactory(permissions, schema.model, new VariableInjector(schema.model, {})),
	)

	const getOwningContext = () => {
		const relation = acceptFieldVisitor(schema.model, schema.model.entities.Post, 'tags', {
			visitColumn: () => {
				throw new Error()
			},
			visitRelation: ctx => ctx,
		})
		return { relation, ancestorPath: [relation] }
	}

	const getInverseContext = () => {
		const relation = acceptFieldVisitor(schema.model, schema.model.entities.Tag, 'posts', {
			visitColumn: () => {
				throw new Error()
			},
			visitRelation: ctx => ctx,
		})
		return { relation, ancestorPath: [relation] }
	}

	it('should apply Tag predicate when traversing Post -> tags (owning side)', () => {
		const { relation, ancestorPath } = getOwningContext()
		const injected = injector.inject(schema.model.entities.Tag, {}, relation, ancestorPath)

		assert.deepStrictEqual(injected, {
			isActive: { eq: true },
		})
	})

	it('should apply Post predicate when traversing Tag -> posts (inverse side)', () => {
		const { relation, ancestorPath } = getInverseContext()
		const injected = injector.inject(schema.model.entities.Post, {}, relation, ancestorPath)

		assert.deepStrictEqual(injected, {
			isPublished: { eq: true },
		})
	})

	it('should KEEP Post predicate when filtering back via posts (m:n inverse back-hop reaches unreadable siblings)', () => {
		const { relation, ancestorPath } = getOwningContext()

		const injected = injector.inject(
			schema.model.entities.Tag,
			{
				posts: { title: { eq: 'Hello' } },
			},
			relation,
			ancestorPath,
		)

		// SECURITY: Tag.posts is a TO-MANY (manyHasManyInverse) back-hop. It reaches sibling Posts
		// sharing the tag, which are NOT guaranteed readable, so Post's row predicate
		// { isPublished: true } MUST be kept as the hop's read guard (previously wrongly dropped to { id: always }).
		assert.deepStrictEqual(injected, {
			and: [
				{
					posts: { title: { eq: 'Hello' }, [READ_GUARD_KEY]: { isPublished: { eq: true } } },
				},
				{ isActive: { eq: true } },
			],
		})
	})

	it('should KEEP Tag predicate when filtering back via tags (m:n owning back-hop reaches unreadable siblings)', () => {
		const { relation, ancestorPath } = getInverseContext()

		const injected = injector.inject(
			schema.model.entities.Post,
			{
				tags: { name: { eq: 'featured' } },
			},
			relation,
			ancestorPath,
		)

		// SECURITY: Post.tags is a TO-MANY (manyHasManyOwning) back-hop. It reaches sibling Tags
		// shared across posts, which are NOT guaranteed readable, so Tag's row predicate
		// { isActive: true } MUST be kept as the hop's read guard (previously wrongly dropped to { id: always }).
		assert.deepStrictEqual(injected, {
			and: [
				{
					tags: { name: { eq: 'featured' }, [READ_GUARD_KEY]: { isActive: { eq: true } } },
				},
				{ isPublished: { eq: true } },
			],
		})
	})
})

// SECURITY TEST: a field whose read predicate is stricter than the row-level predicate.
// The row-level (primary) predicate is the OR-union of all field predicates, so any field
// with its own predicate is stricter than the row union. When such a field is used in
// a back-referenced filter, its cell-level predicate must NOT be dropped by the
// back-reference simplification — otherwise row presence becomes an oracle on a field
// the user cannot read.
namespace CellLevelPredicateModel {
	export const readerRole = acl.createRole('reader')

	@acl.allow(readerRole, {
		when: { isPublished: { eq: true } },
		read: ['name', 'parent', 'children'],
	})
	@acl.allow(readerRole, {
		when: { secretVisible: { eq: true } },
		read: ['secret'],
	})
	export class Category {
		name = def.stringColumn()
		secret = def.stringColumn()
		isPublished = def.boolColumn()
		secretVisible = def.boolColumn()
		parent = def.manyHasOne(Category, 'children')
		children = def.oneHasMany(Category, 'parent')
	}
}

describe('predicates injector - SECURITY: cell-level predicates on back-reference', () => {
	const schema = createSchema(CellLevelPredicateModel)
	const permissions = new PermissionFactory().create(schema, ['reader'])

	const injector = new PredicatesInjector(
		schema.model,
		new PredicateFactory(permissions, schema.model, new VariableInjector(schema.model, {})),
	)

	const getChildrenContext = () => {
		const relation = acceptFieldVisitor(schema.model, schema.model.entities.Category, 'children', {
			visitColumn: () => {
				throw new Error()
			},
			visitRelation: ctx => ctx,
		})
		return { relation, ancestorPath: [relation] }
	}

	it('keeps cell-level predicate of the filtered field on a simplified back-reference', () => {
		const { relation, ancestorPath } = getChildrenContext()

		const injected = injector.inject(
			schema.model.entities.Category,
			{
				parent: { secret: { eq: 'X' } },
			},
			relation,
			ancestorPath,
		)

		// The parent row-level predicate is simplified away (verified on the ancestor),
		// but the cell-level predicate of `secret` must stay — without it, the filter
		// would leak the value of an unreadable field through row presence
		assert.deepStrictEqual(injected, {
			and: [{
				parent: {
					[MASKED_CELL_KEY]: [maskedCell({ secret: { eq: 'X' } }, { secretVisible: { eq: true } })],
					[FIELD_GUARD_KEY]: { isPublished: { eq: true } },
				},
			}, { or: [{ isPublished: { eq: true } }, { secretVisible: { eq: true } }] }],
		})
	})

	it('keeps cell-level predicates of all filtered fields on a simplified back-reference', () => {
		const { relation, ancestorPath } = getChildrenContext()

		const injected = injector.inject(
			schema.model.entities.Category,
			{
				parent: { name: { eq: 'A' }, secret: { eq: 'X' } },
			},
			relation,
			ancestorPath,
		)

		// Both `name` and `secret` have predicates stricter than the row union,
		// so both cell-level predicates are enforced
		assert.deepStrictEqual(injected, {
			and: [{
				parent: {
					[MASKED_CELL_KEY]: [
						maskedCell({ name: { eq: 'A' } }, { isPublished: { eq: true } }),
						maskedCell({ secret: { eq: 'X' } }, { secretVisible: { eq: true } }),
					],
					[FIELD_GUARD_KEY]: { isPublished: { eq: true } },
				},
			}, { or: [{ isPublished: { eq: true } }, { secretVisible: { eq: true } }] }],
		})
	})

	it('still drops the row predicate when filtering on the primary only', () => {
		const { relation, ancestorPath } = getChildrenContext()

		const injected = injector.inject(
			schema.model.entities.Category,
			{
				parent: { id: { in: [testUuid(1)] } },
			},
			relation,
			ancestorPath,
		)

		// The primary's predicate IS the row-level predicate, already verified upstream
		assert.deepStrictEqual(injected, {
			and: [{ parent: { id: { in: [testUuid(1)] }, [FIELD_GUARD_KEY]: { isPublished: { eq: true } } } }, {
				or: [{ isPublished: { eq: true } }, { secretVisible: { eq: true } }],
			}],
		})
	})

	it('keeps cell-level predicate for a back-reference inside a root query filter', () => {
		// The full attack shape: listCategory(filter: { children: { parent: { secret: { eq: 'X' } } } })
		const injected = injector.inject(
			schema.model.entities.Category,
			{
				children: { parent: { secret: { eq: 'X' } } },
			},
		)

		assert.deepStrictEqual(injected, {
			and: [{
				children: {
					parent: {
						[MASKED_CELL_KEY]: [maskedCell({ secret: { eq: 'X' } }, { secretVisible: { eq: true } })],
						[FIELD_GUARD_KEY]: { isPublished: { eq: true } },
					},
					[READ_GUARD_KEY]: { or: [{ isPublished: { eq: true } }, { secretVisible: { eq: true } }] },
					[FIELD_GUARD_KEY]: { isPublished: { eq: true } },
				},
			}, { or: [{ isPublished: { eq: true } }, { secretVisible: { eq: true } }] }],
		})
	})

	it('keeps cell-level predicate on a simplified back-reference inside an or branch', () => {
		const { relation, ancestorPath } = getChildrenContext()

		const injected = injector.inject(
			schema.model.entities.Category,
			{
				or: [
					{ parent: { secret: { eq: 'X' } } },
					{ name: { eq: 'A' } },
				],
			},
			relation,
			ancestorPath,
		)

		// The guard of `secret` must be preserved inside the or branch as well
		assert.deepStrictEqual(injected, {
			and: [{
				or: [{
					parent: {
						[MASKED_CELL_KEY]: [maskedCell({ secret: { eq: 'X' } }, { secretVisible: { eq: true } })],
						[FIELD_GUARD_KEY]: { isPublished: { eq: true } },
					},
				}, { [MASKED_CELL_KEY]: [maskedCell({ name: { eq: 'A' } }, { isPublished: { eq: true } })] }],
			}, { or: [{ isPublished: { eq: true } }, { secretVisible: { eq: true } }] }],
		})
	})

	it('keeps cell-level predicate on a simplified back-reference inside a not branch', () => {
		const { relation, ancestorPath } = getChildrenContext()

		const injected = injector.inject(
			schema.model.entities.Category,
			{
				not: { parent: { secret: { eq: 'X' } } },
			},
			relation,
			ancestorPath,
		)

		assert.deepStrictEqual(injected, {
			and: [{
				not: {
					parent: {
						[MASKED_CELL_KEY]: [maskedCell({ secret: { eq: 'X' } }, { secretVisible: { eq: true } })],
						[FIELD_GUARD_KEY]: { isPublished: { eq: true } },
					},
				},
			}, { or: [{ isPublished: { eq: true } }, { secretVisible: { eq: true } }] }],
		})
	})

	it('keeps only the stricter field guard when filtering on a mix of row-covered and cell-level fields', () => {
		const { relation, ancestorPath } = getChildrenContext()

		const injected = injector.inject(
			schema.model.entities.Category,
			{
				parent: { id: { in: [testUuid(1)] }, secret: { eq: 'X' } },
			},
			relation,
			ancestorPath,
		)

		// `id` carries the row-level predicate (already verified upstream) and is filtered out,
		// `secret` is stricter and its cell-level guard must be enforced
		assert.deepStrictEqual(injected, {
			and: [{
				parent: {
					id: { in: [testUuid(1)] },
					[MASKED_CELL_KEY]: [maskedCell({ secret: { eq: 'X' } }, { secretVisible: { eq: true } })],
					[FIELD_GUARD_KEY]: { isPublished: { eq: true } },
				},
			}, { or: [{ isPublished: { eq: true } }, { secretVisible: { eq: true } }] }],
		})
	})
})

// SECURITY TEST: same as CellLevelPredicateModel, but the back-reference is a many-has-many
// relation — the cell-level guard must survive simplification on both the owning and the
// inverse traversal.
namespace CellLevelM2MModel {
	export const readerRole = acl.createRole('reader')

	@acl.allow(readerRole, {
		when: { isPublished: { eq: true } },
		read: ['title', 'tags'],
	})
	@acl.allow(readerRole, {
		when: { internalVisible: { eq: true } },
		read: ['internalNote'],
	})
	export class Post {
		title = def.stringColumn()
		internalNote = def.stringColumn()
		isPublished = def.boolColumn()
		internalVisible = def.boolColumn()
		tags = def.manyHasMany(Tag, 'posts')
	}

	@acl.allow(readerRole, {
		when: { isActive: { eq: true } },
		read: ['name', 'posts'],
	})
	@acl.allow(readerRole, {
		when: { secretVisible: { eq: true } },
		read: ['secret'],
	})
	export class Tag {
		name = def.stringColumn()
		secret = def.stringColumn()
		isActive = def.boolColumn()
		secretVisible = def.boolColumn()
		posts = def.manyHasManyInverse(Post, 'tags')
	}
}

describe('predicates injector - SECURITY: cell-level predicates on many-to-many back-reference', () => {
	const schema = createSchema(CellLevelM2MModel)
	const permissions = new PermissionFactory().create(schema, ['reader'])

	const injector = new PredicatesInjector(
		schema.model,
		new PredicateFactory(permissions, schema.model, new VariableInjector(schema.model, {})),
	)

	const getOwningContext = () => {
		const relation = acceptFieldVisitor(schema.model, schema.model.entities.Post, 'tags', {
			visitColumn: () => {
				throw new Error()
			},
			visitRelation: ctx => ctx,
		})
		return { relation, ancestorPath: [relation] }
	}

	const getInverseContext = () => {
		const relation = acceptFieldVisitor(schema.model, schema.model.entities.Tag, 'posts', {
			visitColumn: () => {
				throw new Error()
			},
			visitRelation: ctx => ctx,
		})
		return { relation, ancestorPath: [relation] }
	}

	it('keeps cell-level predicate when filtering back via posts (m:n inverse back-reference)', () => {
		const { relation, ancestorPath } = getOwningContext()

		const injected = injector.inject(
			schema.model.entities.Tag,
			{
				posts: { internalNote: { eq: 'X' } },
			},
			relation,
			ancestorPath,
		)

		// Post's row-level predicate becomes the hop's read guard, and the cell-level guard
		// of `internalNote` must stay next to the condition
		assert.deepStrictEqual(injected, {
			and: [{
				posts: {
					[MASKED_CELL_KEY]: [maskedCell({ internalNote: { eq: 'X' } }, { internalVisible: { eq: true } })],
					[READ_GUARD_KEY]: { or: [{ isPublished: { eq: true } }, { internalVisible: { eq: true } }] },
					[FIELD_GUARD_KEY]: { isActive: { eq: true } },
				},
			}, { or: [{ isActive: { eq: true } }, { secretVisible: { eq: true } }] }],
		})
	})

	it('keeps cell-level predicate when filtering back via tags (m:n owning back-reference)', () => {
		const { relation, ancestorPath } = getInverseContext()

		const injected = injector.inject(
			schema.model.entities.Post,
			{
				tags: { secret: { eq: 'X' } },
			},
			relation,
			ancestorPath,
		)

		assert.deepStrictEqual(injected, {
			and: [{
				tags: {
					[MASKED_CELL_KEY]: [maskedCell({ secret: { eq: 'X' } }, { secretVisible: { eq: true } })],
					[READ_GUARD_KEY]: { or: [{ isActive: { eq: true } }, { secretVisible: { eq: true } }] },
					[FIELD_GUARD_KEY]: { isPublished: { eq: true } },
				},
			}, { or: [{ isPublished: { eq: true } }, { internalVisible: { eq: true } }] }],
		})
	})
})

// SECURITY TEST: the cell-level read predicate itself traverses a relation. When such
// a field is filtered through a simplified back-reference, the retained cell-level
// predicate must additionally get the nested entity's predicate injected (the
// injectPredicatesToPredicate pass) — otherwise the guard would be evaluated against
// rows of the related entity that the role cannot read.
namespace CellLevelRelationPredicateModel {
	export const readerRole = acl.createRole('reader')

	@acl.allow(readerRole, {
		when: { isVisible: { eq: true } },
		read: true,
	})
	export class ArticleMeta {
		secretVisible = def.boolColumn()
		isVisible = def.boolColumn()
	}

	@acl.allow(readerRole, {
		when: { isPublished: { eq: true } },
		read: ['name', 'meta', 'parent', 'children'],
	})
	@acl.allow(readerRole, {
		when: { meta: { secretVisible: { eq: true } } },
		read: ['secret'],
	})
	export class Article {
		name = def.stringColumn()
		secret = def.stringColumn()
		isPublished = def.boolColumn()
		meta = def.manyHasOne(ArticleMeta)
		parent = def.manyHasOne(Article, 'children')
		children = def.oneHasMany(Article, 'parent')
	}
}

describe('predicates injector - SECURITY: relation-traversing cell-level predicate on back-reference', () => {
	const schema = createSchema(CellLevelRelationPredicateModel)
	const permissions = new PermissionFactory().create(schema, ['reader'])

	const injector = new PredicatesInjector(
		schema.model,
		new PredicateFactory(permissions, schema.model, new VariableInjector(schema.model, {})),
	)

	const getChildrenContext = () => {
		const relation = acceptFieldVisitor(schema.model, schema.model.entities.Article, 'children', {
			visitColumn: () => {
				throw new Error()
			},
			visitRelation: ctx => ctx,
		})
		return { relation, ancestorPath: [relation] }
	}

	it('keeps the retained cell-level predicate verbatim (as-definer)', () => {
		const { relation, ancestorPath } = getChildrenContext()

		const injected = injector.inject(
			schema.model.entities.Article,
			{
				parent: { secret: { eq: 'X' } },
			},
			relation,
			ancestorPath,
		)

		// The retained guard of `secret` traverses `meta`; the guard is the author's
		// rule and is applied verbatim — ArticleMeta's own predicate is NOT re-applied inside it
		assert.deepStrictEqual(injected, {
			and: [{
				parent: {
					[MASKED_CELL_KEY]: [maskedCell({ secret: { eq: 'X' } }, { meta: { secretVisible: { eq: true } } })],
					[FIELD_GUARD_KEY]: { isPublished: { eq: true } },
				},
			}, { or: [{ isPublished: { eq: true } }, { meta: { secretVisible: { eq: true } } }] }],
		})
	})
})

// A relation target whose root and through (noRoot) permissions diverge: role `editor` can read Secret at
// the query root only for visible rows, while role `viewer` can read any Secret THROUGH a relation. The
// `all` (through-inclusive) set is the union (readable unconditionally). When Secret is reached through a
// relation, its predicate must come from `all`, not from the restrictive root set — otherwise a row the
// viewer role is allowed to read through the relation is wrongly filtered out (fail-closed over-restriction).
namespace MixedRootThroughModel {
	export const editorRole = acl.createRole('editor')
	export const viewerRole = acl.createRole('viewer')

	@acl.allow([editorRole, viewerRole], {
		read: ['name', 'secret'],
	})
	export class Document {
		name = def.stringColumn()
		secret = def.manyHasOne(Secret, 'documents')
	}

	@acl.allow(editorRole, {
		when: { isVisible: { eq: true } },
		read: ['label', 'isVisible', 'documents'],
	})
	@acl.allow(viewerRole, {
		through: true,
		read: ['label', 'isVisible', 'documents'],
	})
	export class Secret {
		label = def.stringColumn()
		isVisible = def.boolColumn()
		documents = def.oneHasMany(Document, 'secret')
	}
}

describe('predicates injector - root vs through (noRoot) relation target permissions', () => {
	const schema = createSchema(MixedRootThroughModel)
	const contextual = new PermissionFactory().createContextual(schema, ['editor', 'viewer'])

	const injector = new PredicatesInjector(
		schema.model,
		new PredicateFactory(contextual.root, schema.model, new VariableInjector(schema.model, {}), contextual.all),
	)

	it('resolves a nested relation target predicate against the `all` permission set', () => {
		const injected = injector.inject(schema.model.entities.Document, {
			secret: { label: { eq: 'x' } },
		})

		// Secret is reached through Document.secret, so the through (viewer) permission applies: any row is
		// readable, no predicate. Before the fix the nested target consulted the root set and the editor's
		// `isVisible` predicate was wrongly ANDed in, hiding rows the viewer role may read through the relation.
		assert.deepStrictEqual(injected, {
			secret: { label: { eq: 'x' } },
		})
	})

	it('still resolves a query-root entity against the root permission set (unchanged)', () => {
		const injected = injector.inject(schema.model.entities.Secret, {
			label: { eq: 'x' },
		})

		// As a root entry point only the editor's root permission applies, so the `isVisible` predicate is enforced.
		assert.deepStrictEqual(injected, {
			and: [
				{ label: { eq: 'x' } },
				{ isVisible: { eq: true } },
			],
		})
	})
})

namespace ParentReadAlsoThroughModel {
	export const keeperRole = acl.createRole('keeper')
	export const helperRole = acl.createRole('helper')

	@acl.allow(keeperRole, { read: true })
	export class Shelf {
		folders = def.oneHasMany(Folder, 'shelf')
	}

	@acl.allow(keeperRole, { when: { isVisible: { eq: true } }, read: true })
	@acl.allow(helperRole, { through: true, read: true })
	export class Folder {
		isVisible = def.boolColumn()
		shelf = def.manyHasOne(Shelf, 'folders')
		files = def.oneHasMany(File, 'folder')
	}

	@acl.allow(keeperRole, { when: { folder: { isVisible: { eq: true } } }, read: true })
	export class File {
		name = def.stringColumn()
		folder = def.manyHasOne(Folder, 'files')
	}
}

describe('predicates injector - the rule a source row has met', () => {
	const schema = createSchema(ParentReadAlsoThroughModel)
	const { Folder, Shelf } = schema.model.entities
	const contextual = new PermissionFactory().createContextual(schema, ['keeper', 'helper'])
	const injector = new PredicatesInjector(
		schema.model,
		new PredicateFactory(contextual.root, schema.model, new VariableInjector(schema.model, {}), contextual.all),
	)

	it('is the root one for a row of the query', () => {
		assert.deepStrictEqual(injector.inject(Folder, { files: { name: { eq: 'x' } } }), {
			and: [
				{ files: { name: { eq: 'x' }, [READ_GUARD_KEY]: { folder: { id: { always: true } } } } },
				{ isVisible: { eq: true } },
			],
		})
	})

	it('is the through one for a row behind a relation', () => {
		assert.deepStrictEqual(injector.inject(Shelf, { folders: { files: { name: { eq: 'x' } } } }), {
			folders: {
				files: {
					name: { eq: 'x' },
					[READ_GUARD_KEY]: { folder: { isVisible: { eq: true } } },
					[NOTHING_HIDDEN_KEY]: [{ isVisible: { eq: true } }],
				},
			},
		})
	})

	it('is the through one for a query of rows reached over a relation', () => {
		const context = acceptFieldVisitor<Model.AnyRelationContext>(schema.model, Shelf, 'folders', {
			visitColumn: () => {
				throw new Error()
			},
			visitRelation: it => it,
		})
		const expected = {
			files: {
				name: { eq: 'x' },
				[READ_GUARD_KEY]: { folder: { isVisible: { eq: true } } },
				[NOTHING_HIDDEN_KEY]: [{ isVisible: { eq: true } }],
			},
		}
		assert.deepStrictEqual(injector.inject(Folder, { files: { name: { eq: 'x' } } }, context, [context]), expected)
		assert.deepStrictEqual(injector.inject(Folder, { files: { name: { eq: 'x' } } }, context), expected)
	})
})

// SECURITY (SEC-1 x SEC-3 intersection): a self-referencing entity whose cell-level status DIVERGES between
// the root and the through (`all`) permission sets, reached through a back-reference. `secret` is readable at
// the query root only via `editor` (when isEditor), while `label`/`parent`/`children` are also readable THROUGH
// a relation via `viewer` (when isViewer). So the row-level (primary) predicate is `isEditor` under root but
// `isEditor OR isViewer` under `all` — which makes `secret` NOT cell-level under root, but cell-level under
// `all`. When the back-reference simplification decides which field predicates to keep, it must consult the
// SAME context the predicate is then built from (`all`, since a back-reference is through-access). If it used
// the root-only context it would conclude `secret` is not cell-level, drop it, and leak the value of `secret`
// for rows readable only via `viewer` through the back-reference filter.
namespace BackRefThroughModel {
	export const editorRole = acl.createRole('editor')
	export const viewerRole = acl.createRole('viewer')

	@acl.allow(editorRole, {
		when: { isEditor: { eq: true } },
		read: ['secret', 'label', 'parent', 'children'],
	})
	@acl.allow(viewerRole, {
		through: true,
		when: { isViewer: { eq: true } },
		read: ['label', 'parent', 'children'],
	})
	export class Node {
		secret = def.stringColumn()
		label = def.stringColumn()
		isEditor = def.boolColumn()
		isViewer = def.boolColumn()
		parent = def.manyHasOne(Node, 'children')
		children = def.oneHasMany(Node, 'parent')
	}
}

describe('predicates injector - SECURITY: cell-level decision uses the through context on a back-reference', () => {
	const schema = createSchema(BackRefThroughModel)
	const contextual = new PermissionFactory().createContextual(schema, ['editor', 'viewer'])

	const injector = new PredicatesInjector(
		schema.model,
		new PredicateFactory(contextual.root, schema.model, new VariableInjector(schema.model, {}), contextual.all),
	)

	it('keeps the through-context cell-level predicate of `secret` on a root-query back-reference', () => {
		// listNode(filter: { children: { parent: { secret: { eq: 'X' } } } }) — `parent` is a back-reference to
		// Node, reached through `children`, so it is through-access and `secret` is cell-level under `all`.
		const injected = injector.inject(schema.model.entities.Node, {
			children: { parent: { secret: { eq: 'X' } } },
		})

		// `secret`'s read predicate (isEditor) must survive the back-reference simplification. Were the cell-level
		// decision made against the root set, `secret` would look row-level there, be dropped, and the filter
		// would leak `secret` for viewer-only-readable rows.
		assert.deepStrictEqual(injected, {
			and: [{
				children: {
					parent: {
						[MASKED_CELL_KEY]: [maskedCell({ secret: { eq: 'X' } }, { isEditor: { eq: true } })],
						[FIELD_GUARD_KEY]: { or: [{ isEditor: { eq: true } }, { isViewer: { eq: true } }] },
					},
					[READ_GUARD_KEY]: { or: [{ isEditor: { eq: true } }, { or: [{ isEditor: { eq: true } }, { isViewer: { eq: true } }] }] },
				},
			}, { isEditor: { eq: true } }],
		})
	})
})

describe('predicate injector input handling', () => {
	const schema = createSchema(DeepFilterModel)
	const permissions = new AllowAllPermissionFactory().create(schema.model)
	const injector = new PredicatesInjector(
		schema.model,
		new PredicateFactory(permissions, schema.model, new VariableInjector(schema.model, {})),
	)
	it('handles null', () => {
		injector.inject(schema.model.entities.ImageUse, {
			image: null,
			articles: {
				and: [
					null,
					{
						title: null,
					},
				],
				not: null,
				or: null,
			},
		})
	})
})

// SECURITY: a to-many back-hop reaches the ancestor's SIBLINGS, which are NOT guaranteed readable.
// Their row read predicate MUST be kept — dropping it (simplifying to { id: always }) turns a nested
// user filter into a value/presence oracle over unreadable sibling rows.
namespace ToManyBackReferenceLeakModel {
	export const readerRole = acl.createRole('reader')

	@acl.allow(readerRole, {
		when: { isPublished: { eq: true } },
		read: true,
	})
	export class Article {
		isPublished = def.boolColumn()
		title = def.stringColumn()
		secret = def.stringColumn()
		coverPhoto = def.manyHasOne(Image, 'articles')
	}

	@acl.allow(readerRole, {
		when: { isVisible: { eq: true } },
		read: true,
	})
	export class Image {
		isVisible = def.boolColumn()
		url = def.stringColumn()
		articles = def.oneHasMany(Article, 'coverPhoto')
	}
}

namespace ManyToManyBackReferenceLeakModel {
	export const readerRole = acl.createRole('reader')

	@acl.allow(readerRole, {
		when: { isPublished: { eq: true } },
		read: true,
	})
	export class Post {
		title = def.stringColumn()
		secret = def.stringColumn()
		isPublished = def.boolColumn()
		tags = def.manyHasMany(Tag, 'posts')
	}

	@acl.allow(readerRole, {
		read: true,
	})
	export class Tag {
		name = def.stringColumn()
		posts = def.manyHasManyInverse(Post, 'tags')
	}
}

namespace AclPredicateToManyBackReferenceModel {
	export const readerRole = acl.createRole('reader')

	@acl.allow(readerRole, {
		when: { isPublished: { eq: true } },
		read: true,
	})
	export class Post {
		title = def.stringColumn()
		isPublished = def.boolColumn()
		tags = def.manyHasMany(Tag, 'posts')
		looseTags = def.manyHasMany(LooseTag, 'posts')
	}

	@acl.allow(readerRole, {
		when: { posts: { title: { eq: 'allowed' } } },
		read: true,
	})
	export class Tag {
		name = def.stringColumn()
		posts = def.manyHasManyInverse(Post, 'tags')
	}

	@acl.allow(readerRole, {
		when: { posts: { id: { always: true } } },
		read: true,
	})
	export class LooseTag {
		posts = def.manyHasManyInverse(Post, 'looseTags')
	}
}

// Article.secret has a cell-level read predicate (isSecretVisible) that differs from the row
// predicate (isPublished), so the injector must apply the per-field predicate, not blanket-drop it.
namespace CellLevelBackReferenceModel {
	export const readerRole = acl.createRole('reader')

	@acl.allow(readerRole, {
		when: { isSecretVisible: { eq: true } },
		read: ['secret'],
	})
	@acl.allow(readerRole, {
		when: { isPublished: { eq: true } },
		read: ['id', 'title', 'isPublished', 'isSecretVisible', 'coverPhoto'],
	})
	export class Article {
		isPublished = def.boolColumn()
		isSecretVisible = def.boolColumn()
		title = def.stringColumn()
		secret = def.stringColumn()
		coverPhoto = def.manyHasOne(Image, 'articles')
	}

	@acl.allow(readerRole, {
		read: true,
	})
	export class Image {
		url = def.stringColumn()
		articles = def.oneHasMany(Article, 'coverPhoto')
	}
}

describe('predicates injector - SECURITY: to-many back-reference keeps sibling row predicate', () => {
	const relationOf = (model: Model.Schema, entity: string, field: string) =>
		acceptFieldVisitor(model, model.entities[entity], field, {
			visitColumn: () => {
				throw new Error()
			},
			visitRelation: ctx => ctx,
		})

	it('oneHasMany back-hop must NOT drop the sibling Article row predicate', () => {
		const schema = createSchema(ToManyBackReferenceLeakModel)
		const permissions = new PermissionFactory().create(schema, ['reader'])
		const injector = new PredicatesInjector(
			schema.model,
			new PredicateFactory(permissions, schema.model, new VariableInjector(schema.model, {})),
		)

		// Article -> coverPhoto -> Image -> articles (oneHasMany back to Article) -> secret
		// The inner `articles` reaches sibling Articles sharing the coverPhoto; their row predicate
		// { isPublished: true } MUST be kept so unreadable siblings cannot be probed via `secret`.
		const injected = injector.inject(schema.model.entities.Article, {
			coverPhoto: { articles: { secret: { eq: 'X' } } },
		})

		assert.deepStrictEqual(injected, {
			and: [
				{
					coverPhoto: {
						articles: { secret: { eq: 'X' }, [READ_GUARD_KEY]: { isPublished: { eq: true } } },
						[READ_GUARD_KEY]: { isVisible: { eq: true } },
					},
				},
				{ isPublished: { eq: true } },
			],
		})
	})

	it('CONTROL: manyHasOne back-hop still simplifies (to-one round-trip is safe, no over-restriction)', () => {
		const schema = createSchema(ToManyBackReferenceLeakModel)
		const permissions = new PermissionFactory().create(schema, ['reader'])
		const injector = new PredicatesInjector(
			schema.model,
			new PredicateFactory(permissions, schema.model, new VariableInjector(schema.model, {})),
		)

		// We came Image -> articles -> Article; filter back via coverPhoto (manyHasOne, to-one).
		// That round-trip re-reaches the exact verified Image row, so Image's predicate is safely
		// simplified to { id: always } (NOT re-applied as { isVisible: true }).
		const articlesRelation = relationOf(schema.model, 'Image', 'articles')
		const injected = injector.inject(
			schema.model.entities.Article,
			{ coverPhoto: { url: { eq: 'x.jpg' } } },
			articlesRelation,
			[articlesRelation],
		)

		assert.deepStrictEqual(injected, {
			and: [
				{ coverPhoto: { url: { eq: 'x.jpg' } } },
				{ isPublished: { eq: true } },
			],
		})
	})

	it('manyHasMany back-hop must NOT drop the sibling Post row predicate', () => {
		const schema = createSchema(ManyToManyBackReferenceLeakModel)
		const permissions = new PermissionFactory().create(schema, ['reader'])
		const injector = new PredicatesInjector(
			schema.model,
			new PredicateFactory(permissions, schema.model, new VariableInjector(schema.model, {})),
		)

		// Post -> tags -> Tag -> posts (manyHasManyInverse back to Post) -> secret
		// The inner `posts` reaches sibling Posts sharing the tag; their row predicate
		// { isPublished: true } MUST be kept.
		const injected = injector.inject(schema.model.entities.Post, {
			tags: { posts: { secret: { eq: 'X' } } },
		})

		assert.deepStrictEqual(injected, {
			and: [
				{ tags: { posts: { secret: { eq: 'X' }, [READ_GUARD_KEY]: { isPublished: { eq: true } } } } },
				{ isPublished: { eq: true } },
			],
		})
	})

	it('cell-level field via to-many back-hop keeps that field own read predicate', () => {
		const schema = createSchema(CellLevelBackReferenceModel)
		const permissions = new PermissionFactory().create(schema, ['reader'])
		const injector = new PredicatesInjector(
			schema.model,
			new PredicateFactory(permissions, schema.model, new VariableInjector(schema.model, {})),
		)

		// Simulate Article -> coverPhoto -> Image, then filter back via `articles` (oneHasMany, to-many).
		const coverPhotoRelation = relationOf(schema.model, 'Article', 'coverPhoto')

		// Filtering on the cell-level `secret` keeps secret's own predicate { isSecretVisible: true }.
		const injectedSecret = injector.inject(
			schema.model.entities.Image,
			{ articles: { secret: { eq: 'X' } } },
			coverPhotoRelation,
			[coverPhotoRelation],
		)
		assert.deepStrictEqual(injectedSecret, {
			articles: {
				[MASKED_CELL_KEY]: [maskedCell({ secret: { eq: 'X' } }, { isSecretVisible: { eq: true } })],
				[READ_GUARD_KEY]: { or: [{ isPublished: { eq: true } }, { isSecretVisible: { eq: true } }] },
			},
		})

		// Filtering on a row-shared field keeps the row predicate { isPublished: true }.
		const injectedTitle = injector.inject(
			schema.model.entities.Image,
			{ articles: { title: { eq: 'T' } } },
			coverPhotoRelation,
			[coverPhotoRelation],
		)
		assert.deepStrictEqual(injectedTitle, {
			articles: {
				[MASKED_CELL_KEY]: [maskedCell({ title: { eq: 'T' } }, { isPublished: { eq: true } })],
				[READ_GUARD_KEY]: { or: [{ isPublished: { eq: true } }, { isSecretVisible: { eq: true } }] },
			},
		})
	})

	it('emits a predicate containing a to-many back-reference verbatim (as-definer)', () => {
		const schema = createSchema(AclPredicateToManyBackReferenceModel)
		const permissions = new PermissionFactory().create(schema, ['reader'])
		const injector = new PredicatesInjector(
			schema.model,
			new PredicateFactory(permissions, schema.model, new VariableInjector(schema.model, {})),
		)
		const tagsRelation = relationOf(schema.model, 'Post', 'tags')

		const injected = injector.inject(
			schema.model.entities.Tag,
			{},
			tagsRelation,
			[tagsRelation],
		)

		// The to-many hop inside Tag's own predicate is the author's rule; it is not
		// simplified against the ancestor path, nor augmented with Post's row predicate
		assert.deepStrictEqual(injected, {
			posts: { title: { eq: 'allowed' } },
		})
	})
})

// Author -> posts -> category -> posts -> author: the inner `author` hop is the inverse of the outer
// `Author.posts`, but it starts from a sibling post of the category, so it reaches arbitrary authors.
namespace NonAdjacentBackReferenceModel {
	export const readerRole = acl.createRole('reader')

	@acl.allow(readerRole, {
		when: { isPublic: { eq: true } },
		read: true,
	})
	export class Author {
		name = def.stringColumn()
		isPublic = def.boolColumn()
		posts = def.oneHasMany(Post, 'author')
	}

	@acl.allow(readerRole, {
		read: true,
	})
	export class Post {
		title = def.stringColumn()
		author = def.manyHasOne(Author, 'posts')
		category = def.manyHasOne(Category, 'posts')
	}

	@acl.allow(readerRole, {
		read: true,
	})
	export class Category {
		name = def.stringColumn()
		posts = def.oneHasMany(Post, 'category')
	}
}

describe('predicates injector - SECURITY: back-reference simplification applies only to the immediate parent', () => {
	const schema = createSchema(NonAdjacentBackReferenceModel)
	const permissions = new PermissionFactory().create(schema, ['reader'])
	const injector = new PredicatesInjector(
		schema.model,
		new PredicateFactory(permissions, schema.model, new VariableInjector(schema.model, {})),
	)
	const relationOf = (entity: string, field: string) =>
		acceptFieldVisitor(schema.model, schema.model.entities[entity], field, {
			visitColumn: () => {
				throw new Error()
			},
			visitRelation: ctx => ctx,
		})
	const authorPosts = relationOf('Author', 'posts')
	const postCategory = relationOf('Post', 'category')
	const categoryPosts = relationOf('Category', 'posts')
	const postAuthor = relationOf('Post', 'author')
	const authorGuard = { isPublic: { eq: true } }

	it('root filter keeps the guard of a back-reference to a non-adjacent ancestor', () => {
		const injected = injector.inject(schema.model.entities.Author, {
			posts: { category: { posts: { author: { name: { eq: 'x' } } } } },
		})

		assert.deepStrictEqual(injected, {
			and: [
				{
					posts: {
						category: {
							posts: {
								author: { name: { eq: 'x' }, [READ_GUARD_KEY]: authorGuard },
							},
						},
					},
				},
				authorGuard,
			],
		})
	})

	it('relation fetch filter keeps the guard of a back-reference to a non-adjacent ancestor', () => {
		const injected = injector.inject(
			schema.model.entities.Post,
			{ author: { name: { eq: 'x' } } },
			categoryPosts,
			[authorPosts, postCategory, categoryPosts],
		)

		assert.deepStrictEqual(injected, {
			author: { name: { eq: 'x' }, [READ_GUARD_KEY]: authorGuard },
		})
	})

	it('order-by read guard of a back-reference to a non-adjacent ancestor is kept', () => {
		assert.deepStrictEqual(injector.createReadGuard(postAuthor, [authorPosts, postCategory, categoryPosts]), authorGuard)
	})

	it('CONTROL: a back-reference to the immediate parent still simplifies', () => {
		assert.deepStrictEqual(injector.createReadGuard(postAuthor, [authorPosts]), {})
		assert.deepStrictEqual(
			injector.inject(schema.model.entities.Post, { author: { name: { eq: 'x' } } }, authorPosts, [authorPosts]),
			{ author: { name: { eq: 'x' } } },
		)
	})
})
