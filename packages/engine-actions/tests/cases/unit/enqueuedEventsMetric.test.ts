import { expect, test } from 'bun:test'
import { Client, Connection, emptyDatabaseMetadata, EventManager } from '@contember/database'
import { Authorizator, ExecutionContainerFactory, GraphQlSchemaBuilderFactory } from '@contember/engine-content-api'
import { ActionsDefinition as actions, createSchema, SchemaDefinition as def } from '@contember/schema-definition'
import { createLogger, NullLoggerHandler, withLogger } from '@contember/logger'
import { AllowAllPermissionFactory } from '@contember/schema-utils'
import { Registry } from '@prometheus-io/client'
import { graphql } from 'graphql'
import { ActionsExecutionContainerHookFactory } from '../../../src/ActionsExecutionContainerHookFactory.js'
import { ActionsMetrics } from '../../../src/ActionsMetrics.js'
import { ListenerStoreProvider } from '../../../src/ListenerStoreProvider.js'
import { testUuid } from '../../src/uuid.js'

namespace TriggerModel {
	@actions.trigger({ name: 'article_created', create: true, webhook: 'http://localhost' })
	export class Article {
		title = def.stringColumn()
	}
}

/** Every statement succeeds and returns one row, which is enough for an insert and its trigger. */
const createClient = (): Client => {
	const eventManager = new EventManager()
	const query = async () => ({ rowCount: 1, rows: [{ id: testUuid(1) }] as any[] })
	const transaction: Connection.TransactionLike = {
		eventManager,
		isClosed: false,
		query,
		scope: cb => Promise.resolve(cb(transaction)),
		transaction: cb => Promise.resolve(cb(transaction)),
		on: () => () => {},
		rollback: async () => {},
		commit: async () => {},
	}
	return new Client(transaction, 'stage_live', {})
}

test('events enqueued by projects with the same slug in different groups are counted apart', async () => {
	const registry = new Registry()
	const metrics = new ActionsMetrics(registry)
	const schema = createSchema(TriggerModel)
	const permissions = new AllowAllPermissionFactory().create(schema.model, true)
	const authorizator = new Authorizator(permissions, true, false)
	const graphQlSchema = new GraphQlSchemaBuilderFactory().create(schema.model, authorizator, authorizator).build()
	const executionContainerFactory = new ExecutionContainerFactory({ uuid: () => testUuid(1), now: () => new Date() })
	executionContainerFactory.hooks.push(new ActionsExecutionContainerHookFactory(new ListenerStoreProvider(), () => metrics).create())

	const createArticle = async (projectGroup: string | undefined) => {
		const db = createClient()
		const result = await withLogger(createLogger(new NullLoggerHandler()), () =>
			graphql({
				schema: graphQlSchema,
				source: 'mutation { createArticle(data: { title: "Hello" }) { ok errorMessage } }',
				contextValue: {
					db,
					identityVariables: {},
					timer: (_label: string, cb: () => unknown) => cb(),
					executionContainer: executionContainerFactory.create({
						db,
						permissions,
						schema,
						schemaMeta: { id: 1 },
						schemaDatabaseMetadata: emptyDatabaseMetadata,
						identityId: testUuid(2),
						identityVariables: {},
						systemSchema: 'system',
						projectGroup,
						project: { slug: 'blog' },
						stage: { id: testUuid(3), slug: 'live' },
						userInfo: { ipAddress: null, userAgent: null },
					}),
				},
			}))
		expect(result).toMatchObject({ data: { createArticle: { ok: true, errorMessage: null } } })
	}
	await createArticle('acme')
	await createArticle('acme')
	await createArticle('globex')
	await createArticle(undefined)

	const name = 'contember_actions_events_enqueued_total'
	const series = (await registry.getSingleMetricAsString(name)).split('\n').filter(it => it.startsWith(`${name}{`))
	expect(series).toEqual([
		`${name}{contember_project_group="acme",contember_project="blog"} 2`,
		`${name}{contember_project_group="globex",contember_project="blog"} 1`,
		`${name}{contember_project_group="unknown",contember_project="blog"} 1`,
	])
})
