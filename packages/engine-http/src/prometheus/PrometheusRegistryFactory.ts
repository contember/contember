import prom, { Registry } from '@prometheus-io/client'
import { createContemberEngineInfoMetric } from './contemberEngineInfoMetric.js'
import { ProcessType } from '../MasterContainer.js'

export class PrometheusRegistryFactory {
	constructor(
		private processType: ProcessType,
		private readonly contemberEngineInfo: { version?: string },
	) {
	}

	public create(): Registry {
		if (this.processType === 'clusterMaster') {
			const register = new prom.ClusterRegistry()
			prom.collectDefaultMetrics({ register })
			return register
		}
		if (this.processType === 'clusterWorker') {
			// Constructing it subscribes this worker to the master's metric requests; the worker's metrics stay in the global registry.
			new prom.ClusterRegistry()
		}
		const register = prom.register
		register.registerMetric(createContemberEngineInfoMetric(this.contemberEngineInfo))
		if (!('Bun' in global)) {
			prom.collectDefaultMetrics({ register })
		}

		return register
	}
}
