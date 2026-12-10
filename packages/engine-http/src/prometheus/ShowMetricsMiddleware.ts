import prom from '@prometheus-io/client'
import { KoaMiddleware } from '../application/index.js'

export const createShowMetricsMiddleware = (registry: prom.Registry): KoaMiddleware<any> => {
	return async (ctx, next) => {
		if (ctx.path !== '/metrics') {
			return next()
		}
		ctx.body = registry instanceof prom.ClusterRegistry ? await registry.clusterMetrics() : await registry.metrics()
	}
}
