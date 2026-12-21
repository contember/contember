import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { Connection } from '@contember/database'
import { OperationTypeNode } from 'graphql'
import { DatabaseContext as SystemDatabaseContext, DatabaseContextFactory, ProjectInitializer } from '@contember/engine-system-api'
import {
	DatabaseContext,
	ProjectWithSecrets,
	TenantContainerFactory,
	VerifyErrorCode,
	VerifyResponse,
	VerifyResult,
} from '@contember/engine-tenant-api'
import { createLogger, TestLoggerHandler } from '@contember/logger'
import { emptySchema } from '@contember/schema-utils'
import { Application, RunningApplication } from '../../../src/application/application.js'
import { Authenticator } from '../../../src/common/Authorizator.js'
import { Command } from '../../../src/transfer/Command.js'
import { serverConfigSchema, tenantConfigSchema } from '../../../src/config/configSchema.js'
import { ContentSchemaResolver } from '../../../src/content/ContentSchemaResolver.js'
import { ProjectContextResolver } from '../../../src/project-common/index.js'
import { ProjectContainer, ProjectContainerFactory } from '../../../src/project/ProjectContainer.js'
import { ProjectContainerResolver } from '../../../src/project/ProjectContainerResolver.js'
import { ProjectDatabaseMetadataResolver } from '../../../src/project/ProjectDatabaseMetadataResolver.js'
import { ProjectInitializerProxy, ProjectSchemaResolver, ProjectSchemaResolverProxy } from '../../../src/project/index.js'
import { ProjectConfig } from '../../../src/project/config.js'
import { ProjectGroupContainer } from '../../../src/projectGroup/ProjectGroupContainer.js'
import { ProjectGroupResolver } from '../../../src/projectGroup/ProjectGroupResolver.js'
import { createProviders } from '../../../src/providers.js'
import { TenantApiMiddlewareFactory } from '../../../src/tenant/TenantApiMiddlewareFactory.js'
import { ContentSchemaTransferMappingFactory } from '../../../src/transfer/ContentSchemaTransferMappingFactory.js'
import { ExportApiControllerFactory } from '../../../src/transfer/ExportApiControllerFactory.js'
import { ExportExecutor } from '../../../src/transfer/ExportExecutor.js'
import { ImportExecutor } from '../../../src/transfer/ImportExecutor.js'
import { SystemSchemaTransferMappingFactory } from '../../../src/transfer/SystemSchemaTransferMappingFactory.js'
import { ProjectMembershipResolver } from '../../../src/content/ProjectMembershipResolver.js'
import { DatabaseMetadataResolver } from '@contember/database'
import { createMock } from '../../utils.js'

const unavailable = (): never => {
	throw new Error('Unused test dependency')
}

const unsupported = (): never => {
	throw new Error('not supported')
}

const db = { host: 'localhost', port: 5432, user: 'test', password: 'test', database: 'test' }

/**
 * A server whose tenant database has a read replica that has not received the latest writes yet: a project created
 * and, with `keyRevoked`, the API key revoked on the primary. No query reaches a database; the lookups only compare
 * which context they got.
 */
const createLaggingReplicaServer = ({ withReplica = true, forcePrimaryHeader = true, keyRevoked = false } = {}) => {
	const logger = createLogger(new TestLoggerHandler())
	const providers = createProviders()
	const connection = Connection.create(db, () => {})
	const readConnection = withReplica ? Connection.create({ ...db, host: 'replica' }, () => {}) : connection
	const tenantContainer = new TenantContainerFactory(providers, null).create({
		connection,
		readConnection,
		dbCredentials: db,
		mailOptions: {},
		tenantCredentials: {},
		projectInitializer: new ProjectInitializerProxy(),
		projectSchemaResolver: new ProjectSchemaResolverProxy(),
		cryptoProviders: { encrypt: unsupported, decrypt: unsupported, encryptionEnabled: false },
		dataSigner: null,
		logger,
	})
	const primary = tenantContainer.databaseContext
	const replica = tenantContainer.readDatabaseContext

	const keyLookups: DatabaseContext[] = []
	const active: VerifyResponse = { ok: true, result: new VerifyResult('identity', { type: 'api_key', id: 'api-key' }, ['super_admin'], null) }
	const revoked: VerifyResponse = { ok: false, error: VerifyErrorCode.DISABLED, errorMessage: 'API key was disabled' }
	spyOn(tenantContainer.apiKeyManager, 'verifyAndProlong').mockImplementation(async (_dbContext, readDbContext) => {
		keyLookups.push(readDbContext)
		return keyRevoked && readDbContext !== replica ? revoked : active
	})

	const project: ProjectWithSecrets = {
		id: 'b1f4c3e2-7d6a-4b5c-9e8f-0a1b2c3d4e5f',
		slug: 'blog',
		name: 'Blog',
		config: {},
		secrets: {},
		updatedAt: new Date(),
	}
	const projectLookups: DatabaseContext[] = []
	const systemDatabaseContextFactory = new DatabaseContextFactory('system', providers)
	const projectPrimary = systemDatabaseContextFactory.create(connection)
	const projectReplica = systemDatabaseContextFactory.create(connection)
	const schemaReads: SystemDatabaseContext[] = []
	let removed = false
	const projectConfig: ProjectConfig = { slug: project.slug, name: project.name, stages: [], db }
	const projectContainerResolver = new ProjectContainerResolver(
		createMock<ProjectContainerFactory>({
			createContainer: (): ProjectContainer => ({
				project: projectConfig,
				logger,
				connection,
				readConnection: connection,
				systemDatabaseContextFactory,
				systemDatabaseContext: projectPrimary,
				systemReadDatabaseContext: projectReplica,
				contentSchemaResolver: createMock<ContentSchemaResolver>({
					clearCache: unavailable,
					getSchema: async ({ db }) => {
						schemaReads.push(db)
						return { schema: emptySchema, meta: {} }
					},
				}),
				projectDatabaseMetadataResolver: createMock<ProjectDatabaseMetadataResolver>({ resolveDatabaseMetadata: unavailable }),
				projectInitializer: createMock<ProjectInitializer>({ initialize: async () => {} }),
			}),
		}),
		() => projectConfig,
		{
			getProjectState: async dbContext => removed || dbContext === replica ? 'not_found' : 'valid',
			getProjectWithSecretsBySlug: async dbContext => {
				projectLookups.push(dbContext)
				return removed || dbContext === replica ? null : project
			},
		},
		{ primary, read: replica },
		tenantConfigSchema({ db, mailer: {}, credentials: {}, secrets: {} }),
		{ succeeded: () => {}, failed: () => {} },
	)

	const projectSchemaResolver = new ProjectSchemaResolver(projectContainerResolver)
	const membershipLookups: { forcePrimary: boolean }[] = []
	const projectGroup: ProjectGroupContainer = {
		slug: undefined,
		logger,
		authenticator: new Authenticator(primary, replica, tenantContainer.apiKeyManager, {
			authenticate: () => Promise.reject(new Error('An opaque token never reaches the workload verifier')),
		}, []),
		projectContainerResolver,
		tenantContainer,
		// a stand-in for the tenant schema: only the operation type matters for the response marker
		tenantGraphQLHandler: async ({ request, response, createContext }) => {
			const isMutation = typeof request.body === 'object' && request.body !== null && 'mutation' in request.body
			const operation = isMutation ? OperationTypeNode.MUTATION : OperationTypeNode.QUERY
			createContext({ operation, queryHash: '' })
			response.status = 200
			response.body = { data: {} }
		},
		// no memberships: a request that finds the project is refused with 403
		projectMembershipResolver: createMock<ProjectMembershipResolver>({
			resolveMemberships: async ({ forcePrimary = false }) => {
				membershipLookups.push({ forcePrimary })
				return { effective: [], fetched: [] }
			},
		}),
		projectSchemaResolver,
		get projectInitializer() {
			return unavailable()
		},
		get systemContainer() {
			return unavailable()
		},
		get systemGraphQLHandler() {
			return unavailable()
		},
	}

	const application = new Application(
		createMock<ProjectGroupResolver>({ resolveContainer: async () => projectGroup }),
		serverConfigSchema({ port: 0, contentApi: { forcePrimaryHeader } }),
		false,
		undefined,
		logger,
	)
	const projectContextResolver = new ProjectContextResolver()
	application.addRoute('content', '/content/:projectSlug/:stageSlug', async context => {
		const { project } = await projectContextResolver.resolve(context)
		context.koa.status = 200
		context.koa.body = { project: project.slug }
	})
	application.addRoute('tenant', '/tenant', new TenantApiMiddlewareFactory(forcePrimaryHeader).create())
	const transferMapping = {
		content: createMock<ContentSchemaTransferMappingFactory>({ createContentSchemaMapping: unavailable }),
		system: createMock<SystemSchemaTransferMappingFactory>({ build: unavailable }),
	}
	application.addRoute(
		'export',
		'/export',
		new ExportApiControllerFactory(
			createMock<ProjectGroupResolver>({ resolveContainer: async () => projectGroup }),
			new ExportExecutor(transferMapping.content, transferMapping.system),
		).create(),
	)
	const importExecutor = new ImportExecutor(
		transferMapping.content,
		transferMapping.system,
		createMock<DatabaseMetadataResolver>({ resolveMetadata: unavailable }),
	)

	return {
		application,
		primary,
		replica,
		keyLookups,
		projectLookups,
		projectSchemaResolver,
		membershipLookups,
		importSystemSchema: () =>
			importExecutor.import(
				projectGroup,
				new VerifyResult('identity', { type: 'api_key', id: 'api-key' }, [], null),
				(async function*(): AsyncIterable<Command> {
					yield ['importSystemSchemaBegin', { project: 'blog', tables: [] }]
				})(),
				() => {},
			),
		projectPrimary,
		schemaReads,
		removeProject: () => {
			removed = true
		},
	}
}

let running: RunningApplication | undefined
afterEach(async () => {
	await running?.close()
	running = undefined
})

const listen = async (application: Application) => {
	running = await application.listen()
	const address = running.server.address()
	if (address === null || typeof address === 'string') {
		throw new Error('The test server did not bind to a TCP port')
	}
	const port = address.port
	return (path: string, { forcePrimary = false, body = {} }: { forcePrimary?: boolean; body?: object } = {}) =>
		fetch(`http://127.0.0.1:${port}${path}`, {
			method: 'POST',
			headers: {
				'Authorization': 'Bearer 0000000000000000000000000000000000000000',
				'Content-Type': 'application/json',
				...(forcePrimary ? { 'X-Contember-Force-Primary': '1' } : {}),
			},
			body: JSON.stringify(body),
		})
}

describe('force-primary request on a tenant database with a lagging replica', () => {
	test('resolves a project the replica has not received yet', async () => {
		const { application, primary, replica, projectLookups } = createLaggingReplicaServer()
		const request = await listen(application)

		const lagging = await request('/content/blog/live')
		expect(lagging.status).toBe(404)

		const forced = await request('/content/blog/live', { forcePrimary: true })
		expect(forced.status).toBe(200)
		expect(await forced.json()).toEqual({ project: 'blog' })
		expect(projectLookups).toEqual([replica, primary])
	})

	test('a project built from the primary is not dropped by a request that reads the replica', async () => {
		const { application, primary, projectLookups } = createLaggingReplicaServer()
		const request = await listen(application)

		expect((await request('/content/blog/live', { forcePrimary: true })).status).toBe(200)
		expect((await request('/content/blog/live')).status).toBe(200)
		expect(projectLookups).toEqual([primary])
	})

	test('a cached project the primary no longer has answers 404', async () => {
		const { application, primary, projectLookups, removeProject } = createLaggingReplicaServer()
		const request = await listen(application)

		expect((await request('/content/blog/live', { forcePrimary: true })).status).toBe(200)
		removeProject()
		expect((await request('/content/blog/live')).status).toBe(404)
		expect((await request('/content/blog/live', { forcePrimary: true })).status).toBe(404)
		expect(projectLookups).toEqual([primary, primary])
	})

	test('exports a project the replica has not received yet', async () => {
		const { application, projectPrimary, schemaReads, membershipLookups } = createLaggingReplicaServer()
		const request = await listen(application)
		const body = { projects: [{ slug: 'blog', system: false }] }

		expect((await request('/export', { body })).status).toBe(400)
		// found: refused only for the missing export permission
		expect((await request('/export', { body, forcePrimary: true })).status).toBe(403)
		expect(schemaReads).toEqual([projectPrimary])
		expect(membershipLookups).toEqual([{ forcePrimary: true }])
	})

	test('rejects an API key revoked on the primary', async () => {
		const { application, primary, replica, keyLookups } = createLaggingReplicaServer({ keyRevoked: true })
		const request = await listen(application)

		expect((await request('/content/blog/live', { forcePrimary: true })).status).toBe(401)
		expect((await request('/content/blog/live')).status).toBe(404)
		expect(keyLookups).toEqual([primary, replica])
	})

	test('ignores the header without the config opt-in', async () => {
		const { application, replica, keyLookups, projectLookups } = createLaggingReplicaServer({ forcePrimaryHeader: false, keyRevoked: true })
		const request = await listen(application)

		expect((await request('/content/blog/live', { forcePrimary: true })).status).toBe(404)
		expect(keyLookups).toEqual([replica])
		expect(projectLookups).toEqual([replica])
	})
})

describe('tenant API mutation marker', () => {
	test('marks a mutation, not a query, so clients open a primary read window', async () => {
		const { application } = createLaggingReplicaServer()
		const request = await listen(application)

		const mutation = await request('/tenant', { body: { mutation: true } })
		expect(mutation.status).toBe(200)
		expect(mutation.headers.get('X-Contember-Mutation')).toBe('1')

		const query = await request('/tenant')
		expect(query.status).toBe(200)
		expect(query.headers.get('X-Contember-Mutation')).toBeNull()
	})

	test('does not mark a mutation without a tenant read replica or without the config opt-in', async () => {
		for (const options of [{ withReplica: false }, { forcePrimaryHeader: false }]) {
			const { application } = createLaggingReplicaServer(options)
			const request = await listen(application)
			const mutation = await request('/tenant', { body: { mutation: true } })
			expect(mutation.status).toBe(200)
			expect(mutation.headers.get('X-Contember-Mutation')).toBeNull()
			await running?.close()
			running = undefined
		}
	})
})

describe('tenant API project schema', () => {
	test('resolves a project the tenant replica has not received yet, with its schema from the primary', async () => {
		const { projectSchemaResolver, primary, replica, projectLookups, projectPrimary, schemaReads } = createLaggingReplicaServer()

		expect(await projectSchemaResolver.getSchema('blog')).toBe(emptySchema)
		expect(projectLookups).toEqual([replica, primary])
		expect(schemaReads).toEqual([projectPrimary])
	})
})

describe('import', () => {
	test('resolves a project the replica has not received yet', async () => {
		const { importSystemSchema } = createLaggingReplicaServer()
		await expect(importSystemSchema()).rejects.toThrow('You are not allowed to import system in blog')
	})
})
