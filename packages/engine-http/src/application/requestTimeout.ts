import { IncomingMessage, ServerResponse } from 'node:http'

/** Node's default `server.requestTimeout`, which the engine used until a route had to read its body for longer. */
export const defaultRequestTimeoutMs = 300_000

const timeoutResponse = 'HTTP/1.1 408 Request Timeout\r\nConnection: close\r\n\r\n'

/**
 * Node's `requestTimeout`, applied per request: it cuts a request whose body has not fully arrived within the limit,
 * answering 408 as Node does. Node only offers it for the whole server, and a route that reads its body while it works
 * (an import executes as it reads) would have its run time capped, so the server sets it to 0 and a route can lift this one.
 */
export class RequestTimeout {
	private readonly timers = new WeakMap<IncomingMessage, NodeJS.Timeout>()

	constructor(private readonly timeoutMs: number) {
	}

	start(request: IncomingMessage, response: ServerResponse): void {
		if (this.timeoutMs <= 0) {
			return
		}
		const timer = setTimeout(() => {
			this.timers.delete(request)
			if (!request.complete) {
				expire(request)
			}
		}, this.timeoutMs)
		timer.unref()
		this.timers.set(request, timer)
		const done = () => this.lift(request)
		request.once('end', done)
		request.once('close', done)
		// A body nobody reads never ends; once answered, the request only needs the timer while its body still arrives.
		response.once('finish', () => {
			if (request.complete) {
				done()
			}
		})
	}

	/** Lets the request take as long as it needs to send its body. */
	lift(request: IncomingMessage): void {
		const timer = this.timers.get(request)
		if (timer !== undefined) {
			clearTimeout(timer)
			this.timers.delete(request)
		}
	}
}

const expire = (request: IncomingMessage): void => {
	const socket = request.socket
	// as Node does: a 408 only when nothing of the response went out yet
	if (socket.writable && socket.bytesWritten === 0) {
		socket.write(timeoutResponse)
	}
	// the code Node uses, so a handler can tell the server's limit from a client that went away
	socket.destroy(Object.assign(new Error('Request timeout'), { code: 'ERR_HTTP_REQUEST_TIMEOUT' }))
}
