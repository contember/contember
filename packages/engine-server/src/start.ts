#!/usr/bin/env node

import {
	createContainer,
	createDefaultLogger,
	createSentryLoggerHandler,
	createTelemetry,
	getServerVersion,
	isDebugMode,
	listenOnProcessTermination,
	printStartInfo,
	resolveServerConfig,
	serverConfigSchema,
	TerminationJob,
} from '@contember/engine-http'
import loadPlugins from './loadPlugins.js'
import cluster from 'node:cluster'
import * as os from 'node:os'
import { timeout } from './utils.js'
import { getClusterProcessType, notifyWorkerStarted, WorkerManager } from './cluster.js'

const logger = createDefaultLogger()
process.on('warning', message => {
	logger.warn(message)
})
;(async () => {
	const isDebug = isDebugMode()

	const version = await getServerVersion()
	printStartInfo({ version, isDebug }, logger)
	const plugins = await loadPlugins()
	const { serverConfig, projectConfigResolver, tenantConfigResolver, env } = await resolveServerConfig({ plugins, serverConfigSchema })

	if (process.argv[2] === 'validate') {
		process.exit(0)
	}

	const sentryhandler = createSentryLoggerHandler(serverConfig.logging?.sentry?.dsn, { version })
	if (sentryhandler !== null) {
		logger.addHandler(sentryhandler)
	}

	const telemetry = createTelemetry({ config: serverConfig.telemetry, logger, env })

	const insecureIssuers = serverConfig.workloadIdentity?.insecureIssuers ?? []
	if (insecureIssuers.length > 0) {
		logger.warn(`Workload identity issuers on ${insecureIssuers.join(', ')} are allowed over plain http — NEVER USE this in production`)
	}

	const workerConfig = serverConfig.workerCount || 1

	const workerCount = workerConfig === 'auto' ? os.cpus().length : Number(workerConfig)
	const isClusterMode = serverConfig.workerCount !== undefined

	const processType = getClusterProcessType(isClusterMode)

	const container = createContainer({
		debugMode: isDebug,
		serverConfig,
		projectConfigResolver,
		tenantConfigResolver,
		env,
		plugins,
		processType,
		version,
		logger,
		tracer: telemetry.tracer,
	})

	let initializedProjects: string[] = []
	const terminationJobs: TerminationJob[] = []
	const finalTerminationJobs: TerminationJob[] = []
	// A cluster worker is signalled by the master, which has already served the delay.
	listenOnProcessTermination(terminationJobs, logger, {
		sigtermDelayMs: processType === 'clusterWorker' ? 0 : serverConfig.shutdownDelayMs,
		finalJobs: finalTerminationJobs,
	})

	finalTerminationJobs.push(async () => {
		container.workloadJwksRegistry.dispose()
	})

	const spanProcessor = telemetry.processor
	if (spanProcessor !== undefined) {
		terminationJobs.push(async () => {
			let timer: ReturnType<typeof setTimeout> | undefined
			let flushed = false
			try {
				await Promise.race([
					spanProcessor.forceFlush().then(() => {
						flushed = true
					}),
					new Promise<void>(resolve => {
						timer = setTimeout(resolve, 5000)
					}),
				])
			} finally {
				if (timer !== undefined) {
					clearTimeout(timer)
				}
			}
			if (!flushed) {
				logger.warn('Telemetry pre-shutdown flush timed out')
			}
		})
		finalTerminationJobs.push(async () => {
			await spanProcessor.shutdown()
			logger.info('Telemetry shut down')
		})
	}

	if (cluster.isMaster) {
		const monitoringPort = serverConfig.monitoringPort
		const monitoringServer = container.monitoringKoa.listen(monitoringPort, () => {
			logger.info(`Monitoring running on http://localhost:${monitoringPort}`)
		})
		terminationJobs.push(async () => {
			await new Promise<any>(resolve => monitoringServer.close(resolve))
			logger.info('Monitoring server terminated')
		})
		if (!serverConfig.projectGroup) {
			initializedProjects = await container.initializer.initialize()
		}
	}

	const port = serverConfig.port
	const printStarted = () => {
		if (serverConfig.projectGroup) {
			logger.info('Contember Cloud running')
		} else {
			logger.info(`Contember API running on http://localhost:${port}`)
		}
		if (initializedProjects.length) {
			logger.info(`Initialized projects: ${initializedProjects.join(', ')}`)
		}
	}

	const startApplication = async () => {
		const httpServerPromise = container.application.listen()
		terminationJobs.push(async () => {
			await (await httpServerPromise).close()
			logger.info('API server terminated')
			// after the server, so the requests it finished are written
			await container.contentRequestLog?.close()
		})
		await httpServerPromise
	}

	const startWorker = async (workerName: string) => {
		const worker = container.applicationWorkers.getWorker(workerName)
		const runningWorker = worker.run({
			logger,
			onError: e => {
				logger.crit(e)
				process.exit(1)
			},
		})
		terminationJobs.push(async () => {
			await (await runningWorker).end()
		})
		await runningWorker
		logger.info(`Contember Worker ${workerName} started.`)
	}

	const applicationWorker = serverConfig.applicationWorker
	if (applicationWorker && applicationWorker !== 'all') {
		await startWorker(applicationWorker)
		if (isClusterMode) {
			notifyWorkerStarted()
		}
	} else if (isClusterMode) {
		if (cluster.isMaster) {
			logger.info(`Master ${process.pid} is running`)
			const workerManager = new WorkerManager()
			terminationJobs.push(async ({ signal }) => {
				await workerManager.terminate(signal)
				logger.info('Workers terminated')
			})

			await workerManager.start({ workerCount })

			if (applicationWorker === 'all') {
				for (const workerName of container.applicationWorkers.getWorkerNames()) {
					await workerManager.start({
						workerCount,
						env: {
							CONTEMBER_APPLICATION_WORKER: workerName,
						},
					})
				}
			}
			printStarted()
		} else {
			logger.info(`Starting worker ${process.pid}`)

			// this line somehow ensures, that worker waits for termination of all jobs
			process.on('disconnect', () => timeout(0))

			await startApplication()
			notifyWorkerStarted()
		}
	} else {
		await startApplication()
		if (applicationWorker === 'all') {
			for (const workerName of container.applicationWorkers.getWorkerNames()) {
				await startWorker(workerName)
			}
		}
		printStarted()
	}
})().catch(e => {
	logger.crit(e)
	process.exit(1)
})
