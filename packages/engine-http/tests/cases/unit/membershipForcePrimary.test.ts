import { describe, expect, test } from 'bun:test'
import { Client as PgClient } from 'pg'
import { Connection, EventManager, Pool } from '@contember/database'
import { DatabaseContext, ProjectMemberManager } from '@contember/engine-tenant-api'
import { Acl } from '@contember/schema'
import { HttpErrorResponse } from '../../../src/common/HttpResponse.js'
import { ContentGraphQLEngine } from '../../../src/content/ContentGraphQLEngine.js'
import { ProjectMembershipFetcher } from '../../../src/content/ProjectMembershipFetcher.js'
import { ProjectMembershipResolver } from '../../../src/content/ProjectMembershipResolver.js'
import { createProviders } from '../../../src/providers.js'
import { createContentControllerHarness } from '../../contentControllerHarness.js'

const unsupported = (): never => {
	throw new Error('not supported')
}

// No query runs: the member manager below only compares which context it got.
const tenantContext = () =>
	new DatabaseContext(
		new Connection(new Pool(() => new PgClient(), { maxConnections: 1, logError: () => {} }), new EventManager(null)).createClient('tenant', {
			module: 'tenant',
		}),
		{ ...createProviders(), encrypt: unsupported, decrypt: unsupported, encryptionEnabled: false },
	)

/** A membership granted on the tenant primary that the read replica has not received yet. */
const createLaggingReplicaResolver = () => {
	const primary = tenantContext()
	const replica = tenantContext()
	const contexts: DatabaseContext[] = []
	class LaggingReplicaMemberManager extends ProjectMemberManager {
		override async getEffectiveProjectMemberships(dbContext: DatabaseContext): Promise<readonly Acl.Membership[]> {
			contexts.push(dbContext)
			return dbContext === primary ? [{ role: 'editor', variables: [] }] : []
		}
	}
	const resolver = new ProjectMembershipResolver(
		false,
		new ProjectMembershipFetcher(new LaggingReplicaMemberManager(), { getAssumeRules: () => Promise.reject(new Error('unused')) }, {
			primary,
			read: replica,
		}),
	)
	return { resolver, contexts, primary, replica }
}

const acl: Acl.Schema = { roles: { editor: { variables: {}, entities: {} } } }
const resolve = (resolver: ProjectMembershipResolver, forcePrimary?: boolean) =>
	resolver.resolveMemberships({
		request: { body: {}, get: () => '' },
		acl,
		projectSlug: 'test',
		identity: { identityId: 'd4141336-6512-41ef-a25a-374de35a2806', roles: [], credential: { type: 'api_key', id: 'key' } },
		forcePrimary,
	})

describe('membership read after a membership write', () => {
	test('a forced read sees a membership the replica does not have yet', async () => {
		const { resolver, contexts, primary } = createLaggingReplicaResolver()
		const { effective } = await resolve(resolver, true)
		expect(effective.map(it => it.role)).toEqual(['editor'])
		expect(contexts).toEqual([primary])
	})

	test('without forcing, memberships are read from the replica', async () => {
		const { resolver, contexts, replica } = createLaggingReplicaResolver()
		await expect(resolve(resolver)).rejects.toBeInstanceOf(HttpErrorResponse)
		await expect(resolve(resolver, false)).rejects.toBeInstanceOf(HttpErrorResponse)
		expect(contexts).toEqual([replica, replica])
	})
})

describe.each<ContentGraphQLEngine>(['graphql-js', 'graphql-json'])('content API on %s', engine => {
	test('passes the force-primary header to the membership lookup', async () => {
		const harness = createContentControllerHarness(engine)
		try {
			await harness.request('{ marker }', { 'x-contember-force-primary': '1' })
			await harness.request('{ marker }')
			expect(harness.membershipLookups).toEqual([{ forcePrimary: true }, { forcePrimary: false }])
		} finally {
			await harness.close()
		}
	})

	test('ignores the header for the membership lookup without the config opt-in', async () => {
		const harness = createContentControllerHarness(engine, { forcePrimaryHeader: false })
		try {
			await harness.request('{ marker }', { 'x-contember-force-primary': '1' })
			expect(harness.membershipLookups).toEqual([{ forcePrimary: false }])
		} finally {
			await harness.close()
		}
	})
})
