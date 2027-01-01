import { deepEqual } from '@contember/utilities'
import { Acl, Model, Schema, Writable } from '@contember/schema'
import { getEntity, PredicateDefinitionProcessor, splitEntityPermissions } from '@contember/schema-utils'
import { mapObject } from '../utils/index.js'
import { prefixVariable } from './VariableUtils.js'

export interface Identity {
	projectRoles: readonly string[]
}

export interface ContextualPermissions {
	root: Acl.Permissions
	all: Acl.Permissions
}

/**
 * `root` covers what a role may do as the query or mutation root; `all` adds the grants that apply
 * only when the entity is reached through a relation.
 */
export type PermissionScope = 'root' | 'all'

export class PermissionFactory {
	public create(schema: Schema, roles: readonly string[], prefix?: string, scope: PermissionScope = 'root'): Acl.Permissions {
		return this.createInternal(schema, roles, scope, prefix)
	}

	/** The role-level `content.refreshMaterializedView` of the given roles, including the roles they inherit. */
	public isRefreshMaterializedViewAllowed(schema: Schema, roles: readonly string[]): boolean {
		return roles.some(role => {
			const roleDefinition = schema.acl.roles[role]
			return roleDefinition?.content?.refreshMaterializedView === true
				|| this.isRefreshMaterializedViewAllowed(schema, roleDefinition?.inherits ?? [])
		})
	}

	public createContextual(schema: Schema, roles: readonly string[]): ContextualPermissions {
		return {
			root: this.createInternal(schema, roles, 'root'),
			all: this.createInternal(schema, roles, 'all'),
		}
	}

	private createInternal(schema: Schema, roles: readonly string[], scope: PermissionScope, prefix?: string): Acl.Permissions {
		let result: Acl.Permissions = {}
		for (let role of roles) {
			const roleDefinition = schema.acl.roles[role] || { entities: {} }
			let rolePermissions: Acl.Permissions = this.projectScope(
				this.prefixPredicatesWithRole(schema.model, roleDefinition.entities, prefix || role),
				scope,
			)
			if (roleDefinition.inherits) {
				const inheritedPermissions = this.createInternal(schema, roleDefinition.inherits, scope, prefix || role)
				rolePermissions = this.mergePermissions(inheritedPermissions, rolePermissions)
			}
			result = this.mergePermissions(result, rolePermissions)
		}
		result = this.makePrimaryPredicatesUnionOfAllFields(schema.model, result)

		return result
	}

	/**
	 * Flattens each entity to the grants effective in the requested scope, so everything downstream
	 * merges plain permission sets and never has to reason about `through` again. The projection runs
	 * per role, before any merging - which is what keeps a single role's root set free of its own
	 * through-only grants.
	 */
	private projectScope(permissions: Acl.Permissions, scope: PermissionScope): Acl.Permissions {
		return mapObject(permissions, (entityPermissions): Acl.EntityPermissions => {
			const { root, through } = splitEntityPermissions(entityPermissions)
			if (scope === 'root' || Object.keys(through.operations).length === 0) {
				return root
			}
			return this.mergeEntityPermissions(root, through)
		})
	}

	private prefixPredicatesWithRole(model: Model.Schema, permissions: Acl.Permissions, role: string): Acl.Permissions {
		return mapObject(permissions, ({ operations, predicates }, entityName) => ({
			operations,
			predicates: mapObject(predicates, predicate => {
				const predicateDefinitionProcessor = new PredicateDefinitionProcessor(model)
				return predicateDefinitionProcessor.process(getEntity(model, entityName), predicate, {
					handleColumn: ({ value }) => {
						if (typeof value === 'string') {
							return prefixVariable(role, value)
						}
						return value
					},
					handleRelation: ({ value }) => {
						if (typeof value === 'string') {
							return prefixVariable(role, value)
						}
						return value
					},
				})
			}),
		}))
	}

	private makePrimaryPredicatesUnionOfAllFields(model: Model.Schema, permissions: Acl.Permissions): Acl.Permissions {
		return mapObject(permissions, (permission, entityName): Acl.EntityPermissions => {
			const entity = getEntity(model, entityName)
			const entityPredicates: Writable<Acl.PredicateMap> = { ...permission.predicates }
			const entityOperations: Writable<Acl.EntityOperations> = { ...permission.operations }

			const operationNames = ['read', 'create', 'update'] as const
			for (let operation of operationNames) {
				const updateExceptLink = operation === 'update' ? entityOperations.updateExceptLink : undefined
				if (!entityOperations[operation] && !updateExceptLink) {
					continue
				}
				const fieldPermissions: Writable<Acl.FieldPermissions> = { ...entityOperations[operation] }
				entityOperations[operation] = fieldPermissions

				const grants = [...Object.entries(fieldPermissions), ...Object.entries(updateExceptLink ?? {})]
				if (grants.some(([, it]) => it === true)) {
					fieldPermissions[entity.primary] = true
				}
				if (fieldPermissions[entity.primary] === true) {
					continue
				}
				const predicateReferences: string[] = grants
					.filter(([key]) => key !== entity.primary)
					.map(([key, value]) => value)
					.filter(value => value !== false)
					.filter((value, index, array): value is string => array.indexOf(value) === index)

				let idPermissions: Acl.Predicate = fieldPermissions[entity.primary] || false

				for (let predicateReference of predicateReferences) {
					const predicate = this.mergePredicates(entityPredicates, entityPredicates, idPermissions, entityPredicates, predicateReference)
					if (typeof predicate !== 'string') {
						throw new Error('should not happen')
					}
					idPermissions = predicate
				}
				fieldPermissions[entity.primary] = idPermissions
				entityPredicates[idPermissions as Acl.PredicateReference] = entityPredicates[idPermissions as Acl.PredicateReference]
			}
			return {
				operations: entityOperations,
				predicates: entityPredicates,
			}
		})
	}

	private mergePermissions(left: Acl.Permissions, right: Acl.Permissions): Acl.Permissions {
		const result = { ...left }
		for (let entityName in right) {
			if (result[entityName] !== undefined) {
				result[entityName] = this.mergeEntityPermissions(result[entityName], right[entityName])
			} else {
				result[entityName] = right[entityName]
			}
		}
		return result
	}

	/**
	 * Both sides are already scope-projected, so this is a plain union of grants - `through` and the
	 * legacy `noRoot` never reach here.
	 */
	private mergeEntityPermissions(left: Acl.EntityPermissions, right: Acl.EntityPermissions): Acl.EntityPermissions {
		const predicates: Writable<Acl.PredicateMap> = {}
		const operations: Writable<Acl.EntityOperations> = {}
		// Three-state: unstated stays unstated so the role-level default still applies, an explicit `false` survives, and `true` wins across roles.
		if (left.operations.customPrimary !== undefined || right.operations.customPrimary !== undefined) {
			operations.customPrimary = (left.operations.customPrimary ?? false) || (right.operations.customPrimary ?? false)
		}
		if (left.operations.refreshMaterializedView !== undefined || right.operations.refreshMaterializedView !== undefined) {
			operations.refreshMaterializedView = (left.operations.refreshMaterializedView ?? false) || (right.operations.refreshMaterializedView ?? false)
		}

		for (
			let operation of [
				'create',
				'read',
				'update',
				'updateExceptLink',
			] as const
		) {
			const fieldPermissions = this.mergeFieldPermissions(
				predicates,
				left.predicates,
				left.operations[operation],
				right.predicates,
				right.operations[operation],
			)
			if (Object.keys(fieldPermissions).length > 0) {
				operations[operation] = fieldPermissions
			}
		}

		const predicate = this.mergePredicates(
			predicates,
			left.predicates,
			left.operations.delete,
			right.predicates,
			right.operations.delete,
		)
		if (predicate !== false) {
			operations.delete = predicate
		}

		return {
			predicates: predicates,
			operations: operations,
		}
	}

	private mergeFieldPermissions(
		predicates: Writable<Acl.PredicateMap>,
		leftPredicates: Acl.PredicateMap,
		leftFieldPermissions: Acl.FieldPermissions | undefined = {},
		rightPredicates: Acl.PredicateMap,
		rightFieldPermissions: Acl.FieldPermissions | undefined = {},
	): Acl.FieldPermissions {
		const permissions: Writable<Acl.FieldPermissions> = {}

		for (let field in { ...leftFieldPermissions, ...rightFieldPermissions }) {
			const predicate = this.mergePredicates(
				predicates,
				leftPredicates,
				leftFieldPermissions[field] || false,
				rightPredicates,
				rightFieldPermissions[field] || false,
			)
			if (predicate !== false) {
				permissions[field] = predicate
			}
		}

		return permissions
	}

	/** Adds the union of both rules to `predicates` and returns its name there. */
	private mergePredicates(
		predicates: Writable<Acl.PredicateMap>,
		leftPredicates: Acl.PredicateMap,
		leftReference: Acl.Predicate | undefined = false,
		rightPredicates: Acl.PredicateMap,
		rightReference: Acl.Predicate | undefined = false,
	): Acl.Predicate {
		if (leftReference === true || rightReference === true) {
			return true
		}
		if (rightReference === false) {
			return leftReference === false ? false : this.addPredicate(predicates, {}, leftReference, leftPredicates[leftReference])
		}
		if (leftReference === false) {
			const reserved = leftPredicates === rightPredicates ? {} : leftPredicates
			return this.addPredicate(predicates, reserved, rightReference, rightPredicates[rightReference])
		}

		const leftPredicate = leftPredicates[leftReference]
		const rightPredicate = rightPredicates[rightReference]
		if (leftPredicate === rightPredicate) {
			return this.addPredicate(predicates, {}, leftReference, leftPredicate)
		}
		return this.addPredicate(predicates, leftPredicates, `__merge__${leftReference}__${rightReference}`, { or: [leftPredicate, rightPredicate] })
	}

	/**
	 * Names of rules repeat across roles, and the generated ones are cut, so a name says nothing about the rule.
	 * A name in `reserved`, or one that another rule already has, gets a suffix.
	 */
	private addPredicate(
		predicates: Writable<Acl.PredicateMap>,
		reserved: Acl.PredicateMap,
		name: Acl.PredicateReference,
		definition: Acl.PredicateDefinition | undefined,
	): Acl.PredicateReference | false {
		if (definition === undefined) {
			return false
		}
		let freeName = name
		while (reserved[freeName] || (predicates[freeName] && !deepEqual(predicates[freeName], definition))) {
			freeName += '_'
		}
		predicates[freeName] = definition
		return freeName
	}
}
