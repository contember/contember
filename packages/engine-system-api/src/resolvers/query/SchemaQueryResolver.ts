import { GraphQLResolveInfo } from 'graphql'
import { SystemResolverContext } from '../SystemResolverContext.js'
import { QueryResolver } from '../Resolver.js'
import { AuthorizationActions, HasSchemaStateQuery, StagesQuery } from '../../model/index.js'

export class SchemaQueryResolver implements QueryResolver<'schema' | 'hasSchemaState'> {
	async schema(
		parent: any,
		args: unknown,
		context: SystemResolverContext,
		info: GraphQLResolveInfo,
	) {
		const stages = await context.db.queryHandler.fetch(new StagesQuery())
		for (const stage of stages) {
			await context.requireAccess(AuthorizationActions.PROJECT_SHOW_SCHEMA, stage.slug)
		}
		return context.getSchema()
	}

	async hasSchemaState(
		parent: any,
		args: unknown,
		context: SystemResolverContext,
		info: GraphQLResolveInfo,
	): Promise<boolean> {
		const stages = await context.db.queryHandler.fetch(new StagesQuery())
		for (const stage of stages) {
			await context.requireAccess(AuthorizationActions.PROJECT_LIST_MIGRATIONS, stage.slug)
		}
		// Not from the cached schema: that is reloaded only when its checksum or version changes.
		return await context.db.queryHandler.fetch(new HasSchemaStateQuery())
	}
}
