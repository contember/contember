import prom from '@prometheus-io/client'
import { Connection, EventManager, poolStatsDescription, PoolStatus, QueryAbortedError, RequestMemoryBudgetExceededError } from '@contember/database'

const labelNames = ['contember_project' as const, 'contember_module' as const, 'contember_project_group' as const, 'database_instance']
type LabelNames = typeof labelNames[number]
type Labels = { [K in LabelNames]: string }
type DatabaseMetricsEntry = {
	connection: Connection.PoolStatusProvider & Connection.Queryable
	labels: Labels
}
type Unregistrar = () => void
type DatabaseMetricsRegistrar = (entry: DatabaseMetricsEntry) => Unregistrar

export const createDbMetricsRegistrar = (registry: prom.Registry): DatabaseMetricsRegistrar => {
	const entries = new Set<DatabaseMetricsEntry>()
	registerDbPoolMetrics(registry, entries)
	const sqlMetricsRegistrar = createSqlMetricsRegistrar(registry)
	return entry => {
		entries.add(entry)
		const sqlMetricsUnregistrar = sqlMetricsRegistrar(entry.connection, entry.labels)
		return () => {
			entries.delete(entry)
			sqlMetricsUnregistrar()
		}
	}
}

const registerDbPoolMetrics = (registry: prom.Registry, entries: Set<DatabaseMetricsEntry>) => {
	const descriptionSuffix =
		'Dimensions: contember_module (tenant or content; system is not used since it uses the same connection), contember_project_group, contember_project for contember_module=content, database_instance (single, primary, replica).'

	const poolStatuses = function*(): Generator<{ labels: Labels; status: PoolStatus }> {
		for (const entry of entries) {
			const status = entry.connection.getPoolStatus()
			if (status) {
				yield { labels: entry.labels, status }
			}
		}
	}

	// Each metric reads the pools on its own scrape and starts from a reset, so the series of an unregistered pool (e.g. an evicted project) disappear.
	// Pools with the same labels (the boot-time and the request-serving container of a project group) add up, as they do across cluster processes.
	const poolGauge = (name: string, help: string, value: (status: PoolStatus) => number) =>
		new prom.Gauge({
			registers: [registry],
			name: `contember_db_pool_${name}`,
			help: `${help} ${descriptionSuffix}`,
			labelNames,
			collect() {
				this.reset()
				for (const { labels, status } of poolStatuses()) {
					this.inc(labels, value(status))
				}
			},
		})

	poolGauge('total_count', 'The total number of clients existing within the pool:', it => it.active + it.idle + it.connecting)
	poolGauge('idle_count', 'The number of clients which are not checked out but are currently idle in the pool.', it => it.idle)
	poolGauge(
		'waiting_count',
		'The number of queued requests waiting on a client when all clients are checked out. It can be helpful to monitor this number to see if you need to adjust the size of the pool.',
		it => it.pending,
	)
	poolGauge('max_count', 'Maximum number of clients the pool should contain.', it => it.max)
	poolGauge('connecting_count', 'Current value of clients establishing connection.', it => it.connecting)
	poolGauge('active_count', 'Number of connections that are checked out.', it => it.active)

	for (const [key, description] of Object.entries(poolStatsDescription)) {
		new prom.Counter({
			registers: [registry],
			name: `contember_db_pool_${key}`,
			help: `${description} ${descriptionSuffix}`,
			labelNames,
			collect() {
				this.reset()
				for (const { labels, status } of poolStatuses()) {
					const stats: Readonly<Record<string, number>> = status.stats
					this.inc(labels, stats[key])
				}
			},
		})
	}
}
type SqlMetricsRegistrar = (
	connection: Connection.Queryable,
	labels: Labels,
) => Unregistrar
const createSqlMetricsRegistrar = (registry: prom.Registry): SqlMetricsRegistrar => {
	const sqlDuration = new prom.Histogram({
		name: 'contember_sql_duration_ms',
		help: 'Executed SQL queries by contember_module (system, tenant, content or unknown) and contember_project (or "unknown" for unknown project)',
		registers: [registry],
		labelNames,
		buckets: [1, 2, 5, 10, 25, 50, 100, 250, 500, 1000],
	})
	const sqlErrorRate = new prom.Counter({
		name: 'contember_sql_error_count',
		help: 'Failed SQL queries by contember_module (system, tenant, content or unknown) and contember_project (or "unknown" for unknown project)',
		labelNames,
		registers: [registry],
	})

	return (connection, labels) => {
		const queryEndCallback: EventManager.ListenerTypes[EventManager.Event.queryEnd] = ({ meta }, { timing }) => {
			sqlDuration.observe(
				{
					...labels,
					contember_module: meta.module || labels.contember_module,
				},
				timing ? Math.round(timing.selfDuration / 1000) : 0,
			)
		}
		const queryErrorCallback: EventManager.ListenerTypes[EventManager.Event.queryError] = ({ meta }, error) => {
			if (error instanceof RequestMemoryBudgetExceededError || error instanceof QueryAbortedError) {
				return
			}
			sqlErrorRate.inc({
				...labels,
				contember_module: meta.module || labels.contember_module,
			})
		}
		connection.eventManager.on(EventManager.Event.queryEnd, queryEndCallback)
		connection.eventManager.on(EventManager.Event.queryError, queryErrorCallback)
		return () => {
			connection.eventManager.removeListener(EventManager.Event.queryEnd, queryEndCallback)
			connection.eventManager.removeListener(EventManager.Event.queryError, queryErrorCallback)
		}
	}
}
