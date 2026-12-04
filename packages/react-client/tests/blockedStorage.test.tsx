import { afterEach, beforeEach, expect, test } from 'bun:test'
import { act, cleanup, renderHook } from '@testing-library/react'
import { ReactNode, useContext } from 'react'
import { ContemberClient } from '../src/components/ContemberClient.js'
import { SessionTokenContext, SetSessionTokenContext } from '../src/contexts.js'

const storageDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')

// Safari with cookies blocked throws already on the `localStorage` getter.
beforeEach(() => {
	Object.defineProperty(globalThis, 'localStorage', {
		configurable: true,
		get: () => {
			throw new DOMException('The operation is insecure.', 'SecurityError')
		},
	})
})

afterEach(() => {
	cleanup()
	if (storageDescriptor) {
		Object.defineProperty(globalThis, 'localStorage', storageDescriptor)
	} else {
		Reflect.deleteProperty(globalThis, 'localStorage')
	}
})

const renderClient = (sessionToken?: string) => {
	const wrapper = ({ children }: { children: ReactNode }) => (
		<ContemberClient apiBaseUrl="https://api.example.com" sessionToken={sessionToken}>{children}</ContemberClient>
	)
	return renderHook(() => ({
		session: useContext(SessionTokenContext),
		setSessionToken: useContext(SetSessionTokenContext),
	}), { wrapper })
}

test('uses the props token when storage throws', () => {
	const { result } = renderClient('props-token')
	expect(result.current.session).toEqual({ propsToken: 'props-token', token: 'props-token', source: 'props' })
})

test('keeps a set token in memory and clears it when storage throws', () => {
	const { result } = renderClient('props-token')

	act(() => result.current.setSessionToken('signed-in-token'))
	expect(result.current.session).toEqual({ propsToken: 'props-token', token: 'signed-in-token', source: 'localstorage' })

	act(() => result.current.setSessionToken(undefined))
	expect(result.current.session).toEqual({ propsToken: 'props-token', token: 'props-token', source: 'props' })
})
