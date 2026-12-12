import { PrimaryReadWindow } from '@contember/graphql-client'
import { createContext } from '@contember/react-utils'

/**
 * One window per API base URL and identity, shared by the Content and Tenant API clients: a tenant mutation (project, membership)
 * is read back from the primary by both. A mutation never forces reads of another identity or origin.
 */
export class PrimaryReadWindows {
	private readonly windows = new Map<string, PrimaryReadWindow>()

	constructor(private readonly durationMs: number) {}

	get(apiBaseUrl: string, apiToken: string | undefined): PrimaryReadWindow {
		const key = JSON.stringify([apiBaseUrl, apiToken ?? null])
		let window = this.windows.get(key)
		if (window === undefined) {
			window = new PrimaryReadWindow({ durationMs: this.durationMs })
			this.windows.set(key, window)
		}
		return window
	}
}

const PrimaryReadWindowsContext_ = createContext<PrimaryReadWindows | undefined>('PrimaryReadWindowsContext', undefined)

export const PrimaryReadWindowsContext = PrimaryReadWindowsContext_[0]
export const usePrimaryReadWindows = PrimaryReadWindowsContext_[1]
