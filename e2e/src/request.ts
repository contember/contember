import { deepStrictEqual } from 'node:assert'
import { inspect } from 'node:util'
import { STATUS_CODES } from 'node:http'

export interface TestResponse {
	readonly status: number
	/** Lower-cased header names. */
	readonly headers: Readonly<Record<string, string>>
	readonly text: string
	/** The parsed JSON body, `{}` for any other content type. Typed as `JSON.parse` types it: the tests read deep paths without narrowing. */
	body: any
	get(name: string): string | undefined
}

type Check = (response: TestResponse) => void
/** A JSON body to compare the response body with. */
type ExpectedBody = Record<string, unknown> | readonly unknown[]

/**
 * A request with chained expectations: the part of the supertest API the e2e suite uses. It is the promise of its
 * response, which rejects on the first failed expectation; an error status alone does not reject.
 */
export interface TestRequest extends Promise<TestResponse> {
	set(name: string, value: string): TestRequest
	/** Sends `body` as JSON. */
	send(body: unknown): TestRequest
	/** Runs before the expectations, e.g. to log or reshape the body. */
	onResponse(hook: Check): TestRequest
	/** A status, the exact text or JSON body, a header value, or an assertion that throws. */
	expect(statusOrBodyOrAssertion: number | string | ExpectedBody | Check): TestRequest
	expect(header: string, value: string | RegExp): TestRequest
}

const createCheck = (expected: number | string | ExpectedBody | Check, headerValue: string | RegExp | undefined): Check => {
	if (typeof expected === 'function') {
		return expected
	}
	// Created here, so a failure points at the line that set the expectation rather than at this file.
	const failure = new Error()
	const fail = (message: string): never => {
		failure.message = message
		throw failure
	}
	if (typeof expected === 'number') {
		return ({ status }) => {
			if (status !== expected) {
				fail(`expected ${expected} "${STATUS_CODES[expected]}", got ${status} "${STATUS_CODES[status]}"`)
			}
		}
	}
	if (typeof expected === 'string' && headerValue !== undefined) {
		return response => {
			const actual = response.get(expected)
			if (actual === undefined) {
				fail(`expected "${expected}" header field`)
			} else if (typeof headerValue === 'string' ? actual !== headerValue : !headerValue.test(actual)) {
				fail(`expected "${expected}" ${typeof headerValue === 'string' ? 'of' : 'matching'} ${inspect(headerValue)}, got ${inspect(actual)}`)
			}
		}
	}
	if (typeof expected === 'string') {
		return ({ text }) => {
			if (text !== expected) {
				fail(`expected ${inspect(expected)} response body, got ${inspect(text)}`)
			}
		}
	}
	return ({ body }) => {
		try {
			deepStrictEqual(body, expected)
		} catch {
			fail(`expected ${inspect(expected, { depth: null })} response body, got ${inspect(body, { depth: null })}`)
		}
	}
}

/** Sent once the synchronous chain of `set`, `send` and `expect` calls is done; a call after that throws. */
export const testRequest = (method: string, url: string): TestRequest => {
	const headers = new Headers()
	let body: string | undefined
	const checks: Check[] = []
	const responseHooks: Check[] = []
	let sent = false

	const execute = async (): Promise<TestResponse> => {
		sent = true
		// Not the global fetch: the test preload replaces it with happy-dom's, which applies CORS and drops headers such as Origin.
		const response = await Bun.fetch(url, { method, headers, body })
		const text = await response.text()
		const isJson = /^application\/(.+\+)?json\b/.test(response.headers.get('Content-Type') ?? '')
		const result: TestResponse = {
			status: response.status,
			headers: Object.fromEntries(response.headers),
			text,
			body: isJson && text.trim() !== '' ? JSON.parse(text) : {},
			get: name => response.headers.get(name) ?? undefined,
		}
		for (const check of [...responseHooks, ...checks]) {
			check(result)
		}
		return result
	}

	const modify = (change: () => void): TestRequest => {
		if (sent) {
			throw new Error(`${method} ${url} is already sent`)
		}
		change()
		return request
	}

	const request: TestRequest = Object.assign(Promise.resolve().then(execute), {
		set: (name: string, value: string) => modify(() => headers.set(name, value)),
		send: (value: unknown) =>
			modify(() => {
				headers.set('Content-Type', 'application/json')
				body = JSON.stringify(value)
			}),
		onResponse: (hook: Check) => modify(() => responseHooks.push(hook)),
		expect: (expected: number | string | ExpectedBody | Check, headerValue?: string | RegExp) =>
			modify(() => checks.push(createCheck(expected, headerValue))),
	})
	return request
}
