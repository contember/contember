import { Acl, ProjectRole, Schema } from '@contember/schema'
import { splitEntityPermissions } from '../acl/index.js'
import { isRelation } from '../model/index.js'
import { normalizeSchema } from '../schemaNormalizer.js'

export type AclWarningCode =
	| 'ACL_UNRESTRICTED_MEMBER_MANAGEMENT'
	| 'ACL_READABLE_SECRET'
	| 'ACL_UNRESTRICTED_FILES'

/** One rule a warning is about. `path` is relative to the definition of each of the roles. */
export interface AclWarningRule {
	readonly path: string
	readonly roles: readonly string[]
}

export interface AclWarning {
	readonly code: AclWarningCode
	/** The entity, or the managed role of a tenant permission. */
	readonly subject: string
	readonly rules: readonly AclWarningRule[]
	readonly message: string
}

/** Marks rules as intended, so they are not reported. */
export interface IntendedAclRule extends AclWarningRule {
	readonly code: string
	readonly reason: string
}

type FieldOperation = 'read' | 'update'

/** `all`: every row, `some`: rows matching a predicate. A missing grant means no access. */
type Grant = 'all' | 'some'
type EntityGrants = {
	readonly fields: Record<FieldOperation, Map<string, Grant>>
	delete?: Grant
}
type RoleGrants = Map<string, { readonly root: EntityGrants; readonly through: EntityGrants }>

type Finding = {
	readonly code: AclWarningCode
	readonly subject: string
	readonly role: string
	readonly path: string
	/** Completes the message where one code has several reasons. */
	readonly reason?: string
}

const SECRET_NAME = /otpUri|secret|token|password|apiKey/i
const FILE_ENTITY_NAME = /(^|[a-z])(File|Image|Attachment|Video|Media)$/
const FULL_ACCESS_RATIO = 0.9

/**
 * Reports access rules that are valid but often wider than their author meant. Advisory only: it is not a part of
 * `SchemaValidator`, so it can neither reject a schema nor block a migration. Expects a schema that passed validation.
 */
export class AclLinter {
	private readonly schema: Schema
	private readonly grants: Map<string, RoleGrants>
	private readonly fullAccessRoles: ReadonlySet<string>
	private readonly entitiesReferencing: Map<string, string[]>

	private constructor(schema: Schema) {
		this.schema = normalizeSchema(schema)
		const roles = Object.keys(this.schema.acl.roles)
		this.grants = new Map(roles.map(role => [role, this.resolveGrants(role)]))
		this.fullAccessRoles = new Set(roles.filter(role => this.hasFullAccess(role)))
		this.entitiesReferencing = this.collectReferencingEntities()
	}

	public static lint(schema: Schema, intendedRules: readonly IntendedAclRule[] = []): AclWarning[] {
		const linter = new AclLinter(schema)
		const findings = [...linter.grants.keys()]
			.filter(role => !linter.fullAccessRoles.has(role))
			.flatMap(role => [
				...linter.findUnrestrictedMemberManagement(role),
				...linter.findReadableSecrets(role),
				...linter.findUnrestrictedFiles(role),
			])
			.filter(finding => !intendedRules.some(it => it.code === finding.code && it.path === finding.path && it.roles.includes(finding.role)))
		return linter.createWarnings(findings)
	}

	private *findUnrestrictedMemberManagement(role: string): Iterable<Finding> {
		const manage = this.schema.acl.roles[role].tenant?.manage
		if (manage === true) {
			yield { code: 'ACL_UNRESTRICTED_MEMBER_MANAGEMENT', subject: '*', role, path: 'tenant.manage' }
			return
		}
		for (const [managedRole, rule] of Object.entries(manage || {})) {
			const variables = rule === true ? true : rule.variables ?? {}
			const isAnyVariableUnrestricted = variables === true
				? this.getRoleWithInherited(managedRole).some(it => Object.keys(this.schema.acl.roles[it].variables).length > 0)
				: Object.values(variables).includes(true)
			const isWithoutVariables = variables === true || Object.keys(variables).length === 0

			const reason = this.fullAccessRoles.has(managedRole)
				? 'has full access'
				: isAnyVariableUnrestricted
				? 'can be assigned with any value of its variables'
				: managedRole === role && isWithoutVariables
				? 'is the same role, with no variable to match'
				: undefined
			if (reason !== undefined) {
				yield { code: 'ACL_UNRESTRICTED_MEMBER_MANAGEMENT', subject: managedRole, role, path: `tenant.manage.${managedRole}`, reason }
			}
		}
	}

	private *findReadableSecrets(role: string): Iterable<Finding> {
		if (role === ProjectRole.ADMIN) {
			return
		}
		for (const [entityName, { root, through }] of this.grants.get(role) ?? []) {
			for (const field of new Set([...root.fields.read.keys(), ...through.fields.read.keys()])) {
				if (SECRET_NAME.test(field) && !isRelation(this.schema.model.entities[entityName].fields[field])) {
					yield { code: 'ACL_READABLE_SECRET', subject: entityName, role, path: `entities.${entityName}.operations.read.${field}` }
				}
			}
		}
	}

	private *findUnrestrictedFiles(role: string): Iterable<Finding> {
		const roleGrants = this.grants.get(role)
		for (const [entityName, { root, through }] of roleGrants ?? []) {
			if (!FILE_ENTITY_NAME.test(entityName)) {
				continue
			}
			const isEveryReferenceReadable = (this.entitiesReferencing.get(entityName) ?? [])
				.every(it => getRowGrant(roleGrants?.get(it)?.root, 'read') === 'all')
			if (isEveryReferenceReadable) {
				continue
			}
			const operations = {
				read: getRowGrant(root, 'read') ?? getRowGrant(through, 'read'),
				update: getRowGrant(root, 'update'),
				delete: root.delete,
			}
			for (const [operation, grant] of Object.entries(operations)) {
				if (grant === 'all') {
					yield { code: 'ACL_UNRESTRICTED_FILES', subject: entityName, role, path: `entities.${entityName}.operations.${operation}` }
				}
			}
		}
	}

	/** One warning per code and subject, so a rule shared by many roles is reported once. */
	private createWarnings(findings: readonly Finding[]): AclWarning[] {
		const groups = new Map<string, { code: AclWarningCode; subject: string; rolesByPath: Map<string, string[]>; reasons: Set<string> }>()
		for (const { code, subject, path, role, reason } of findings) {
			const key = `${code} ${subject}`
			const group = groups.get(key) ?? { code, subject, rolesByPath: new Map(), reasons: new Set() }
			groups.set(key, group)
			group.rolesByPath.set(path, [...group.rolesByPath.get(path) ?? [], role])
			if (reason !== undefined) {
				group.reasons.add(reason)
			}
		}
		return [...groups.values()].map(({ code, subject, rolesByPath, reasons }) => {
			const rules = [...rolesByPath].map(([path, roles]) => ({ path, roles }))
			return { code, subject, rules, message: describeWarning(code, subject, rules, [...reasons]) }
		})
	}

	private hasFullAccess(role: string): boolean {
		const entities = Object.keys(this.schema.model.entities)
		const unrestricted = entities.filter(it => {
			const root = this.grants.get(role)?.get(it)?.root
			return getRowGrant(root, 'read') === 'all' && getRowGrant(root, 'update') === 'all'
		})
		return unrestricted.length > entities.length * FULL_ACCESS_RATIO
	}

	private collectReferencingEntities(): Map<string, string[]> {
		const result = new Map<string, string[]>()
		for (const entity of Object.values(this.schema.model.entities)) {
			for (const field of Object.values(entity.fields)) {
				if (isRelation(field)) {
					result.set(field.target, [...result.get(field.target) ?? [], entity.name])
				}
			}
		}
		return result
	}

	private resolveGrants(role: string): RoleGrants {
		const result: RoleGrants = new Map()
		for (const [entityName, permissions] of this.getRoleWithInherited(role).flatMap(it => Object.entries(this.schema.acl.roles[it].entities))) {
			const entityGrants = result.get(entityName) ?? { root: createEntityGrants(), through: createEntityGrants() }
			result.set(entityName, entityGrants)
			const { root, through } = splitEntityPermissions(permissions)
			mergeOperations(entityGrants.root, root.operations)
			mergeOperations(entityGrants.through, through.operations)
		}
		return result
	}

	/** The role and all roles it inherits, each once, also when they inherit each other. */
	private getRoleWithInherited(role: string, visited: Set<string> = new Set()): string[] {
		// own-property check: a managed role need not be declared, and may be named like an Object.prototype member
		if (Object.prototype.hasOwnProperty.call(this.schema.acl.roles, role) && !visited.has(role)) {
			visited.add(role)
			for (const inherited of this.schema.acl.roles[role].inherits ?? []) {
				this.getRoleWithInherited(inherited, visited)
			}
		}
		return [...visited]
	}
}

const createEntityGrants = (): EntityGrants => ({
	fields: { read: new Map(), update: new Map() },
})

const mergeGrant = (current: Grant | undefined, predicate: Acl.Predicate | undefined): Grant | undefined => {
	if (predicate === undefined || predicate === false) {
		return current
	}
	return predicate === true || current === 'all' ? 'all' : 'some'
}

const mergeOperations = (target: EntityGrants, operations: Acl.ThroughOperations): void => {
	for (const operation of ['read', 'update'] as const) {
		for (const [field, predicate] of Object.entries(operations[operation] ?? {})) {
			const grant = mergeGrant(target.fields[operation].get(field), predicate)
			if (grant !== undefined) {
				target.fields[operation].set(field, grant)
			}
		}
	}
	target.delete = mergeGrant(target.delete, operations.delete)
}

/** The engine lets a role reach every row on which at least one field is granted. */
const getRowGrant = (grants: EntityGrants | undefined, operation: FieldOperation): Grant | undefined => {
	const fieldGrants = [...grants?.fields[operation].values() ?? []]
	return fieldGrants.includes('all') ? 'all' : fieldGrants[0]
}

const describeWarning = (code: AclWarningCode, subject: string, rules: readonly AclWarningRule[], reasons: readonly string[]): string => {
	const roles = [...new Set(rules.flatMap(it => it.roles))].map(it => `"${it}"`).join(', ')
	const targets = rules.map(it => it.path.slice(it.path.lastIndexOf('.') + 1)).join(', ')
	switch (code) {
		case 'ACL_UNRESTRICTED_MEMBER_MANAGEMENT':
			return subject === '*'
				? `Members with role(s) ${roles} can manage members with any role. List the roles they may manage.`
				: `Members with role(s) ${roles} can manage members with the role "${subject}", which ${reasons.join(' or ')}. `
					+ 'Allow only weaker roles and match each variable to a variable of the managing role.'
		case 'ACL_READABLE_SECRET':
			return `Role(s) ${roles} can read ${targets} of the entity ${subject}, and the name suggests a secret. `
				+ 'Leave it out of the fields the role can read.'
		case 'ACL_UNRESTRICTED_FILES':
			return `Role(s) ${roles} can ${targets} the entity ${subject} without a condition, but cannot read every row of the entities that reference it. `
				+ 'Add a condition over the referencing entity.'
	}
}
