import { DeleteEvent, DeleteEventResolvers, UpdateEvent, UpdateEventResolvers } from '../../schema/index.js'
import { LoaderFactory, SystemResolverContext } from '../SystemResolverContext.js'
import { createOldValuesLoaderFactory } from './OldValuesHelpers.js'
import { EventsStatementTimeout } from '../../model/index.js'

export class EventOldValuesResolver implements UpdateEventResolvers<SystemResolverContext>, DeleteEventResolvers<SystemResolverContext> {
	// One factory per resolver: the request context keys its loaders by factory identity.
	private readonly oldValuesLoaderFactory: LoaderFactory<string, object>

	constructor(statementTimeout: EventsStatementTimeout) {
		this.oldValuesLoaderFactory = createOldValuesLoaderFactory(statementTimeout)
	}

	async oldValues(
		parent: UpdateEvent | DeleteEvent,
		args: unknown,
		context: SystemResolverContext,
	): Promise<object> {
		return await context.getLoader(this.oldValuesLoaderFactory)(parent.id)
	}
}
