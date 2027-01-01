import deepEqual from 'fast-deep-equal'
import { Acl, Model, Schema, Writable } from '@contember/schema'
import { getEntity, PredicateDefinitionProcessor } from '@contember/schema-utils'
import { mapObject } from '../utils'
import { prefixVariable } from './VariableUtils'

export interface Identity {
	projectRoles: readonly string[]
}

export interface ContextualPermissions {
	root: Acl.Permissions
	all: Acl.Permissions
}

export class PermissionFactory {
	public create(schema: Schema, roles: readonly string[], prefix?: string): Acl.Permissions {
		return this.createInternal(schema, roles, false, prefix)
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
			root: this.createInternal(schema, roles, false),
			all: this.createInternal(schema, roles, true),
		}
	}

	private createInternal(schema: Schema, roles: readonly string[], includeThrough: boolean, prefix?: string): Acl.Permissions {
		let result: Acl.Permissions = {}
		for (let role of roles) {
			const roleDefinition = schema.acl.roles[role] || { entities: {} }
			let rolePermissions: Acl.Permissions = this.prefixPredicatesWithRole(schema.model, roleDefinition.entities, prefix || role)
			if (roleDefinition.inherits) {
				const inheritedPermissions = this.createInternal(schema, roleDefinition.inherits, includeThrough, prefix || role)
				rolePermissions = this.mergePermissions(inheritedPermissions, rolePermissions, includeThrough)
			}
			result = this.mergePermissions(result, rolePermissions, includeThrough)
		}
		result = this.makePrimaryPredicatesUnionOfAllFields(schema.model, result)

		return result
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
				if (!entityOperations[operation]) {
					continue
				}
				const fieldPermissions: Writable<Acl.FieldPermissions> = { ...entityOperations[operation] }
				entityOperations[operation] = fieldPermissions

				if (Object.values(fieldPermissions).some(it => it === true)) {
					fieldPermissions[entity.primary] = true
				}
				if (fieldPermissions[entity.primary] === true) {
					continue
				}
				const predicateReferences: string[] = Object.entries(fieldPermissions)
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

	private mergePermissions(left: Acl.Permissions, right: Acl.Permissions, includeThrough = false): Acl.Permissions {
		const result = { ...left }
		for (let entityName in right) {
			if (result[entityName] !== undefined) {
				result[entityName] = this.mergeEntityPermissions(result[entityName], right[entityName], includeThrough)
			} else {
				result[entityName] = right[entityName]
			}
		}
		return result
	}

	private mergeEntityPermissions(left: Acl.EntityPermissions, right: Acl.EntityPermissions, includeThrough = false): Acl.EntityPermissions {
		const predicates: Writable<Acl.PredicateMap> = {}
		const operations: Writable<Acl.EntityOperations> = {}
		// Three-state: unstated stays unstated so the role-level default still applies, an explicit `false` survives, and `true` wins across roles.
		if (left.operations.customPrimary !== undefined || right.operations.customPrimary !== undefined) {
			operations.customPrimary = (left.operations.customPrimary ?? false) || (right.operations.customPrimary ?? false)
		}
		if (left.operations.refreshMaterializedView !== undefined || right.operations.refreshMaterializedView !== undefined) {
			operations.refreshMaterializedView = (left.operations.refreshMaterializedView ?? false) || (right.operations.refreshMaterializedView ?? false)
		}
		const noRoot: `${Acl.Operation}`[] = []

		for (
			let operation of [
				'create',
				'read',
				'update',
			] as const
		) {
			const { permissions: fieldPermissions, noRoot: opNoRoot } = this.mergeOperationPermissions(
				predicates,
				left,
				right,
				operation,
				includeThrough,
			)

			if (opNoRoot) {
				noRoot.push(operation)
			}

			if (Object.keys(fieldPermissions).length > 0) {
				operations[operation] = fieldPermissions
			}
		}

		const { predicate, noRoot: opNoRoot } = this.mergeDeletePermissions(predicates, left, right, includeThrough)
		if (opNoRoot) {
			noRoot.push('delete')
		}
		if (predicate !== false) {
			operations.delete = predicate
		}

		if (noRoot.length > 0) {
			operations.noRoot = noRoot
		}

		return {
			predicates: predicates,
			operations: operations,
		}
	}

	private mergeOperationPermissions(
		predicates: Writable<Acl.PredicateMap>,
		left: Acl.EntityPermissions,
		right: Acl.EntityPermissions,
		operation: 'create' | 'read' | 'update',
		includeThrough = false,
	): {
		noRoot: boolean
		permissions: Acl.FieldPermissions
	} {
		const { noRoot, leftPermissions, rightPermissions } = this.resolveNoRoot(left, right, operation, includeThrough)
		return {
			noRoot,
			permissions: this.mergeFieldPermissions(
				predicates,
				left.predicates,
				leftPermissions,
				right.predicates,
				rightPermissions,
			),
		}
	}

	private mergeDeletePermissions(
		predicates: Writable<Acl.PredicateMap>,
		left: Acl.EntityPermissions,
		right: Acl.EntityPermissions,
		includeThrough = false,
	): {
		noRoot: boolean
		predicate: Acl.Predicate
	} {
		const { noRoot, leftPermissions, rightPermissions } = this.resolveNoRoot(left, right, 'delete', includeThrough)

		return {
			noRoot,
			predicate: this.mergePredicates(
				predicates,
				left.predicates,
				leftPermissions,
				right.predicates,
				rightPermissions,
			),
		}
	}

	private resolveNoRoot<const Op extends `${Acl.Operation}`>(
		left: Acl.EntityPermissions,
		right: Acl.EntityPermissions,
		operation: Op,
		includeThrough = false,
	): {
		noRoot: boolean
		leftPermissions: Acl.EntityPermissions['operations'][Op] | undefined
		rightPermissions: Acl.EntityPermissions['operations'][Op] | undefined
	} {
		const leftRootForbidden = left.operations.noRoot?.includes(operation) || false
		const rightRootForbidden = right.operations.noRoot?.includes(operation) || false
		const leftPermissions = left.operations[operation]
		const rightPermissions = right.operations[operation]

		const rootForbidden = (leftRootForbidden && rightRootForbidden)
			|| (leftRootForbidden && !rightPermissions)
			|| (rightRootForbidden && !leftPermissions)

		// When includeThrough is true, keep all permissions regardless of noRoot
		// (used for "all" permissions that apply when accessing through relations)
		const resolvedLeftPermissions = !includeThrough && !rootForbidden && leftRootForbidden ? undefined : leftPermissions
		const resolvedRightPermissions = !includeThrough && !rootForbidden && rightRootForbidden ? undefined : rightPermissions

		return {
			noRoot: rootForbidden,
			leftPermissions: resolvedLeftPermissions,
			rightPermissions: resolvedRightPermissions,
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
