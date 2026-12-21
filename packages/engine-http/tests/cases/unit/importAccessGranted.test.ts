import { expect, test } from 'bun:test'
import { DatabaseMetadataResolver } from '@contember/database'
import { VerifyResult } from '@contember/engine-tenant-api'
import { createLogger, TestLoggerHandler } from '@contember/logger'
import { Schema } from '@contember/schema'
import { emptySchema } from '@contember/schema-utils'
import { ProjectMembershipResolver } from '../../../src/content/ProjectMembershipResolver.js'
import { ProjectContainer } from '../../../src/project/ProjectContainer.js'
import { ProjectContainerResolver } from '../../../src/project/ProjectContainerResolver.js'
import { ProjectGroupContainer } from '../../../src/projectGroup/ProjectGroupContainer.js'
import { Command } from '../../../src/transfer/Command.js'
import { ContentSchemaTransferMappingFactory } from '../../../src/transfer/ContentSchemaTransferMappingFactory.js'
import { ImportExecutor } from '../../../src/transfer/ImportExecutor.js'
import { SystemSchemaTransferMappingFactory } from '../../../src/transfer/SystemSchemaTransferMappingFactory.js'
import { createMock } from '../../utils.js'

// The import lifts the request timeout through `onAccessGranted`, so it must not run before the access check passes.

const unavailable = (): never => {
	throw new Error('not available after the access check in this test')
}

const schema: Schema = {
	...emptySchema,
	acl: {
		...emptySchema.acl,
		roles: {
			importer: { variables: {}, entities: {}, system: { import: true } },
			reader: { variables: {}, entities: {} },
		},
	},
}

const projectContainer: ProjectContainer = {
	get systemDatabaseContextFactory() {
		return unavailable()
	},
	get systemDatabaseContext() {
		return unavailable()
	},
	get systemReadDatabaseContext() {
		return unavailable()
	},
	get project() {
		return unavailable()
	},
	get logger() {
		return unavailable()
	},
	get connection() {
		return unavailable()
	},
	get readConnection() {
		return unavailable()
	},
	get contentSchemaResolver() {
		return unavailable()
	},
	get projectInitializer() {
		return unavailable()
	},
	get projectDatabaseMetadataResolver() {
		return unavailable()
	},
}

const createProjectGroup = (role: string): ProjectGroupContainer => ({
	slug: undefined,
	logger: createLogger(new TestLoggerHandler()),
	get authenticator() {
		return unavailable()
	},
	projectMembershipResolver: createMock<ProjectMembershipResolver>({
		resolveMemberships: async () => ({ effective: [{ role, variables: [] }], fetched: [] }),
	}),
	projectContainerResolver: createMock<ProjectContainerResolver>({
		on: unavailable,
		getProjectContainer: async () => projectContainer,
		createProjectContainer: unavailable,
		retain: unavailable,
		evictIdle: unavailable,
		dispose: unavailable,
		destroyContainer: unavailable,
	}),
	projectSchemaResolver: { getSchema: async () => schema },
	get projectInitializer() {
		return unavailable()
	},
	get tenantContainer() {
		return unavailable()
	},
	get tenantGraphQLHandler() {
		return unavailable()
	},
	get systemContainer() {
		return unavailable()
	},
	get systemGraphQLHandler() {
		return unavailable()
	},
})

const importSystemSchema = async function*(): AsyncIterable<Command> {
	yield ['importSystemSchemaBegin', { project: 'blog', tables: [] }]
}

const runImport = async (role: string) => {
	const executor = new ImportExecutor(
		createMock<ContentSchemaTransferMappingFactory>({ createContentSchemaMapping: unavailable }),
		createMock<SystemSchemaTransferMappingFactory>({ build: unavailable }),
		createMock<DatabaseMetadataResolver>({ resolveMetadata: unavailable }),
	)
	let granted = 0
	const result = executor.import(
		createProjectGroup(role),
		new VerifyResult('identity', { type: 'api_key', id: 'api-key' }, [], null),
		importSystemSchema(),
		() => {
			granted++
		},
	)
	return { result, granted: () => granted }
}

test('does not report access to an identity without import permission', async () => {
	const { result, granted } = await runImport('reader')
	await expect(result).rejects.toThrow('You are not allowed to import system in blog')
	expect(granted()).toBe(0)
})

test('reports access once the identity passed the import access check, before the import touches the database', async () => {
	const { result, granted } = await runImport('importer')
	await expect(result).rejects.toThrow('not available after the access check')
	expect(granted()).toBe(1)
})
