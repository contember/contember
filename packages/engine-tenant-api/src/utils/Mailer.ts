import { createTransport, Transporter, TransportOptions } from 'nodemailer'
import * as SMTPTransport from 'nodemailer/lib/smtp-transport'
import * as SMTPPool from 'nodemailer/lib/smtp-pool'
import * as SendmailTransport from 'nodemailer/lib/sendmail-transport'
import * as SESTransport from 'nodemailer/lib/ses-transport'
import { EgressError, EgressFetch, EgressGuard } from '@contember/engine-common'
import { logger } from '@contember/logger'
import { MailTemplateIdentifier } from '../model'

export interface MailMessage {
	to: string
	subject: string
	html: string
	from?: string
	replyTo?: string
	variables?: Record<string, any>
	template?: MailTemplateIdentifier
}

export interface SentInfo {
	error?: any
	messageId?: string
	envelope?: any
	accepted?: string[]
	rejected?: string[]
	pending?: string[]
}

export type MailerOptions =
	& (
		SMTPTransport.Options | SMTPPool.Options | SendmailTransport.Options | SESTransport.Options | TransportOptions | {
			webhook: string | {
				url: string
				headers?: Record<string, string>
			}
		}
	)
	& {
		from?: string
	}

export interface Mailer {
	send(message: MailMessage): Promise<SentInfo>
}

export class NodeMailer implements Mailer {
	constructor(private readonly from: string | undefined, private readonly transport: Transporter) {}

	public async send({ variables, template, ...message }: MailMessage): Promise<SentInfo> {
		try {
			// An address object is not parsed: as a string, `big boss@example.com` would go to `boss@example.com`.
			return await this.transport.sendMail({ ...message, to: { name: '', address: message.to }, from: message.from || this.from })
		} catch (e) {
			logger.error(e, { message: 'Mail sending failed', mail: message })
			return { error: e }
		}
	}
}

export class WebhookMailer implements Mailer {
	constructor(
		private readonly guardedFetch: EgressFetch | null,
		private readonly from: string | undefined,
		private readonly url: string,
		private readonly headers: Record<string, string> = {},
		private readonly guardedTimeoutMs: number = 30_000,
	) {
	}

	public async send(message: MailMessage): Promise<SentInfo> {
		const init = {
			method: 'POST',
			body: JSON.stringify({ ...message, from: message.from || this.from }),
			headers: {
				...this.headers,
				'Content-Type': 'application/json',
			},
		}
		if (this.guardedFetch === null) {
			const response = await fetch(this.url, init)
			if (!response.ok) {
				logger.error('Mail sending failed', { mail: message, response })
				return { error: response.statusText }
			}
			await response.text()
			return {}
		}
		// A refusal resolves with `error`, as in NodeMailer: callers mail only existing accounts, so a rejection would reveal one.
		try {
			// The egress guard has no timeout of its own, and a tenant request (password reset, invite) waits for the mail.
			const response = await this.guardedFetch(this.url, { ...init, signal: AbortSignal.timeout(this.guardedTimeoutMs) })
			if (!response.ok) {
				logger.error('Mail sending failed', { webhookHost: this.getHost(), status: response.status })
				await response.body?.cancel().catch(() => undefined)
				return { error: response.statusText }
			}
			await response.text()
			return {}
		} catch (e) {
			logger.error('Mail sending failed', { webhookHost: this.getHost(), error: describeFetchError(e) })
			return { error: e }
		}
	}

	private getHost(): string | undefined {
		try {
			return new URL(this.url).host
		} catch {
			return undefined
		}
	}
}

/**
 * A fetch error as it may be logged. A runtime may put the request URL (credentials and query included) or a bad header value
 * into the message or `path`; only an egress refusal keeps its message, which names a host, origin or address, never more.
 */
const describeFetchError = (e: unknown): Record<string, unknown> => {
	if (e instanceof EgressError) {
		return { name: e.name, message: e.message, reason: e.refusal.reason }
	}
	if (!(e instanceof Error)) {
		return { type: typeof e }
	}
	return { name: e.name, code: readCode(e), causeCode: readCode(e.cause) }
}

const readCode = (value: unknown): string | undefined =>
	typeof value === 'object' && value !== null && 'code' in value && typeof value.code === 'string' ? value.code : undefined

/** A webhook mailer goes through the egress guard when the operator enabled it, otherwise through the global `fetch`. */
export const createMailer = (options: MailerOptions, egressGuard: EgressGuard | null): Mailer => {
	const { from, ...transportOptions } = options
	if ('webhook' in transportOptions) {
		const config = typeof transportOptions.webhook === 'string' ? { url: transportOptions.webhook } : transportOptions.webhook
		return new WebhookMailer(egressGuard?.fetchFor('mailer') ?? null, from, config.url, config.headers)
	}

	return new NodeMailer(from, createTransport(transportOptions as any))
}
