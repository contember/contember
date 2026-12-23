import * as Typesafe from '@contember/typesafe'
import { EgressError, EgressPolicy } from '@contember/engine-common'
import { MailerOptions } from '@contember/engine-tenant-api'
import { upperCaseFirst } from '../utils/strings'

const dbConfigRequired = {
	host: Typesafe.string,
	port: Typesafe.number,
	user: Typesafe.string,
	password: Typesafe.string,
	database: Typesafe.string,
}
const dbConfigOptional = {
	ssl: Typesafe.boolean,
	queryTimeoutMs: Typesafe.number,
	statementTimeoutMs: Typesafe.number,
	connectionTimeoutMs: Typesafe.number,
	pool: Typesafe.partial({
		maxConnections: Typesafe.number,
		maxConnecting: Typesafe.number,
		maxIdle: Typesafe.number,
		reconnectIntervalMs: Typesafe.number,
		rateLimitCount: Typesafe.number,
		rateLimitPeriodMs: Typesafe.number,
		idleTimeoutMs: Typesafe.number,
		acquireTimeoutMs: Typesafe.number,
		maxUses: Typesafe.number,
		maxAgeMs: Typesafe.number,
	}),
}

const dbConfigSchemaInner = Typesafe.intersection(
	Typesafe.object(dbConfigRequired),
	Typesafe.partial(dbConfigOptional),
)

const readDbSchema = Typesafe.intersection(
	Typesafe.partial(dbConfigRequired),
	Typesafe.partial(dbConfigOptional),
)

export const dbConfigSchema = Typesafe.intersection(
	dbConfigSchemaInner,
	Typesafe.partial({
		read: (val: unknown) => {
			const readDb = readDbSchema(val)
			if ('host' in readDb) {
				return readDb
			}
			return undefined
		},
	}),
)

export const tenantConfigSchema = Typesafe.intersection(
	Typesafe.object({
		db: dbConfigSchema,
		mailer: Typesafe.transform(
			Typesafe.partial({
				from: Typesafe.string,
				host: Typesafe.string,
				port: Typesafe.number,
				user: Typesafe.string,
				password: Typesafe.string,

				webhook: Typesafe.union(
					Typesafe.string,
					Typesafe.intersection(
						Typesafe.object({
							url: Typesafe.string,
						}),
						Typesafe.partial({
							headers: Typesafe.record(Typesafe.string, Typesafe.string),
						}),
					),
				),
			}),
			(value, input): MailerOptions & Typesafe.JsonObject => {
				return {
					...(input as any),
					...value,
					...(value.user ? { auth: { user: value.user, pass: value.password } } : {}),
				}
			},
		),
		credentials: Typesafe.partial({
			rootToken: Typesafe.string,
			rootTokenHash: Typesafe.string,
			rootPassword: Typesafe.string,
			rootEmail: Typesafe.string,
			loginToken: Typesafe.string,
		}),
	}),
	Typesafe.object({
		secrets: Typesafe.partial({
			encryptionKey: Typesafe.string,
		}),
	}),
)

const positiveNumber = (input: unknown, path: PropertyKey[] = []): number => {
	const value = Typesafe.number(input, path)
	return value > 0 && Number.isFinite(value) ? value : Typesafe.fail(path, `must be a finite positive number, ${value} given`)
}

// A container destroyed while a request still uses it keeps working, but a shorter timeout would rebuild active projects for nothing.
const minProjectIdleTimeoutSeconds = 600
const projectIdleTimeoutSeconds = (input: unknown, path: PropertyKey[] = []): number => {
	const value = Typesafe.integer(input, path)
	return value >= minProjectIdleTimeoutSeconds
		? value
		: Typesafe.fail(path, `must be at least ${minProjectIdleTimeoutSeconds} seconds, ${value} given`)
}

const egressConfigSchema = Typesafe.transform(
	Typesafe.partial({
		guard: Typesafe.boolean,
		allowHttp: Typesafe.boolean,
		allowlist: (val: unknown, path: PropertyKey[] = []): string[] | undefined => {
			if (val === undefined || val === null || val === '') {
				return undefined
			}
			const raw = Array.isArray(val) ? val : String(val).split(',')
			const entries = raw.map(it => String(it).trim()).filter(Boolean)
			return entries.length > 0 ? entries : undefined
		},
	}),
	(value, input, path) => {
		try {
			// Rejects a malformed allowlist at startup rather than at the first outgoing request.
			new EgressPolicy({ allowHttp: value.allowHttp ?? false, allowlist: value.allowlist ?? [] })
		} catch (e) {
			if (e instanceof EgressError) {
				return Typesafe.fail(path, e.message)
			}
			throw e
		}
		return value
	},
)

export const serverConfigSchema = Typesafe.partial({
	port: Typesafe.number,
	http: Typesafe.partial({
		requestBodySize: Typesafe.string,
		suppressAccessLog: (val: unknown) => {
			if (!val) {
				return undefined
			}
			if (val === 'true' || val === '1' || val === 'on') {
				return true
			}
			if (val === 'false' || val === '0' || val === 'off') {
				return false
			}
			if (typeof val === 'string') {
				return val
			}
			Typesafe.fail([])
		},
	}),
	contentApi: Typesafe.partial({
		schemaCacheTtlSeconds: Typesafe.integer,
		schemaCacheMaxSizeMb: positiveNumber,
		whereOptimizer: Typesafe.partial({
			disable: Typesafe.boolean,
			maxCrossOptimizationInput: Typesafe.number,
		}),
	}),
	logging: Typesafe.union(
		(val): { sentry?: { dsn: string } } => Typesafe.valueAt(val, ['sentry', 'dsn']) === undefined ? {} : Typesafe.fail([]),
		Typesafe.partial({
			sentry: Typesafe.object({
				dsn: Typesafe.string,
			}),
		}),
	),
	// Restrictions on outgoing requests to tenant-chosen URLs (Actions webhooks, OIDC identity providers, the webhook mailer). Opt-in.
	egress: egressConfigSchema,
	projectGroup: (val: unknown, path: PropertyKey[] = []) =>
		Typesafe.valueAt(val, ['domainMapping']) === undefined
			? undefined
			: Typesafe.intersection(
				Typesafe.object({
					domainMapping: Typesafe.string,
				}),
				Typesafe.partial({
					configHeader: Typesafe.string,
					configEncryptionKey: Typesafe.string,
				}),
			)(val, path),
	monitoringPort: Typesafe.number,
	workerCount: Typesafe.union(Typesafe.number, Typesafe.string),
	applicationWorker: Typesafe.string,
	// How long the engine keeps serving after SIGTERM before it shuts down; unset means at once.
	shutdownDelayMs: Typesafe.number,
	// How long an unused project container (DB pools, cached schemas) is kept; unset means for the life of the process.
	projectIdleTimeoutSeconds,
})

export const stageConfig = Typesafe.record(
	Typesafe.string,
	Typesafe.intersection(
		Typesafe.object({
			name: Typesafe.union(
				Typesafe.string,
				(_: unknown, path: PropertyKey[] = []) => upperCaseFirst(String(path[path.length - 2])),
			),
			slug: (_: unknown, path: PropertyKey[] = []) => String(path[path.length - 2]),
		}),
		Typesafe.partial({
			schema: Typesafe.string,
		}),
	),
)

export const projectConfigSchema = Typesafe.object({
	name: Typesafe.union(
		Typesafe.string,
		(_: unknown, path: PropertyKey[] = []) => upperCaseFirst(String(path[path.length - 2])).replace(/-/g, ' '),
	),
	slug: (_, path = []) => String(path[path.length - 2]),
	stages: (input, path = []) => Object.values(stageConfig(input, path)),
	db: Typesafe.intersection(
		Typesafe.union(
			Typesafe.object({
				useTenantDb: Typesafe.literal(true),
			}),
			dbConfigSchema,
		),
		Typesafe.partial({
			systemSchema: Typesafe.string,
		}),
	),
})
