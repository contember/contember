import { afterAll, beforeAll, expect, test } from 'bun:test'
import crypto from 'node:crypto'
import { authActionTypes } from '../../../../src/model/type/AuthLog.js'
import { createDatabaseTenant, databaseConfigured } from '../../../src/databaseTenant.js'

let tenant: ReturnType<typeof createDatabaseTenant>

beforeAll(() => {
	if (databaseConfigured) {
		tenant = createDatabaseTenant()
	}
})

afterAll(async () => {
	if (databaseConfigured) {
		await tenant.end()
	}
})

test.skipIf(!databaseConfigured)('every audit log type exists in the database enum', async () => {
	const { rows } = await tenant.client.query<{ value: string }>(
		`SELECT unnest(enum_range(NULL::"tenant"."auth_log_type"))::text AS "value"`,
	)
	const values = new Set(rows.map(it => it.value))

	expect(authActionTypes.filter(it => !values.has(it))).toEqual([])
})

test.skipIf(!databaseConfigured)('disconnecting an identity provider succeeds and is recorded in the audit log', async () => {
	const identityId = crypto.randomUUID()
	const personId = crypto.randomUUID()
	const providerId = crypto.randomUUID()
	const connectionId = crypto.randomUUID()
	const slug = `disconnect-${providerId}`
	try {
		await tenant.client.query(
			'INSERT INTO "tenant"."identity" ("id", "parent_id", "roles", "description", "created_at") VALUES (?, ?, ?::jsonb, ?, now())',
			[identityId, null, JSON.stringify(['person']), 'disconnect identity provider test'],
		)
		await tenant.client.query('INSERT INTO "tenant"."person" ("id", "identity_id", "email", "password_hash") VALUES (?, ?, ?, ?)', [
			personId,
			identityId,
			`${personId}@example.com`,
			await tenant.providers.bcrypt('correct horse battery staple'),
		])
		await tenant.client.query('INSERT INTO "tenant"."identity_provider" ("id", "slug", "type", "configuration") VALUES (?, ?, ?, ?::jsonb)', [
			providerId,
			slug,
			'mock',
			'{}',
		])
		await tenant.client.query(
			'INSERT INTO "tenant"."person_identity_provider" ("id", "person_id", "identity_provider_id", "external_identifier") VALUES (?, ?, ?, ?)',
			[connectionId, personId, providerId, 'external-1'],
		)

		const response = await tenant.execute(
			{ identityId, roles: ['person'] },
			'mutation($id: String!) { disconnectMyIdentityProvider(id: $id) { ok error { code } } }',
			{ id: connectionId },
		)

		expect(response.errors).toBeUndefined()
		expect(response.data?.disconnectMyIdentityProvider).toEqual({ ok: true, error: null })
		const connections = await tenant.client.query('SELECT "id" FROM "tenant"."person_identity_provider" WHERE "id" = ?', [connectionId])
		expect(connections.rows).toEqual([])
		const log = await tenant.client.query(
			'SELECT "type", "success", "invoked_by_id", "event_data" FROM "tenant"."person_auth_log" WHERE "person_id" = ?',
			[personId],
		)
		expect(log.rows).toEqual([{ type: 'idp_disconnect', success: true, invoked_by_id: identityId, event_data: { id: connectionId, slug } }])
	} finally {
		await tenant.client.query('DELETE FROM "tenant"."person_auth_log" WHERE "person_id" = ?', [personId])
		await tenant.client.query('DELETE FROM "tenant"."person_identity_provider" WHERE "person_id" = ?', [personId])
		await tenant.client.query('DELETE FROM "tenant"."identity_provider" WHERE "id" = ?', [providerId])
		await tenant.client.query('DELETE FROM "tenant"."person" WHERE "id" = ?', [personId])
		await tenant.client.query('DELETE FROM "tenant"."identity" WHERE "id" = ?', [identityId])
	}
})
