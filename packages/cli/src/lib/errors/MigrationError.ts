import { CliError, ExitCode } from '@contember/cli-common'
import type { MigrateError } from '@contember/migrations-client'

/** The System API client throws a rejected `migrate` / `migrateFromSnapshot` as the plain list of errors the server returned. */
export const isMigrateErrorList = (value: unknown): value is readonly [MigrateError, ...MigrateError[]] =>
	Array.isArray(value) && value.length > 0 && value.every(isMigrateError)

/**
 * The server puts each validation error, the database's detail and the SQL on its own line. A fatal error is
 * rendered on one line, so the lines are joined with a visible separator; `details` keep the original text.
 */
export const toMigrationCliError = (errors: readonly [MigrateError, ...MigrateError[]]): CliError =>
	new CliError(errors.map(it => it.message.trim().replace(/\s*\n\s*/g, ' | ')).join(' | '), {
		code: errors[0].code,
		exitCode: ExitCode.InputError,
		details: errors,
	})

const isMigrateError = (value: unknown): boolean =>
	typeof value === 'object' && value !== null
	&& 'code' in value && typeof value.code === 'string'
	&& 'migration' in value && typeof value.migration === 'string'
	&& 'message' in value && typeof value.message === 'string'
