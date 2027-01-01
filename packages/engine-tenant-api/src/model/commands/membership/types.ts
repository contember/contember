export type VariablePatchInput = {
	name: string
	remove: ReadonlyArray<string>
	append: ReadonlyArray<string>
}

export type VariableUpdateInput =
	| {
		name: string
		set: ReadonlyArray<string>
	}
	| VariablePatchInput

export type MembershipInput = {
	role: string
	variables: VariableUpdateInput[]
}

export type MembershipUpdateInput = {
	role: string
	/** `none` is checked by the ACL, but writes nothing. */
	operation: 'update' | 'create' | 'remove' | 'none'
	/** Never a `set`: the caller may not see every stored value, and a `set` would drop the hidden ones. */
	variables: VariablePatchInput[]
}
