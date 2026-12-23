import { MembershipInput, MembershipUpdateInput, VariablePatchInput } from '../commands/index.js'
import { Acl } from '@contember/schema'

export const createSetMembershipVariables = (memberships: readonly Acl.Membership[]): MembershipInput[] => {
	return memberships.map(it => ({
		role: it.role,
		variables: it.variables.map(it => ({ name: it.name, set: it.values })),
	}))
}
export const createAppendMembershipVariables = (memberships: readonly Acl.Membership[]): MembershipInput[] => {
	return memberships.map(it => ({
		role: it.role,
		variables: it.variables.map(it => ({ name: it.name, append: it.values, remove: [] })),
	}))
}

export const createMembershipModification = (
	oldMemberships: readonly Acl.Membership[],
	newMemberships: readonly Acl.Membership[],
): MembershipUpdateInput[] => {
	const input: MembershipUpdateInput[] = []
	for (const membership of newMemberships) {
		const old = oldMemberships.find(it => it.role === membership.role)
		if (!old) {
			input.push({
				role: membership.role,
				operation: 'create',
				variables: createMembershipVariablePatch([], membership.variables),
			})
		} else {
			input.push({
				role: membership.role,
				operation: 'update',
				variables: createMembershipVariablePatch(old.variables, membership.variables),
			})
		}
	}
	for (const old of oldMemberships) {
		const newMembership = newMemberships.find(it => it.role === old.role)
		if (!newMembership) {
			input.push({
				role: old.role,
				operation: 'remove',
				variables: createMembershipVariablePatch(old.variables, []), // what the caller sees, for the ACL check and the removal
			})
		}
	}

	return input
}

const createMembershipVariablePatch = (
	oldVariables: readonly Acl.MembershipVariable[],
	newVariables: readonly Acl.MembershipVariable[],
): VariablePatchInput[] => {
	const update = newVariables.map(({ name, values }): VariablePatchInput => {
		const oldValues = oldVariables.find(it => it.name === name)?.values ?? []
		return {
			name,
			append: values.filter(it => !oldValues.includes(it)),
			remove: oldValues.filter(it => !values.includes(it)),
		}
	})
	const newNames = newVariables.map(it => it.name)
	const omitted = oldVariables
		.filter(it => !newNames.includes(it.name))
		.map((it): VariablePatchInput => ({ name: it.name, append: [], remove: it.values }))
	return [...update, ...omitted]
}
