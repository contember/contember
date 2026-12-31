import { Acl, Model, ProjectRole, Schema } from '@contember/schema'
import { deepCompare, getRoleVariables, normalizeSchema, splitEntityPermissions } from '@contember/schema-utils'

type Grant = {
	readonly operation: string
	readonly predicate: true | Acl.PredicateDefinition
	readonly isThroughOnly: boolean
}

/**
 * Names the entities (`Article`) and fields (`Article.title`) of the `current` model to which `admin` lacks a right that it has in `server`
 * or in `target`, and those that only this run has, where no state gives it any. Also `admin.stages` when it lacks
 * one, and `admin.variables` when they change in `target`, for better or worse. An `admin` that the ACL does not define may do everything, so it lacks nothing.
 *
 * It only informs: nobody knows which rights a data migration needs until it runs.
 */
export const findLateRights = ({ server, current, target }: { server: Schema; current: Schema; target: Schema }): string[] => {
	if (!current.acl.roles[ProjectRole.ADMIN]) {
		return []
	}
	const [serverAcl, currentAcl, targetAcl] = [server, current, target].map(it => normalizeSchema(it).acl)
	const isLate = (getGrants: (acl: Acl.Schema) => Grant[]) => {
		const grants = getGrants(currentAcl)
		return [...getGrants(serverAcl), ...getGrants(targetAcl)].some(grant => !grants.some(it => includesGrant(it, grant)))
	}
	const isTemporary = (entity: string, field: string) => !server.model.entities[entity]?.fields[field] || !target.model.entities[entity]?.fields[field]

	const entities = Object.values(current.model.entities).flatMap((entity): string[] => {
		if (!server.model.entities[entity.name]) {
			return [entity.name]
		}
		return [
			...isLate(it => getEntityGrants(it, ProjectRole.ADMIN, entity)) ? [entity.name] : [],
			...Object.keys(entity.fields)
				.filter(field => {
					const getGrants = (acl: Acl.Schema) => getFieldGrants(acl, ProjectRole.ADMIN, entity.name, field)
					return isLate(getGrants) || (isTemporary(entity.name, field) && getGrants(currentAcl).length === 0)
				})
				.map(field => `${entity.name}.${field}`),
		]
	})
	const [currentStages, targetStages] = [currentAcl, targetAcl].map(it => it.roles[ProjectRole.ADMIN].stages ?? [])
	const lacksStage = currentStages !== '*' && (targetStages === '*' || targetStages.some(it => !currentStages.includes(it)))
	const [currentVariables, targetVariables] = [currentAcl, targetAcl].map(it => getRoleVariables(ProjectRole.ADMIN, it))
	return [
		...lacksStage ? ['admin.stages'] : [],
		...deepCompare(currentVariables, targetVariables).length > 0 ? ['admin.variables'] : [],
		...entities,
	]
}

const includesGrant = (grant: Grant, other: Grant): boolean =>
	grant.operation === other.operation
	&& (!grant.isThroughOnly || other.isThroughOnly)
	&& (grant.predicate === true || deepCompare(grant.predicate, other.predicate).length === 0)

const getFieldGrants = (acl: Acl.Schema, role: string, entity: string, field: string): Grant[] =>
	getOwnAndInherited(acl, role).flatMap(({ entities }) =>
		(['read', 'create', 'update'] as const).flatMap(operation => resolveGrants(entities[entity], operation, it => it[operation]?.[field]))
	)

/** The rights to the entity as a whole. */
const getEntityGrants = (acl: Acl.Schema, role: string, { name, view }: Model.Entity): Grant[] =>
	getOwnAndInherited(acl, role).flatMap(({ entities, content }) => {
		const { customPrimary = acl.customPrimary, refreshMaterializedView = content?.refreshMaterializedView } = entities[name]?.operations ?? {}
		return [
			...resolveGrants(entities[name], 'delete', it => it.delete),
			...Object.entries({ customPrimary, refreshMaterializedView: view?.materialized && refreshMaterializedView })
				.filter(([, isAllowed]) => isAllowed)
				.map(([operation]): Grant => ({ operation, predicate: true, isThroughOnly: false })),
		]
	})

const getOwnAndInherited = (acl: Acl.Schema, name: string): Acl.RolePermissions[] => {
	const role = acl.roles[name]
	return role ? [role, ...(role.inherits ?? []).flatMap(it => getOwnAndInherited(acl, it))] : []
}

const resolveGrants = (
	permissions: Acl.EntityPermissions | undefined,
	operation: string,
	getPredicate: (operations: Acl.ThroughOperations) => Acl.Predicate | undefined,
): Grant[] => {
	if (!permissions) {
		return []
	}
	const { root, through } = splitEntityPermissions(permissions)
	return [root, through].flatMap(({ operations, predicates }) => {
		const reference = getPredicate(operations)
		return reference
			? [{ operation, predicate: reference === true ? reference : predicates[reference], isThroughOnly: operations === through.operations }]
			: []
	})
}
