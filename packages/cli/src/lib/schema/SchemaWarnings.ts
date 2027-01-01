import { Output } from '@contember/cli-common'
import { Schema } from '@contember/schema'
import { AclLinter, IntendedAclRule } from '@contember/schema-utils'
import { ParseError } from '@contember/typesafe'
import { SchemaLoader } from './SchemaLoader.js'

export type SchemaWarning = {
	path: string
	code: string
	message: string
	/** The entries for `intendedAclRules` to write into the project when the warned rule is intended. */
	ifIntended?: string
}

/** Expects a schema that passed `SchemaValidator`. The result is advice only and must not affect an exit code. */
export const collectSchemaWarnings = async (schemaLoader: SchemaLoader, schema: Schema): Promise<SchemaWarning[]> => {
	const warnings: SchemaWarning[] = []
	let intendedRules: readonly IntendedAclRule[] = []
	try {
		intendedRules = await schemaLoader.loadIntendedAclRules()
	} catch (e) {
		if (!(e instanceof ParseError)) {
			throw e
		}
		warnings.push({
			path: e.path.join('.'),
			code: 'ACL_INVALID_INTENDED_RULES',
			message: `The intendedAclRules export in api/index.ts is ignored, ${e.message}`,
		})
	}
	for (const { code, rules, message } of AclLinter.lint(schema, intendedRules)) {
		const marks = rules.map(({ path, roles }) => JSON.stringify({ code, path, roles, reason: '<why>' }))
		warnings.push({
			path: rules.map(it => it.path).join(', '),
			code,
			message,
			ifIntended: `add to "export const intendedAclRules = [...]" in api/index.ts: ${marks.join(', ')}`,
		})
	}
	return warnings
}

export const printSchemaWarnings = (warnings: readonly SchemaWarning[], output: Output): void => {
	for (const { path, code, message, ifIntended } of warnings) {
		output.warn(`Warning: [${code}] ${message}`)
		output.info(`  Rule: ${path}`)
		if (ifIntended !== undefined) {
			output.info(`  If it is intended, ${ifIntended}`)
		}
	}
}
