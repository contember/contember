import { MigrationPrinter } from './MigrationPrinter.js'
import {
	DataMigrationFactoryError,
	getChangedStateParts,
	isSchemaMigration,
	LateRights,
	MigrateErrorCode,
	MigrationExecutor,
	MigrationToExecuteOkStatus,
	SchemaState,
	SchemaStateManager,
	SchemaVersionBuilder,
	SnapshotFile,
} from '@contember/migrations-client'
import { MigrationsStatusFacade } from './MigrationsStatusFacade.js'
import { MigrationSnapshotFacade } from './MigrationSnapshotFacade.js'
import { MigrationVersionHelper } from '@contember/engine-common'
import { deepCompare } from '@contember/schema-utils'
import type { SchemaStatePart } from '@contember/schema-migrations'
import type { SchemaLoader } from '../schema/SchemaLoader.js'
import { SystemClientProvider } from '../SystemClientProvider.js'
import { TenantClientProvider } from '../TenantClientProvider.js'
import { RemoteProjectProvider } from '../project/RemoteProjectProvider.js'
import { CliError, ExitCode, Output, toCliError } from '@contember/cli-common'
import { GraphQlClientError } from '@contember/graphql-client'
import { promptSelect } from '../prompt/index.js'
import { UndefinedActionsVariablesChecker } from '../actions/UndefinedActionsVariablesChecker.js'
import type { ApiCredentials } from '../credentials/ApiCredentials.js'
import {
	describeEnvelopeCoverageIssue,
	type EnvelopeCoverageResult,
	findUncoveredEnvelopeRules,
} from '../tenant/workloadIdentity/envelopeCoverage.js'
import type { RemoteWorkloadIdentityTrust } from '../tenant/workloadIdentity/model.js'

export class MigrationExecutionFacade {
	constructor(
		private readonly systemClientProvider: SystemClientProvider,
		private readonly tenantClientProvider: TenantClientProvider,
		private readonly projectProvider: RemoteProjectProvider,
		private readonly schemaVersionBuilder: SchemaVersionBuilder,
		private readonly migrationPrinter: MigrationPrinter,
		private readonly migrationExecutor: MigrationExecutor,
		private readonly migrationStatusFacade: MigrationsStatusFacade,
		private readonly schemaStateManager: SchemaStateManager,
		private readonly migrationSnapshotFacade: MigrationSnapshotFacade,
		private readonly undefinedActionsVariablesChecker: UndefinedActionsVariablesChecker,
		private readonly schemaLoader: SchemaLoader,
		private readonly output: Output = new Output(),
	) {
	}

	execute = async ({
		requireConfirmation,
		force,
		until,
		additionalMessage,
		useSnapshot = true,
		onConfirmed,
		onEnvelopeCoverage,
		onUncheckedStateChanges,
		onLateRights,
		onKeptServerState,
	}: {
		requireConfirmation: boolean | ((migrations: MigrationToExecuteOkStatus[]) => boolean)
		force?: boolean
		until?: string
		additionalMessage?: string
		useSnapshot?: boolean
		onConfirmed?: () => void
		/** Receives the workload envelope coverage check, so a command can put it into its `--json` payload. */
		onEnvelopeCoverage?: (result: EnvelopeCoverageResult) => void
		/** Receives the migrations whose changes state/ overrides and maybe lacks, when the project schema did not load for the check. */
		onUncheckedStateChanges?: (migrations: string[]) => void
		/** Receives the function migrations of schema state mode that run before `admin` gets some of its rights. */
		onLateRights?: (lateRights: LateRights[]) => void
		/** Called when the server has a schema state that this run does not replace, because the project has no state/. */
		onKeptServerState?: () => void
	}): Promise<boolean> => {
		const project = this.projectProvider.get()
		const stateMode = await this.schemaStateManager.isStateMode()
		const schemaState = stateMode ? await this.schemaStateManager.readState() : undefined
		// An older target never moves the state on its own, only together with the migrations it runs.
		const mayUpdateStateOnly = schemaState !== undefined && !until
		const localMigrations = await this.migrationStatusFacade.getLocalMigrationFiles()

		if (until && schemaState) {
			this.output.warn(
				'Warning: the state files reflect the latest schema. With --until, they are not applied while migrations remain: rights, validation, actions and settings stay as they are, without what names a removed entity or field. Run "migrations execute" without --until to sync them.',
			)
		}
		if (localMigrations.length === 0 && !mayUpdateStateOnly) {
			this.output.info('No migrations to execute')
			return false
		}

		let migrationsToConfirm: MigrationToExecuteOkStatus[] = []
		let laterMigrations: MigrationToExecuteOkStatus[] = []
		let isEmptyProject = true
		if (localMigrations.length > 0) {
			const status = await this.resolvePreflightStatus({ force })
			isEmptyProject = !status.allMigrations.some(it => 'executedMigration' in it)
			if (!stateMode && !isEmptyProject) {
				await this.warnAboutKeptServerState(onKeptServerState)
			}
			migrationsToConfirm = until
				? status.migrationsToExecute.filter(it => it.version <= MigrationVersionHelper.extractVersion(until))
				: status.migrationsToExecute
			laterMigrations = status.migrationsToExecute.slice(migrationsToConfirm.length)
			if (migrationsToConfirm.length === 0 && !mayUpdateStateOnly) {
				this.output.info('No migrations to execute')
				return false
			}
			if (migrationsToConfirm.length > 0) {
				this.output.info('Will execute following migrations:')
				migrationsToConfirm.forEach(it => this.output.info(it.name))
			}
		}
		if (schemaState) {
			await this.assertNoLostStateChange(migrationsToConfirm, schemaState, onUncheckedStateChanges)
			if (!isEmptyProject) {
				await this.warnAboutLateRights({ migrations: migrationsToConfirm, laterMigrations, schemaState, onLateRights })
			}
		}
		if (schemaState && localMigrations.length === 0) {
			this.output.info('Will update schema state')
		}
		if (additionalMessage) {
			this.output.info(additionalMessage)
		}
		onEnvelopeCoverage?.(await this.checkEnvelopeCoverage(project.name, until))

		if (typeof requireConfirmation === 'function' ? requireConfirmation(migrationsToConfirm) : requireConfirmation) {
			if (!this.output.canPrompt()) {
				throw new CliError('TTY not available. Pass --yes to confirm execution.', {
					code: 'TTY_UNAVAILABLE',
					exitCode: ExitCode.InputError,
				})
			}
			do {
				const action = await promptSelect(this.output, {
					message: 'Do you want to continue?',
					choices: [
						{ value: 'yes', title: migrationsToConfirm.length > 0 ? 'Execute migrations' : 'Update schema state' },
						...(migrationsToConfirm.length > 0 ? [{ value: 'describe', title: 'Describe migrations' }] : []),
						{ value: 'no', title: 'Abort' },
					],
				})
				if (action === 'describe') {
					const schema = await this.schemaVersionBuilder.buildSchemaUntil(migrationsToConfirm[0].version)
					for (const migration of migrationsToConfirm) {
						const content = await migration.localMigration.getContent()
						if (isSchemaMigration(content)) {
							this.migrationPrinter.printMigrationDescription(schema, content, { noSql: true })
						}
					}
					continue
				}
				if (action === 'yes') {
					onConfirmed?.()
					break
				}
				throw new CliError('Migration execution aborted', {
					code: 'OPERATION_ABORTED',
					exitCode: ExitCode.InputError,
				})
			} while (true)
		}

		await this.tenantClientProvider.get().createProject(project.name, true, { noDeployToken: true })

		const snapshot = useSnapshot ? await this.getSnapshotToApply({ until }) : undefined

		let status = await this.migrationStatusFacade.resolveMigrationsStatus({ force })
		let migrations = until
			? status.migrationsToExecute.filter(it => it.version <= MigrationVersionHelper.extractVersion(until))
			: status.migrationsToExecute
		if (mayUpdateStateOnly && migrations.length === 0) {
			this.output.info('Updating schema state')
		}
		if (snapshot) {
			this.output.info(`Will bootstrap from snapshot (${snapshot.covers.length} migrations up to ${snapshot.version})`)
		}
		if (migrations.length === 0 && !mayUpdateStateOnly && !snapshot) {
			this.output.info('No pending migrations to execute')
			return false
		}

		if (snapshot) {
			// The state is of the latest model. With migrations after the snapshot it is pushed with them; until then the project has no rights.
			const isLatest = status.migrationsToExecute.every(it => it.version <= snapshot.version)
			await this.applySnapshot(snapshot, isLatest ? schemaState : undefined)
			status = await this.migrationStatusFacade.resolveMigrationsStatus({ force })
			migrations = until
				? status.migrationsToExecute.filter(it => it.version <= MigrationVersionHelper.extractVersion(until))
				: status.migrationsToExecute
		}

		const apiToken = await resolveContentMigrationToken(project.credentials, migrations)
		try {
			await this.migrationExecutor.executeMigrations({
				client: this.systemClientProvider.get(),
				migrations,
				schemaState,
				laterMigrations: status.migrationsToExecute.slice(migrations.length),
				contentMigrationFactoryArgs: {
					apiToken,
					apiBaseUrl: project.endpoint,
					projectName: project.name,
					schemaVersionBuilder: this.schemaVersionBuilder,
				},
				log: message => this.output.info(message),
				force,
			})
		} catch (e) {
			if (e instanceof DataMigrationFactoryError) {
				throw this.describeFactoryError(e)
			}
			if (isViewReplaceFailure(e)) {
				this.output.error(
					"\nAn in-place view update (CREATE OR REPLACE VIEW) failed — Postgres rejects it (SQLSTATE 42P16) when a view's"
						+ ' output columns changed (e.g. reordered or retyped) even though its fields did not.\n'
						+ 'Re-generate the migration with `migrations diff <name> --recreate-views` to drop & recreate the affected'
						+ ' views (and their dependants) instead.\n',
				)
			}
			throw e
		}
		await this.undefinedActionsVariablesChecker.check(
			project,
			async () => (await this.schemaVersionBuilder.buildSchema(until ? MigrationVersionHelper.extractVersion(until) : undefined)).actions,
		)
		return true
	}

	/** A version from before the switch to schema state mode, for example in a rollback, does not bring back its own rights. */
	private async warnAboutKeptServerState(onKeptServerState?: () => void): Promise<void> {
		let hasSchemaState: boolean
		try {
			hasSchemaState = await this.systemClientProvider.get().hasSchemaState()
		} catch (error) {
			if (!(error instanceof CliError)) {
				throw error
			}
			this.output.warn(`Could not check whether the server has a schema state, which this version of the project does not have (${error.code}).`)
			return
		}
		if (!hasSchemaState) {
			return
		}
		onKeptServerState?.()
		this.output.warn(
			'Warning: this version of the project has no state/ directory, but the server has ACL, validation, actions and settings from the state/ files'
				+ ' of another version. They stay on the server, except for what the migrations of this run change in them.',
		)
		this.output.warn('To replace them with those of this version, run "migrations:init-state" in it, and then execute again.')
	}

	/**
	 * The state files override what migrations do to ACL, validation, actions and settings. A branch started before the switch to
	 * schema state mode still brings such migrations; unless state/ was regenerated after the merge, their change would be lost.
	 */
	private async assertNoLostStateChange(
		migrations: MigrationToExecuteOkStatus[],
		schemaState: SchemaState,
		onUnchecked?: (migrations: string[]) => void,
	): Promise<void> {
		const overridden: string[] = []
		const changedParts = new Set<SchemaStatePart>()
		for (const { name, localMigration } of migrations) {
			const parts = getChangedStateParts(await localMigration.getContent())
			if (parts.length > 0) {
				overridden.push(name)
				parts.forEach(it => changedParts.add(it))
			}
		}
		if (overridden.length === 0) {
			return
		}
		let projectState: SchemaState
		try {
			projectState = SchemaStateManager.schemaStateFromSchema(await this.schemaLoader.loadSchema())
		} catch (e) {
			this.output.warn(
				`Warning: pending migrations change ACL, validation, actions or settings, which the state/ files override: ${overridden.join(', ')}.`
					+ ` Could not check that state/ contains their changes, because the project schema did not load: ${e instanceof Error ? e.message : e}`,
			)
			onUnchecked?.(overridden)
			return
		}
		const [difference] = [...changedParts].flatMap(part =>
			deepCompare(toComparable(projectState[part], [part]), toComparable(schemaState[part], [part]), [part])
		)
		if (difference) {
			throw new CliError(
				'The state/ files do not match the project schema, and they override the changes of ACL, validation, actions or settings'
					+ ` in pending migrations: ${overridden.join(', ')}. Run "migrations:diff <name>" to update state/, then execute again.`
					+ ` First difference of the project schema and state/: ${difference.path.join('.')}: ${difference.message}`,
				{ code: 'SCHEMA_STATE_OUTDATED', exitCode: ExitCode.InputError },
			)
		}
	}

	/**
	 * Which rights a function needs is known only when it runs, so this cannot refuse the run. A function without a right mostly fails,
	 * but one that only sees fewer rows ends as executed, so the caller has to learn about it also from a run that passes.
	 */
	private async warnAboutLateRights({ onLateRights, ...args }: {
		migrations: MigrationToExecuteOkStatus[]
		laterMigrations: MigrationToExecuteOkStatus[]
		schemaState: SchemaState
		onLateRights?: (lateRights: LateRights[]) => void
	}): Promise<void> {
		const lateRights = await this.migrationExecutor.findLateRights({ client: this.systemClientProvider.get(), ...args })
		if (lateRights.length === 0) {
			return
		}
		onLateRights?.(lateRights)
		// By lines, because the output drops line breaks inside a message.
		this.output.warn(
			'Warning: the state/ files are applied only at the end of the run. Until then, function migrations have only the rights that are on the server now.'
				+ ' The "admin" role lacks some of its rights to:',
		)
		for (const { migration, rights } of lateRights) {
			this.output.warn(`- in ${migration}: ${listFirst(rights)}`)
		}
		this.output.warn(
			'If a function needs them, it fails after the migrations before it are applied, or it sees fewer rows. In that case do not run this; split the'
				+ ` deploy in two. ${splitAdvice}`,
		)
	}

	private describeFactoryError({ migration, executed, pending, lateRights, cause }: DataMigrationFactoryError): CliError {
		const { message, exitCode } = toCliError(cause)
		this.output.error(cause instanceof Error && cause.stack ? cause.stack : message)
		return new CliError(
			[
				// The rest can be a whole request with its response.
				`Function migration ${migration} failed: ${message.split('\n')[0]}.`,
				executed.length > 0 ? `Executed before it, and kept: ${executed.join(', ')}.` : 'No migration was executed before it.',
				`Not executed: ${pending.join(', ')}.`,
				'The state/ files were not applied: rights, validation and actions are as before, without what names a removed entity or field.',
				'What the function already wrote stays. The next "migrations:execute" starts it from its beginning.',
				'If it needs a right or a change of validation that only the new state/ files bring, running it again fails the same way.',
				...lateRights.length > 0 ? [`The "admin" role lacks some of its rights to: ${listFirst(lateRights)}.`] : [],
				`Then split the deploy. ${splitAdvice}`,
			].join(' '),
			{ code: 'FUNCTION_MIGRATION_FAILED', exitCode, details: { migration, executed, pending, lateRights, cause: message }, cause },
		)
	}

	/**
	 * Warns about workload envelope rules the schema about to be deployed leaves uncovered (§7a.2). Advisory
	 * only: a caller without `workloadIdentity:list`, or a server without workload identities, skips it.
	 */
	private async checkEnvelopeCoverage(projectName: string, until: string | undefined): Promise<EnvelopeCoverageResult> {
		let trusts: RemoteWorkloadIdentityTrust[]
		try {
			trusts = await this.tenantClientProvider.get().listWorkloadIdentityTrusts()
		} catch (error) {
			if (!(error instanceof CliError)) {
				throw error
			}
			const reason = error.code === 'TENANT_API_FORBIDDEN' || error.code === 'TENANT_API_UNAUTHORIZED'
				? 'the credential may not list workload identities (workloadIdentity:list)'
				: `listing workload identities failed (${error.code})`
			this.output.warn(`Workload identity envelope coverage check skipped: ${reason}.`)
			return { status: 'skipped', reason }
		}
		const relevant = trusts.filter(trust => trust.memberships.some(it => it.project === projectName && it.assumeMembership !== null))
		if (relevant.length === 0) {
			return { status: 'checked', issues: [] }
		}
		const schema = await this.schemaVersionBuilder.buildSchema(until ? MigrationVersionHelper.extractVersion(until) : undefined)
		const issues = findUncoveredEnvelopeRules(relevant, projectName, schema.acl)
		for (const issue of issues) {
			this.output.warn(describeEnvelopeCoverageIssue(issue))
		}
		return { status: 'checked', issues }
	}

	private async resolvePreflightStatus({ force }: { force?: boolean }) {
		try {
			return await this.migrationStatusFacade.resolveMigrationsStatus({ force })
		} catch (error) {
			const projectNotFound = error instanceof CliError
				? error.code === 'SYSTEM_API_NOT_FOUND'
				: error instanceof GraphQlClientError && error.response?.status === 404
			if (!projectNotFound) {
				throw error
			}
			return await this.migrationStatusFacade.resolveMigrationsStatusFromExecuted([], { force })
		}
	}

	private async getSnapshotToApply({ until }: { until?: string }): Promise<SnapshotFile | undefined> {
		const executed = await this.systemClientProvider.get().listExecutedMigrations()
		const snapshot = await this.migrationSnapshotFacade.getUsableSnapshot(executed)
		if (!snapshot) {
			return undefined
		}
		if (until && snapshot.version > MigrationVersionHelper.extractVersion(until)) {
			// snapshot reaches past the requested target — fall back to a normal replay
			return undefined
		}
		return snapshot
	}

	private async applySnapshot(snapshot: SnapshotFile, schemaState?: SchemaState): Promise<void> {
		this.output.info(`Bootstrapping from snapshot (collapses ${snapshot.covers.length} migrations up to ${snapshot.version})`)
		if (snapshot.contentMigrations.length > 0) {
			this.output.warn(
				`Note: ${snapshot.contentMigrations.length} content migration(s) are covered by the snapshot; their data is NOT reproduced.`,
			)
		}
		const input = await this.migrationSnapshotFacade.buildSnapshotInput(snapshot)
		try {
			await this.systemClientProvider.get().migrateFromSnapshot(input, schemaState)
		} catch (e) {
			if (isProjectNotEmptyError(e)) {
				// The project was migrated between our emptiness check and the server call (e.g. a
				// concurrent execute on a fresh database). Fall back to a normal replay rather than
				// crashing — the subsequent status resolution will pick up whatever is left to run.
				this.output.warn('Snapshot skipped: the project is no longer empty. Falling back to a full replay.')
				return
			}
			throw e
		}
		this.output.info('Snapshot applied')
	}
}

/**
 * Content migration factories receive a plain token (`ContentMigrationFactoryArgs.apiToken`), which a token
 * source does not have. Refuse up front rather than hand a factory a token that may expire mid-run.
 */
const resolveContentMigrationToken = async (credentials: ApiCredentials, migrations: readonly MigrationToExecuteOkStatus[]): Promise<string> => {
	if (credentials.staticToken !== null) {
		return credentials.staticToken
	}
	for (const migration of migrations) {
		if ((await migration.localMigration.getContent()).type === 'factory') {
			throw new CliError(
				`Migration ${migration.name} is a content migration factory, which needs a static API token; it cannot run with CONTEMBER_API_TOKEN_SOURCE.`,
				{ code: 'CONTENT_MIGRATION_REQUIRES_API_TOKEN', exitCode: ExitCode.InputError },
			)
		}
	}
	return ''
}

const isProjectNotEmptyError = (e: unknown): boolean => e instanceof CliError && e.code === MigrateErrorCode.ProjectNotEmpty

// A failed `updateView` modification surfaces as MIGRATION_FAILED whose message embeds the failing
// statement (`CREATE OR REPLACE VIEW …`). Since each modification's SQL is executed in isolation, that string
// is a precise signal that an in-place view update — and not some other statement — is what Postgres rejected.
const isViewReplaceFailure = (e: unknown): boolean =>
	e instanceof CliError && e.code === MigrateErrorCode.MigrationFailed && e.message.includes('CREATE OR REPLACE VIEW')

/** Also the way out after a failed run: its first part holds exactly the migrations that are already executed. */
const splitAdvice = 'First deploy a version of the project that has only the migrations before the function, with the state/ files of that version;'
	+ ' then deploy the rest. See "Function migrations" in the documentation of schema state mode.'

const listFirst = (items: readonly string[]): string => items.slice(0, 10).join(', ') + (items.length > 10 ? ` and ${items.length - 10} more` : '')

/**
 * The order of other lists, such as the watched fields of a trigger, carries no meaning, and CLI versions write it differently.
 * By the place in the state, because the names in it may be those of fields.
 */
const isOrdered = ([part, group, , ...rest]: readonly string[]): boolean =>
	(part === 'acl' && rest[0] === 'inherits')
	|| (part === 'validation' && rest.length > 0)
	|| (part === 'actions' && (group === 'targets' || rest.includes('orderBy')))

/** As the JSON in the files, without the order of keys, and of items where it carries no meaning. */
const toComparable = (value: unknown, path: readonly string[]): unknown => {
	if (Array.isArray(value)) {
		const items = value.map((it, index) => toComparable(it, [...path, String(index)]))
		return isOrdered(path) ? items : items.sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)
	}
	if (typeof value === 'object' && value !== null) {
		return Object.fromEntries(
			Object.entries(value).filter(([, it]) => it !== undefined).sort(([a], [b]) => a < b ? -1 : 1).map((
				[key, it],
			) => [key, toComparable(it, [...path, key])]),
		)
	}
	return value
}
