import { Acl, Input } from '@contember/schema'
import { getRoleVariables, ParsedMembership } from '@contember/schema-utils'

export const createAclVariables = (
	aclSchema: Acl.Schema,
	memberships: readonly ParsedMembership[],
): Acl.VariablesMap => {
	const variablesEntries = memberships.flatMap(
		membership => {
			const roleVariables = getRoleVariables(membership.role, aclSchema)
			const membershipVariablesMap = Object.fromEntries(membership.variables.map(it => [it.name, it.condition]))

			return Object.keys(roleVariables).flatMap((name): [string, Input.Condition][] => {
				const condition = membershipVariablesMap[name]
				return condition === undefined ? [] : [[prefixVariable(membership.role, name), condition]]
			})
		},
	)

	return Object.fromEntries(variablesEntries)
}

export const prefixVariable = (role: string, variableName: string) => `${role}__${variableName}`
