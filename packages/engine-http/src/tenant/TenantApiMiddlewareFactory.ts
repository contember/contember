import { HttpController } from '../application/index.js'
import { HttpErrorResponse } from '../common/index.js'
import { GraphQLKoaState } from '../graphql/index.js'

export class TenantApiMiddlewareFactory {
	constructor(private readonly forcePrimaryHeaderEnabled: boolean) {
	}

	create(): HttpController {
		return async ctx => {
			const { timer, projectGroup, authResult, logger, koa, clientIp } = ctx
			if (!authResult) {
				return new HttpErrorResponse(401, 'Authentication required')
			}
			const tenantContainer = projectGroup.tenantContainer
			// A tenant write (a project, membership or API key) reaches the read replica later; without one, forced reads change nothing.
			const markMutations = this.forcePrimaryHeaderEnabled
				&& tenantContainer.readDatabaseContext.client.connection !== tenantContainer.databaseContext.client.connection
			await logger.scope(async logger => {
				logger.debug('Tenant query processing started')
				// built before the handler so any custom-role lookup happens here, not inside
				// a resolver transaction where it would need a second pooled connection
				const context = await tenantContainer.resolverContextFactory.create(
					authResult,
					{
						ip: clientIp,
						userAgent: authResult.clientUserAgent,
						forwarderIp: authResult.forwarderIp,
						forwarderUserAgent: authResult.forwarderUserAgent,
						geoCountry: authResult.geoCountry,
					},
					tenantContainer.databaseContext,
					logger,
				)
				await timer('GraphQL', () =>
					projectGroup.tenantGraphQLHandler({
						request: koa.request,
						response: koa.response,
						createContext: ({ operation }) => {
							if (operation === 'mutation' && markMutations) {
								koa.response.set('X-Contember-Mutation', '1')
							}
							;(koa.state as GraphQLKoaState).graphql = {
								operationName: operation,
							}

							return {
								...context,
								identityId: authResult.identityId,
							}
						},
					}))
				logger.debug('Tenant query finished')
			})
		}
	}
}
