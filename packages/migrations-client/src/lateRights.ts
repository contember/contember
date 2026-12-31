import { Acl, Model, ProjectRole } from '@contember/schema'
import { deepCompare, emptySchema, normalizeSchema, splitEntityPermissions } from '@contember/schema-utils'

type Grant = {
	readonly operation: string
	readonly predicate: true | Acl.PredicateDefinition
	readonly isThroughOnly: boolean
}

/**
 * Names the entities (`Article`) and fields (`Article.title`) of `model` that `admin` lacks rights to under `acl`, and either gets them
 * from `targetAcl`, or did not find them on the server. An `admin` that `acl` does not define may do everything, so it lacks nothing.
 *
 * It only informs: nobody knows which rights a data migration needs until it runs.
 */
export const findLateRights = ({ model, serverModel, acl, targetAcl }: {
	model: Model.Schema
	serverModel: Model.Schema
	acl: Acl.Schema
	targetAcl: Acl.Schema
}): string[] => {
	if (!acl.roles[ProjectRole.ADMIN]) {
		return []
	}
	const normalize = (acl: Acl.Schema) => normalizeSchema({ ...emptySchema, model, acl }).acl
	const [currentAcl, finalAcl] = [normalize(acl), normalize(targetAcl)]
	return Object.values(model.entities).flatMap((entity): string[] => {
		if (!serverModel.entities[entity.name]) {
			return [entity.name]
		}
		const isLate = (getGrants: (acl: Acl.Schema) => Grant[]) => {
			const current = getGrants(currentAcl)
			return getGrants(finalAcl).some(grant => !current.some(it => includesGrant(it, grant)))
		}
		return [
			...isLate(it => getEntityGrants(it, ProjectRole.ADMIN, entity)) ? [entity.name] : [],
			...Object.keys(entity.fields)
				.filter(field => !serverModel.entities[entity.name].fields[field] || isLate(it => getFieldGrants(it, ProjectRole.ADMIN, entity.name, field)))
				.map(field => `${entity.name}.${field}`),
		]
	})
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
