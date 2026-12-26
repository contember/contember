import { beforeEach, describe, expect, test } from 'bun:test'
import { ClusterRegistry, Registry } from '@prometheus-io/client'
import { ActionsMetrics } from '../../../src/ActionsMetrics.js'

// Parse the Prometheus text exposition (the actual /metrics output) rather than getMetricsAsJSON,
// whose return type doesn't expose sample values.
const valueFor = async (registry: Registry, name: string, project: string): Promise<number | undefined> => {
	const text = await registry.metrics()
	const line = text
		.split('\n')
		.find(it => it.startsWith(`${name}{`) && it.includes(`contember_project="${project}"`))
	if (!line) {
		return undefined
	}
	return Number(line.slice(line.lastIndexOf(' ') + 1))
}

describe('ActionsMetrics', () => {
	let registry: Registry
	let metrics: ActionsMetrics

	beforeEach(() => {
		registry = new Registry()
		metrics = new ActionsMetrics(registry)
	})

	test('counts are labelled by project via forProject', async () => {
		metrics.forProject('acme', 'blog').enqueued(3)
		metrics.forProject('acme', 'shop').enqueued(5)

		expect(await valueFor(registry, 'contember_actions_events_enqueued_total', 'blog')).toBe(3)
		expect(await valueFor(registry, 'contember_actions_events_enqueued_total', 'shop')).toBe(5)
	})

	test('accumulates across calls', async () => {
		const project = metrics.forProject('acme', 'blog')
		project.succeeded(2)
		project.succeeded(4)
		project.deliveryAttemptFailed(1)
		project.failed(1)

		expect(await valueFor(registry, 'contember_actions_events_succeeded_total', 'blog')).toBe(6)
		expect(await valueFor(registry, 'contember_actions_delivery_attempts_failed_total', 'blog')).toBe(1)
		expect(await valueFor(registry, 'contember_actions_events_failed_total', 'blog')).toBe(1)
	})

	test('zero counts are a no-op (no series created)', async () => {
		metrics.forProject('acme', 'blog').enqueued(0)

		expect(await valueFor(registry, 'contember_actions_events_enqueued_total', 'blog')).toBeUndefined()
	})

	test('heartbeat sets a recent timestamp, dispose removes only the heartbeat series', async () => {
		const project = metrics.forProject('acme', 'blog')
		project.succeeded(1)
		project.heartbeat()

		const beat = await valueFor(registry, 'contember_actions_worker_heartbeat_timestamp_seconds', 'blog')
		expect(beat).toBeGreaterThan(1_700_000_000)

		project.dispose()

		// heartbeat series gone (a removed project must not look perpetually stuck)...
		expect(await valueFor(registry, 'contember_actions_worker_heartbeat_timestamp_seconds', 'blog')).toBeUndefined()
		// ...but the counter is untouched
		expect(await valueFor(registry, 'contember_actions_events_succeeded_total', 'blog')).toBe(1)
	})

	test('cluster aggregation reports the newest heartbeat, not the sum', async () => {
		const otherRegistry = new Registry()
		const otherMetrics = new ActionsMetrics(otherRegistry)
		const labels = { contember_project_group: 'acme', contember_project: 'blog' }
		metrics.workerHeartbeat.set(labels, 1_700_000_000)
		otherMetrics.workerHeartbeat.set(labels, 1_700_000_030)

		const aggregated = ClusterRegistry.aggregate([await registry.getMetricsAsJSON(), await otherRegistry.getMetricsAsJSON()])

		expect(await valueFor(aggregated, 'contember_actions_worker_heartbeat_timestamp_seconds', 'blog')).toBe(1_700_000_030)
	})

	test('crash counter increments per crash', async () => {
		const project = metrics.forProject('acme', 'blog')
		project.crashed()
		project.crashed()

		expect(await valueFor(registry, 'contember_actions_worker_crashed_total', 'blog')).toBe(2)
	})

	test('a worker that ends after its replacement started keeps the replacement heartbeat', async () => {
		const oldWorker = metrics.forProject('acme', 'blog')
		const newWorker = metrics.forProject('acme', 'blog')
		oldWorker.heartbeat()
		newWorker.heartbeat()

		oldWorker.dispose()
		expect(await valueFor(registry, 'contember_actions_worker_heartbeat_timestamp_seconds', 'blog')).toBeGreaterThan(1_700_000_000)

		newWorker.dispose()
		expect(await valueFor(registry, 'contember_actions_worker_heartbeat_timestamp_seconds', 'blog')).toBeUndefined()
	})

	test('an engine without project groups reports the group as unknown', async () => {
		metrics.forProject(undefined, 'blog').enqueued(1)

		expect(await registry.metrics()).toContain('contember_actions_events_enqueued_total{contember_project_group="unknown",contember_project="blog"} 1')
	})

	test('removeProject drops every series of the project and keeps other projects', async () => {
		const names = [
			'contember_actions_events_enqueued_total',
			'contember_actions_events_succeeded_total',
			'contember_actions_delivery_attempts_failed_total',
			'contember_actions_events_failed_total',
			'contember_actions_worker_crashed_total',
			'contember_actions_worker_heartbeat_timestamp_seconds',
		]
		for (const slug of ['blog', 'shop']) {
			const project = metrics.forProject('acme', slug)
			project.enqueued(1)
			project.succeeded(1)
			project.deliveryAttemptFailed(1)
			project.failed(1)
			project.crashed()
			project.heartbeat()
		}

		metrics.removeProject('acme', 'blog')

		for (const name of names) {
			expect(await valueFor(registry, name, 'blog')).toBeUndefined()
			expect(await valueFor(registry, name, 'shop')).toBeGreaterThan(0)
		}
	})

	test('projects with the same slug in two groups have separate series, and removing one keeps the other', async () => {
		const record = (projectGroup: string) => {
			const project = metrics.forProject(projectGroup, 'blog')
			project.enqueued(1)
			project.succeeded(1)
			project.deliveryAttemptFailed(1)
			project.failed(1)
			project.crashed()
			project.heartbeat()
			return project
		}
		const groupsByMetric = async () => {
			const groups: Record<string, string[]> = {}
			for (const [, name, group] of (await registry.metrics()).matchAll(/^(\w+)\{contember_project_group="(\w+)",contember_project="blog"\}/gm)) {
				;(groups[name] ??= []).push(group)
			}
			return groups
		}
		const everyMetric = (groups: string[]) => ({
			contember_actions_events_enqueued_total: groups,
			contember_actions_events_succeeded_total: groups,
			contember_actions_delivery_attempts_failed_total: groups,
			contember_actions_events_failed_total: groups,
			contember_actions_worker_heartbeat_timestamp_seconds: groups,
			contember_actions_worker_crashed_total: groups,
		})
		record('acme')
		const globex = record('globex')
		expect(await groupsByMetric()).toEqual(everyMetric(['acme', 'globex']))

		metrics.removeProject('acme', 'blog')
		expect(await groupsByMetric()).toEqual(everyMetric(['globex']))

		// the kept project still owns its heartbeat
		globex.dispose()
		expect((await groupsByMetric()).contember_actions_worker_heartbeat_timestamp_seconds).toBeUndefined()
	})
})
