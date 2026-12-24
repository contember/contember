import { DatabaseContext } from '@contember/engine-system-api'
import { EventDispatcher } from './EventDispatcher.js'
import { ContentSchemaResolver } from '@contember/engine-http'
import { Runnable, RunnableArgs, Running, Supervisor, SupervisorOptions } from '@contember/engine-common'
import { Listener } from '@contember/database'
import { NOTIFY_CHANNEL_NAME } from '../utils/notifyChannel.js'
import { ActionsMetrics, ProjectActionsMetrics } from '../ActionsMetrics.js'

/**
 * Upper bound on how long the loop parks while idle. Even when the queue is empty (and we'd
 * otherwise wait indefinitely on a `pg_notify`), we re-check at least this often, so a lost
 * notification self-heals and the heartbeat keeps refreshing while the worker is genuinely idle.
 */
const MAX_IDLE_SLEEP_MS = 30_000

/**
 * How long `end()` waits for an in-flight batch. A webhook may take its full target timeout, which would
 * outlive a typical shutdown grace period. Events of an abandoned batch stay in processing and are
 * delivered again once their ACK timeout expires.
 */
const END_TIMEOUT_MS = 10_000

export interface ProjectDispatcherOptions {
	readonly endTimeoutMs?: number
}

export class ProjectDispatcherFactory {
	constructor(
		private readonly dispatcher: EventDispatcher,
		private readonly metrics: ActionsMetrics,
	) {
	}

	/**
	 * A supervised dispatch worker for one project. Its heartbeat series is removed only when the worker is ended for good:
	 * after a crash the supervisor drops the crashed run, so an end() during the restart backoff never reaches the dispatcher.
	 */
	public create(
		{ db, contentSchemaResolver, projectGroup, projectSlug, supervisorOptions }: {
			db: DatabaseContext
			contentSchemaResolver: ContentSchemaResolver
			projectGroup: string | undefined
			projectSlug: string
			supervisorOptions: SupervisorOptions
		},
	): Runnable {
		const metrics = this.metrics.forProject(projectGroup, projectSlug)
		const supervisor = new Supervisor(new ProjectDispatcher(this.dispatcher, db, contentSchemaResolver, projectSlug, metrics), supervisorOptions)
		return {
			run: async (args: RunnableArgs): Promise<Running> => {
				let running: Running
				try {
					running = await supervisor.run(args)
				} catch (e) {
					metrics.dispose()
					throw e
				}
				return {
					end: async () => {
						try {
							await running.end()
						} finally {
							metrics.dispose()
						}
					},
				}
			},
		}
	}

	public removeProjectMetrics(projectGroup: string | undefined, projectSlug: string): void {
		this.metrics.removeProject(projectGroup, projectSlug)
	}
}

export class ProjectDispatcher implements Runnable {
	constructor(
		private readonly dispatcher: EventDispatcher,
		private readonly db: DatabaseContext,
		private readonly contentSchemaResolver: ContentSchemaResolver,
		private readonly projectSlug: string,
		private readonly metrics: ProjectActionsMetrics,
		private readonly options: ProjectDispatcherOptions = {},
	) {
	}

	private async waitForDispatchToFinish(dispatchFinished: Promise<void>): Promise<boolean> {
		let timer: ReturnType<typeof setTimeout> | undefined
		try {
			return await Promise.race([
				dispatchFinished.then(() => true),
				new Promise<boolean>(resolve => {
					timer = setTimeout(() => resolve(false), this.options.endTimeoutMs ?? END_TIMEOUT_MS)
				}),
			])
		} finally {
			clearTimeout(timer)
		}
	}

	public async run({ logger, onError, onClose }: RunnableArgs): Promise<Running> {
		return await new Promise<Running>(async (resolve, reject) => {
			let resolveDispatchFinished = () => {}
			const dispatchFinished = new Promise<void>(resolve => {
				resolveDispatchFinished = resolve
			})
			let resolvePending = () => {}
			let rejectPending = (e: any) => {}

			const resolvePendingRef = () => {
				resolvePending()
			}
			let pendingError: any
			const rejectPendingRef = (e: any) => {
				pendingError = e
				rejectPending(e)
			}

			let succeedTotal = 0
			let failedTotal = 0
			let aborted = false
			let endPromise: Promise<void> | undefined

			try {
				await this.db.scope(async db => {
					const listener = await new Listener<string>(db.client, NOTIFY_CHANNEL_NAME, project => {
						if (project === this.projectSlug) {
							resolvePendingRef()
						}
					})
						.run({ onError: rejectPendingRef, onClose: resolvePendingRef })

					resolve({
						end: () => {
							endPromise ??= (async () => {
								aborted = true
								resolvePendingRef()
								const finished = await this.waitForDispatchToFinish(dispatchFinished)
								if (!finished) {
									logger.warn('Worker did not finish its batch in time, events still in processing will be delivered again')
								}
								logger.info('Worker terminated', {
									succeed: succeedTotal,
									failed: failedTotal,
								})
							})()
							return endPromise
						},
					})

					try {
						while (!aborted) {
							this.metrics.heartbeat()
							const { succeeded, failedAfterAttempt, failedUnknownTarget, failedAttempts, backoffMs } = await this.dispatcher.processBatch({
								db,
								contentSchemaResolver: this.contentSchemaResolver,
								logger,
								project: { slug: this.projectSlug },
							})
							const terminalFailed = failedAfterAttempt + failedUnknownTarget
							this.metrics.succeeded(succeeded)
							this.metrics.deliveryAttemptFailed(failedAttempts)
							this.metrics.failed(terminalFailed)
							succeedTotal += succeeded
							failedTotal += terminalFailed

							// listener error occurred during batch processing, rethrow
							if (pendingError) {
								throw pendingError
							}
							if (aborted) {
								break
							}

							// queue is empty (or next retry is in the future), wait — but never longer than
							// MAX_IDLE_SLEEP_MS, so a lost notification self-heals and the heartbeat stays fresh.
							if (backoffMs !== 0) {
								const waitMs = Math.min(backoffMs ?? MAX_IDLE_SLEEP_MS, MAX_IDLE_SLEEP_MS)
								await new Promise<void>((resolve, reject) => {
									const timeoutHandle = setTimeout(resolve, waitMs)
									const cleanup = () => clearTimeout(timeoutHandle)
									resolvePending = () => {
										resolve()
										cleanup()
									}
									rejectPending = e => {
										reject(e)
										cleanup()
									}
								})
							}
						}
						onClose?.()
					} catch (e) {
						this.metrics.crashed()
						onError(e)
					} finally {
						await listener.end()
					}
				})
			} catch (e) {
				reject(e)
			} finally {
				resolveDispatchFinished()
			}
		})
	}
}
