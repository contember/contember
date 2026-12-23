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
		// A membership with an emptied variable grants nothing, so it is the same as leaving the role out.
		const isEmptied = membership.variables.some(it => it.values.length === 0)
			|| old?.variables.some(({ name }) => !membership.variables.some(it => it.name === name))
		if (!old) {
			input.push({
				role: membership.role,
				operation: isEmptied ? 'none' : 'create',
				variables: createMembershipVariablePatch([], membership.variables),
			})
		} else if (isEmptied) {
			input.push(createMembershipRemoval(old))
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
			input.push(createMembershipRemoval(old))
		}
	}

	return input
}

/** Lists every value the caller sees: the ACL checks them, and the values it does not list are kept. */
const createMembershipRemoval = ({ role, variables }: Acl.Membership): MembershipUpdateInput => ({
	role,
	operation: 'remove',
	variables: variables.map(({ name, values }) => ({ name, append: [], remove: values })),
})

const createMembershipVariablePatch = (
	oldVariables: readonly Acl.MembershipVariable[],
	newVariables: readonly Acl.MembershipVariable[],
): VariablePatchInput[] =>
	newVariables.map(({ name, values }) => {
		const oldValues = oldVariables.find(it => it.name === name)?.values ?? []
		return {
			name,
			append: values.filter(it => !oldValues.includes(it)),
			remove: oldValues.filter(it => !values.includes(it)),
		}
	})
