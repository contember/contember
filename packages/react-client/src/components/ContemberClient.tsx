import { memo, useCallback, useMemo, useState } from 'react'
import {
	ApiBaseUrlContext,
	GraphQlClientFactoryContext,
	LoginTokenContext,
	ProjectSlugContext,
	SessionTokenContext,
	SetSessionTokenContext,
	StageSlugContext,
} from '../contexts.js'
import { PrimaryReadWindows, PrimaryReadWindowsContext } from '../primaryReadWindows.js'
import { GraphQlClientFactory, SessionTokenContextValue } from '../types/index.js'

export interface ContemberClientProps {
	apiBaseUrl: string
	sessionToken?: string
	loginToken?: string
	project?: string
	stage?: string
	graphqlClientFactory?: GraphQlClientFactory
	/** Content and Tenant API clients read from the primary for this many milliseconds after a mutation of either. Default: 1000. Zero disables it. */
	primaryReadWindowMs?: number
}

const sessionTokenKey = 'contember_session_token'

/**
 * @group Entrypoints
 */
export const ContemberClient = memo<ContemberClientProps & { children: React.ReactNode }>(function ContemberClient({
	apiBaseUrl,
	children,
	loginToken,
	project,
	sessionToken,
	stage,
	graphqlClientFactory,
	primaryReadWindowMs = 1000,
}) {
	const [localStorageSessionToken, setLocalStorageSessionToken] = useLocalStorageSessionToken()

	const sessionTokenContextValue = useMemo((): SessionTokenContextValue => ({
		propsToken: sessionToken,
		token: localStorageSessionToken ?? sessionToken,
		source: localStorageSessionToken ? 'localstorage' : (sessionToken ? 'props' : undefined),
	}), [localStorageSessionToken, sessionToken])

	const primaryReadWindows = useMemo(
		() => primaryReadWindowMs === 0 ? undefined : new PrimaryReadWindows(primaryReadWindowMs),
		[primaryReadWindowMs],
	)

	return (
		<ApiBaseUrlContext.Provider value={apiBaseUrl}>
			<LoginTokenContext.Provider value={loginToken}>
				<SetSessionTokenContext.Provider value={setLocalStorageSessionToken}>
					<SessionTokenContext.Provider value={sessionTokenContextValue}>
						<ProjectSlugContext.Provider value={project}>
							<StageSlugContext.Provider value={stage}>
								<GraphQlClientFactoryContext.Provider value={graphqlClientFactory}>
									<PrimaryReadWindowsContext.Provider value={primaryReadWindows}>
										{children}
									</PrimaryReadWindowsContext.Provider>
								</GraphQlClientFactoryContext.Provider>
							</StageSlugContext.Provider>
						</ProjectSlugContext.Provider>
					</SessionTokenContext.Provider>
				</SetSessionTokenContext.Provider>
			</LoginTokenContext.Provider>
		</ApiBaseUrlContext.Provider>
	)
})

const useLocalStorageSessionToken = (): [value: string | undefined, set: (token: string | undefined) => void] => {
	const [sessionTokenInner, setSessionTokenInner] = useState(readStoredSessionToken)

	const setSessionToken = useCallback((token: string | undefined) => {
		writeStoredSessionToken(token)
		setSessionTokenInner(token)
	}, [])

	return [sessionTokenInner, setSessionToken]
}

// Storage access throws (SecurityError) when the browser blocks it, e.g. cookies disabled or a sandboxed iframe.
// The token then lives in memory only and the props token stays in use.
const readStoredSessionToken = (): string | undefined => {
	try {
		return localStorage.getItem(sessionTokenKey) ?? undefined
	} catch {
		return undefined
	}
}

const writeStoredSessionToken = (token: string | undefined): void => {
	try {
		if (token !== undefined) {
			localStorage.setItem(sessionTokenKey, token)
		} else {
			localStorage.removeItem(sessionTokenKey)
		}
	} catch {
		// Blocked storage: the token stays in memory only.
	}
}
