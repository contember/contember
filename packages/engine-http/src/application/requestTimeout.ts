import { IncomingMessage, ServerResponse } from 'node:http'

/** Node's default `server.requestTimeout`, which the engine used until a route had to read its body for longer. */
export const defaultRequestTimeoutMs = 300_000

/** Node's default `server.headersTimeout`; Node derives it from `requestTimeout`, so turning that off would turn this off too. */
export const headersTimeoutMs = 60_000

const timeoutResponse = 'HTTP/1.1 408 Request Timeout\r\nConnection: close\r\n\r\n'

/**
 * Node's `requestTimeout`, applied per request: it cuts a request whose body has not fully arrived within the limit,
 * answering 408 as Node does. Node only offers it for the whole server, and a controller that reads its body while it
 * works (an import executes as it reads) would have its run time capped, so the server sets it to 0 and a controller can
 * lift this one. It counts from complete headers, which `headersTimeout` limits on their own.
 */
export class RequestTimeout {
	private readonly cleanups = new WeakMap<IncomingMessage, () => void>()

	constructor(private readonly timeoutMs: number) {
	}

	start(request: IncomingMessage, response: ServerResponse): void {
		if (this.timeoutMs <= 0) {
			return
		}
		const socket = request.socket
		const timer = setTimeout(() => {
			cleanup()
			if (!request.complete) {
				expire(request, response)
			}
		}, this.timeoutMs)
		timer.unref()
		// A body nobody reads never ends; once answered, the request only needs the timer while its body still arrives.
		const onFinish = () => {
			if (request.complete) {
				cleanup()
			} else {
				// answered early, it may then emit neither `end` nor `close` when its client goes away
				socket.once('close', cleanup)
			}
		}
		const cleanup = () => {
			clearTimeout(timer)
			this.cleanups.delete(request)
			request.off('end', cleanup)
			request.off('close', cleanup)
			response.off('finish', onFinish)
			socket.off('close', cleanup)
		}
		this.cleanups.set(request, cleanup)
		request.once('end', cleanup)
		request.once('close', cleanup)
		response.once('finish', onFinish)
	}

	/** Lets the request take as long as it needs to send its body. */
	lift(request: IncomingMessage): void {
		this.cleanups.get(request)?.()
	}
}

const expire = (request: IncomingMessage, response: ServerResponse): void => {
	const socket = request.socket
	// As Node does, a 408 only when the response being sent on the connection has not started; earlier responses on a
	// kept-alive connection do not count. A response that is finished, queued behind another, or has headers set but not
	// flushed gets none, so no 408 ever lands inside another response.
	if (socket.writable && response.socket === socket && !response.headersSent) {
		socket.write(timeoutResponse)
	}
	// the code Node uses, so a handler can tell the server's limit from a client that went away
	socket.destroy(Object.assign(new Error('Request timeout'), { code: 'ERR_HTTP_REQUEST_TIMEOUT' }))
}
