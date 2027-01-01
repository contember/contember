import { RemoteProjectProvider } from './project/RemoteProjectProvider.js'
import { SystemClient } from '@contember/migrations-client'
import { CredentialsProvider, GraphQlClient, GraphQlClientError } from '@contember/graphql-client'
import { isMigrateErrorList, toMigrationCliError } from './errors/MigrationError.js'
import { toTransportError, TransportErrorContext } from './errors/TransportError.js'

type SystemClientFactory = (apiUrl: string, credentials: CredentialsProvider) => SystemClient

const createSystemClient: SystemClientFactory = (url, credentials) => new SystemClient(new GraphQlClient({ url, credentials }))

export class SystemClientProvider {
	constructor(
		private readonly remoteProjectProvider: RemoteProjectProvider,
		private readonly systemClientFactory: SystemClientFactory = createSystemClient,
	) {
	}

	public get(): SystemClient {
		const project = this.remoteProjectProvider.get()
		const apiUrl = createSystemApiUrl(project.endpoint, project.name)
		return new TransportSystemClient(this.systemClientFactory(apiUrl, project.credentials), apiUrl)
	}
}

class TransportSystemClient extends SystemClient {
	private readonly context: TransportErrorContext

	constructor(
		private readonly inner: SystemClient,
		apiUrl: string,
	) {
		super(new GraphQlClient({ url: apiUrl }))
		this.context = {
			service: 'System API',
			codePrefix: 'SYSTEM_API',
			url: apiUrl,
		}
	}

	public override migrate(...args: Parameters<SystemClient['migrate']>): ReturnType<SystemClient['migrate']> {
		return this.execute(() => this.inner.migrate(...args))
	}

	public override migrateFromSnapshot(
		...args: Parameters<SystemClient['migrateFromSnapshot']>
	): ReturnType<SystemClient['migrateFromSnapshot']> {
		return this.execute(() => this.inner.migrateFromSnapshot(...args))
	}

	public override migrationDelete(
		...args: Parameters<SystemClient['migrationDelete']>
	): ReturnType<SystemClient['migrationDelete']> {
		return this.execute(() => this.inner.migrationDelete(...args))
	}

	public override migrationModify(
		...args: Parameters<SystemClient['migrationModify']>
	): ReturnType<SystemClient['migrationModify']> {
		return this.execute(() => this.inner.migrationModify(...args))
	}

	public override getSchema(
		...args: Parameters<SystemClient['getSchema']>
	): ReturnType<SystemClient['getSchema']> {
		return this.execute(() => this.inner.getSchema(...args))
	}

	public override hasSchemaState(
		...args: Parameters<SystemClient['hasSchemaState']>
	): ReturnType<SystemClient['hasSchemaState']> {
		return this.execute(() => this.inner.hasSchemaState(...args))
	}

	public override listExecutedMigrations(
		...args: Parameters<SystemClient['listExecutedMigrations']>
	): ReturnType<SystemClient['listExecutedMigrations']> {
		return this.execute(() => this.inner.listExecutedMigrations(...args))
	}

	public override getExecutedMigration(
		...args: Parameters<SystemClient['getExecutedMigration']>
	): ReturnType<SystemClient['getExecutedMigration']> {
		return this.execute(() => this.inner.getExecutedMigration(...args))
	}

	private async execute<T>(request: () => Promise<T>): Promise<T> {
		try {
			return await request()
		} catch (error) {
			if (error instanceof GraphQlClientError) {
				throw toTransportError(error, this.context)
			}
			if (isMigrateErrorList(error)) {
				throw toMigrationCliError(error)
			}
			throw error
		}
	}
}

const createSystemApiUrl = (baseUrl: string, projectName: string): string => {
	const normalizedBaseUrl = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl
	return `${normalizedBaseUrl}/system/${projectName}`
}
