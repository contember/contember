import { describe, expect, test } from 'bun:test'
import { EgressError, EgressFetch } from '@contember/engine-common'
import { createLogger, TestLoggerHandler } from '@contember/logger'
import { executeTenantTest } from '../../../src/testTenant.js'
import { testUuid } from '../../../src/testUuid.js'
import { WebhookMailer } from '../../../../src/utils/Mailer.js'
import { createResetPasswordRequestMutation } from './gql/createResetPasswordRequest.js'
import { getConfigSql } from './sql/getConfigSql.js'
import { getPersonByEmailSql } from './sql/getPersonByEmailSql.js'
import { localAuthDisablingIdpsSql } from './sql/localAuthDisablingIdpsSql.js'
import { getNextMailAttemptSql } from './sql/getNextMailAttemptSql.js'
import { createPersonTokenSql } from './sql/createPersonTokenSql.js'
import { getIdentityProjectsSql } from './sql/getIdentityProjectsSql.js'
import { getMailTemplateSql } from './sql/getMailTemplateSql.js'

const existingEmail = 'john@doe.com'
const unknownEmail = 'ghost@doe.com'
const personId = testUuid(7)
const identityId = testUuid(2)
const projectId = testUuid(10)

const failures: Record<string, EgressFetch> = {
	'a network error': async () => {
		throw new TypeError('Unable to connect. Is the computer able to access the url?')
	},
	'an egress-guard refusal': async () => {
		throw new EgressError('mail.example.com resolves to the non-public address 10.0.0.1', {
			reason: 'private-address',
			host: 'mail.example.com',
			address: '10.0.0.1',
		})
	},
}

// The engine sends mail inside a request-scoped logger; the failed delivery is logged on it.
const requestReset = async (email: string, fetch: EgressFetch, exists: boolean) => {
	const logged = new TestLoggerHandler()
	await createLogger(logged).scope(() =>
		executeTenantTest({
			query: createResetPasswordRequestMutation({ email }),
			mailer: new WebhookMailer(fetch, 'engine@example.com', 'https://mail.example.com/send'),
			executes: exists
				? [
					getConfigSql({ login_reveal_user_exits: false }),
					getPersonByEmailSql({ email, response: { personId, identityId, password: '123', roles: [] } }),
					localAuthDisablingIdpsSql({ personId }),
					getNextMailAttemptSql({ email, initType: 'password_reset_init', completionType: 'password_reset' }),
					createPersonTokenSql({
						resetId: testUuid(1),
						tokenHash: '9692e67b8378a6f6753f97782d458aa757e947eab2fbdf6b5c187b74561eb78f',
						personId,
						type: 'password_reset',
					}),
					getIdentityProjectsSql({ identityId, projectId }),
					getMailTemplateSql({ type: 'passwordReset', projectId }),
					getMailTemplateSql({ type: 'passwordReset', projectId: null }),
				]
				: [getConfigSql({ login_reveal_user_exits: false }), getPersonByEmailSql({ email, response: null })],
			return: { data: { createResetPasswordRequest: { ok: true } } },
			expectedAuthLog: expect.objectContaining({ type: 'password_reset_init', personInput: email }),
		})
	)
	return logged.messages.filter(it => it.message.startsWith('Mail sending failed'))
}

// The webhook is called only for an existing account, so a failure must not change the answer.
describe.each(Object.entries(failures))('with a failing mailer webhook (%s)', (_name, fetch) => {
	test('a password reset for an existing e-mail answers ok and logs the failed delivery', async () => {
		expect(await requestReset(existingEmail, fetch, true)).toHaveLength(1)
	})

	test('a password reset for an unknown e-mail answers the same', async () => {
		expect(await requestReset(unknownEmail, fetch, false)).toHaveLength(0)
	})
})
