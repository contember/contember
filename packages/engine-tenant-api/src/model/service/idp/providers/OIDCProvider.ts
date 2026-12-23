import { EgressGuard } from '@contember/engine-common'
import { Client, custom, CustomHttpOptionsProvider, Issuer } from 'openid-client'
import { IdentityProviderHandler, IDPResponse, InitIDPAuthResult } from '../IdentityProviderHandler'
import { InvalidIDPConfigurationError } from '../InvalidIDPConfigurationError'
import { catchTypesafe } from './helpers'
import { OIDCConfiguration, OIDCInitData, OIDCResponseData } from './OIDCTypes'
import { handleOIDCResponse, initOIDCAuth } from './OIDCHelpers'
import { IDPValidationError } from '../IDPValidationError'

const DEFAULT_OIDC_TIMEOUT = 5000

export class OIDCProvider implements IdentityProviderHandler<OIDCConfiguration> {
	private issuerCache: Record<string, Issuer<Client>> = {}
	/** Discovery, JWKS, token and userinfo requests all go to IdP-chosen URLs, so all of them pass the egress guard. */
	private readonly egressHttpOptions: CustomHttpOptionsProvider | undefined
	private readonly issuerClass: typeof Issuer<Client>

	constructor(egressGuard: EgressGuard | null) {
		if (egressGuard) {
			const guardedOptions = egressGuard.httpOptionsFor('oidc')
			// Parsed again only for its type: openid-client declares the `URL` of `node:url`, not the global one.
			const httpOptions: CustomHttpOptionsProvider = url => guardedOptions(new URL(url.href))
			this.egressHttpOptions = httpOptions
			// `Issuer.discover` reads the http options of the class it is called on.
			this.issuerClass = class GuardedIssuer extends Issuer<Client> {
				static override [custom.http_options] = httpOptions
			}
		} else {
			this.egressHttpOptions = undefined
			this.issuerClass = Issuer
		}
	}

	validateConfiguration = catchTypesafe(OIDCConfiguration, InvalidIDPConfigurationError)

	public async initAuth(configuration: OIDCConfiguration, data: unknown): Promise<InitIDPAuthResult> {
		const initData = catchTypesafe(OIDCInitData, IDPValidationError)(data)
		const client = await this.createOIDCClient(configuration)
		return await initOIDCAuth(client, {
			scope: configuration.scope ?? configuration.claims,
			...initData,
		})
	}

	public async processResponse(configuration: OIDCConfiguration, data: unknown): Promise<IDPResponse> {
		const responseData = catchTypesafe(OIDCResponseData, IDPValidationError)(data)
		const client = await this.createOIDCClient(configuration)
		return await handleOIDCResponse(
			client,
			responseData,
			configuration.fetchUserInfo,
			configuration.returnOIDCResult,
		)
	}


	getPublicConfiguration({ clientSecret, ...config }: OIDCConfiguration): Partial<OIDCConfiguration> {
		return config
	}

	private async createOIDCClient(configuration: OIDCConfiguration): Promise<Client> {
		this.issuerCache[configuration.url] ??= await this.discover(configuration.url)

		const client = new this.issuerCache[configuration.url].Client(
			{
				client_id: configuration.clientId,
				client_secret: configuration.clientSecret,
				response_types: [configuration.responseType || 'code'],
				id_token_signed_response_alg: configuration.idTokenSignedResponseAlg ?? 'RS256',
			},
			undefined,
			{
				additionalAuthorizedParties: [...(configuration.additionalAuthorizedParties ?? [])],
			},
		)

		const timeout = configuration.timeout ?? DEFAULT_OIDC_TIMEOUT
		const egressHttpOptions = this.egressHttpOptions
		client[custom.http_options] = egressHttpOptions
			? (url, options) => ({ ...egressHttpOptions(url, options), timeout })
			: () => ({ timeout })

		return client
	}

	private async discover(url: string): Promise<Issuer<Client>> {
		const issuer = await this.issuerClass.discover(url)
		if (this.egressHttpOptions) {
			// The discovered issuer fetches its JWKS with its own http options.
			issuer[custom.http_options] = this.egressHttpOptions
		}
		return issuer
	}
}
