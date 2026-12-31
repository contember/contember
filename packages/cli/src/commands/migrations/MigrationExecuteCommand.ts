import { Command, CommandConfiguration, Input, Output } from '@contember/cli-common'
import { MigrationExecutionFacade } from '../../lib/migrations/MigrationExecutionFacade.js'
import type { LateRights } from '@contember/migrations-client'
import type { EnvelopeCoverageResult } from '../../lib/tenant/workloadIdentity/envelopeCoverage.js'

type Args = {}

type Options = {
	until?: string
	force: boolean
	yes?: boolean
	['no-snapshot']?: boolean
}

type MigrationExecutor = Pick<MigrationExecutionFacade, 'execute'>

export class MigrationExecuteCommand extends Command<Args, Options> {
	constructor(
		private readonly migrationExecutorFacade: MigrationExecutor,
	) {
		super()
	}

	protected configure(configuration: CommandConfiguration<Args, Options>): void {
		configuration.description('Executes migrations on Contember server.')
		configuration.option('force')
			.description('Ignore migrations order and missing migrations (dev only)')
		configuration.option('until')
			.valueRequired()
			.description('Execute all migrations leading up to, and inclusive of, a specified migration')
		configuration.option('no-snapshot')
			.valueNone()
			.description('Do not bootstrap a fresh database from snapshot.json; replay every migration instead')
		configuration //
			.option('yes')
			.valueNone()
			.description('Do not ask for confirmation.')
	}

	protected async execute(input: Input<Args, Options>, output: Output): Promise<void> {
		const force = input.getOption('force')
		const until = input.getOption('until')

		let envelopeCoverage: EnvelopeCoverageResult | null = null
		const uncheckedStateChanges: string[] = []
		const lateRights: LateRights[] = []
		let keptServerState = false
		const changed = await this.migrationExecutorFacade.execute({
			force,
			until,
			requireConfirmation: !input.getOption('yes'),
			useSnapshot: input.getOption('no-snapshot') !== true,
			onEnvelopeCoverage: result => {
				envelopeCoverage = result
			},
			onUncheckedStateChanges: migrations => {
				uncheckedStateChanges.push(...migrations)
			},
			onLateRights: it => {
				lateRights.push(...it)
			},
			onKeptServerState: () => {
				keptServerState = true
			},
		})
		const result = {
			status: changed ? 'completed' : 'noop',
			until: until ?? null,
			envelopeCoverage,
			...(uncheckedStateChanges.length > 0 ? { uncheckedStateChanges } : {}),
			...(lateRights.length > 0 ? { lateRights } : {}),
			...(keptServerState ? { keptServerState } : {}),
		}
		output.data(result, {
			human: value => value.status === 'completed' ? 'Migrations executed' : 'No migrations to execute',
			quiet: value => value.status,
		})
	}
}
