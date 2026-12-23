import { Acl, Input } from '@contember/schema'
import { getRoleVariables } from '../acl/index.js'
import { conditionSchema } from '../type-schema/index.js'
import { assertNever } from '../utils/index.js'

export class MembershipResolver {
	public static UnknownIdentity = { identityId: '00000000-0000-0000-0000-000000000000' }

	resolve(
		acl: Acl.Schema,
		memberships: readonly Acl.Membership[],
		identity: {
			identityId: string
			personId?: string
		},
		isAssumed: boolean,
	): MembershipReadResult {
		const errors: MembershipValidationError[] = []
		const parsed: ParsedMembership[] = []
		const roles = acl.roles
		for (const membership of memberships) {
			// own-property lookup so a role named `__proto__` / `constructor` resolves to "not found"
			// rather than an inherited Object.prototype member
			if (!Object.prototype.hasOwnProperty.call(roles, membership.role)) {
				errors.push(new MembershipValidationError(membership.role, MembershipValidationErrorType.ROLE_NOT_FOUND))
				continue
			}
			const roleVariables = getRoleVariables(membership.role, acl)
			for (const variable of membership.variables) {
				const roleVariable = Object.prototype.hasOwnProperty.call(roleVariables, variable.name) ? roleVariables[variable.name] : undefined
				if (!roleVariable || (!isAssumed && roleVariable.type === Acl.VariableType.predefined)) {
					errors.push(
						new MembershipValidationError(
							membership.role,
							MembershipValidationErrorType.VARIABLE_NOT_FOUND,
							variable.name,
						),
					)
				}
			}
			const [membershipErrors, parsedVariables] = this.readMembershipVariables(roleVariables, membership, identity, isAssumed)
			errors.push(...membershipErrors)
			parsed.push({
				role: membership.role,
				variables: parsedVariables,
			})
		}
		return new MembershipReadResult(errors, parsed)
	}

	private readMembershipVariables(roleVariables: Acl.Variables, membership: Acl.Membership, identity: {
		identityId: string
		personId?: string
	}, isAssumed: boolean): [MembershipValidationError[], ParsedMembershipVariable[]] {
		const errors: MembershipValidationError[] = []
		const parsedVariables: ParsedMembershipVariable[] = []
		for (const [name, variable] of Object.entries(roleVariables)) {
			const inputVariable = membership.variables.find(it => it.name === name)
			if (variable.type === Acl.VariableType.predefined) {
				switch (variable.value) {
					case 'identityID':
						parsedVariables.push({
							name,
							condition: { in: isAssumed && inputVariable ? inputVariable.values : [identity.identityId] },
						})
						break
					case 'personID':
						parsedVariables.push({
							name,
							condition: isAssumed && inputVariable
								? { in: inputVariable.values }
								: identity.personId
								? { in: [identity.personId] }
								: variable.fallback ?? { in: [] },
						})
						break
					default:
						parsedVariables.push({ name, condition: { never: true } })
						errors.push(new MembershipValidationError(membership.role, MembershipValidationErrorType.VARIABLE_INVALID, name))
						break
				}
				continue
			}

			if (!inputVariable) {
				if (variable.fallback) {
					parsedVariables.push({ name, condition: variable.fallback })
				} else {
					errors.push(new MembershipValidationError(membership.role, MembershipValidationErrorType.VARIABLE_EMPTY, name))
					parsedVariables.push({ name, condition: { never: true } })
				}
				continue
			}

			if (variable.type === Acl.VariableType.entity) {
				parsedVariables.push({ name, condition: { in: inputVariable.values } }) // todo: cast to int where primary is int
			} else if (variable.type === Acl.VariableType.condition) {
				try {
					const conditions = inputVariable.values.map(it => conditionSchema()(JSON.parse(it)))
					parsedVariables.push({
						name,
						// an empty `or` matches every row
						condition: conditions.length === 0 ? { never: true } : conditions.length === 1 ? conditions[0] : { or: conditions },
					})
				} catch {
					errors.push(new MembershipValidationError(membership.role, MembershipValidationErrorType.VARIABLE_INVALID, name))
					parsedVariables.push({ name, condition: { never: true } })
				}
			} else {
				assertNever(variable)
			}
		}
		return [errors, parsedVariables]
	}
}

export class MembershipReadResult {
	constructor(
		public readonly errors: MembershipValidationError[],
		public readonly memberships: ParsedMembership[],
	) {
	}
}

export class MembershipValidationError {
	constructor(
		public readonly role: string,
		public readonly error: MembershipValidationErrorType,
		public readonly variable?: string,
	) {
	}
}

export enum MembershipValidationErrorType {
	ROLE_NOT_FOUND = 'roleNotFound',
	VARIABLE_NOT_FOUND = 'variableNotFound',
	VARIABLE_EMPTY = 'variableEmpty',
	VARIABLE_INVALID = 'variableInvalid',
}

export interface ParsedMembershipVariable {
	readonly name: string
	readonly condition: Input.Condition
}

export interface ParsedMembership {
	readonly role: string
	readonly variables: readonly ParsedMembershipVariable[]
}
