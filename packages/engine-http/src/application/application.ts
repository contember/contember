import { pathToRegexp } from 'path-to-regexp'
import { KoaContext, KoaMiddleware } from './types.js'
import { AuthResult, HttpErrorResponse, HttpResponse } from '../common/index.js'
import Koa from 'koa'
import * as http from 'node:http'
import { IncomingMessage, Server, ServerResponse } from 'node:http'
import { WebSocket, WebSocketServer } from 'ws'
import { FingerCrossedLoggerHandler, Logger } from '@contember/logger'
import { ServerConfig } from '../config/config.js'
import { createCompressionMiddleware } from './compression.js'
import { createCorsMiddleware } from './cors.js'
import { createRequestBodyMiddleware, defaultJsonBodyLimit } from './requestBody.js'
import stream, { Duplex, Readable } from 'node:stream'
import { ProjectGroupResolver } from '../projectGroup/ProjectGroupResolver.js'
import { ProjectGroupContainer } from '../projectGroup/ProjectGroupContainer.js'
import { URL } from 'node:url'
import { cpuUsage, memoryUsage } from 'node:process'
import { performance } from 'node:perf_hooks'
import { getClientIP } from '../utils/remoteAddress.js'
import { isForceHttpOkRequested, shouldForceHttpOk } from './forceHttpOk.js'
import { INVALID_TRACE_ID, noopTracer, Span, SpanContext, Tracer, withSpanContext } from '@contember/telemetry'
import { AcceptIncomingTraceMode, resolveIncomingSpanContext } from '../telemetry/incomingTrace.js'
import { maskRequestBody, maskRequestUri } from './requestBodyMasking.js'
import { isForcePrimaryRequested } from './forcePrimary.js'
import { defaultRequestTimeoutMs, headersTimeoutMs, RequestTimeout } from './requestTimeout.js'

const websocketCloseTimeoutMs = 5_000

const clientDisconnectCodes: ReadonlySet<string> = new Set(['ECONNRESET', 'ECONNABORTED', 'EPIPE'])

/**
 * The code of an error from a client that dropped the connection or sent bytes the HTTP parser rejects (llhttp's
 * `HPE_*` codes, e.g. a body cut short); `undefined` for any other error.
 */
const getClientConnectionErrorCode = (error: unknown, request: IncomingMessage | undefined): string | undefined => {
	if (!(error instanceof Error) || !('code' in error) || typeof error.code !== 'string') {
		return undefined
	}
	const isConnectionCode = error.code.startsWith('HPE_') || clientDisconnectCodes.has(error.code)
	// outgoing requests fail with the same codes; only those of a client whose socket is gone are the client's
	return isConnectionCode && request?.socket.destroyed === true ? error.code : undefined
}

/** Koa's default handler skips these as well: an HTTP error meant for the client, already sent as the response. */
const isClientHttpError = (error: unknown): boolean =>
	error instanceof Error && (('status' in error && error.status === 404) || ('expose' in error && error.expose === true))

type Route<C> = { match: RequestMatcher; controller: C; module: string; mask: string; carriesCredentials: boolean }

export type RouteOptions = {
	/** The route receives engine credentials (passwords, OTP codes, tokens), so its body and URI are masked in logs. */
	readonly carriesCredentials?: boolean
}
export class Application {
	private middlewares: KoaMiddleware<any>[] = []

	private routes: Route<HttpController>[] = []
	private internalRoutes: Route<InternalHttpController>[] = []
	private websocketRoutes: Route<WebSocketController>[] = []

	private suppressAccessLog: boolean | RegExp
	private trustedProxies: readonly string[] | undefined
	private forceHttpOkEnabled: boolean
	private forcePrimaryHeaderEnabled: boolean
	private acceptIncomingTrace: AcceptIncomingTraceMode
	private traceIdResponseHeader: boolean
	private requestTimeout: RequestTimeout

	constructor(
		private readonly projectGroupResolver: ProjectGroupResolver,
		private readonly serverConfig: ServerConfig,
		private readonly debugMode: boolean,
		private readonly version: string | undefined,
		private readonly logger: Logger,
		private readonly tracer: Tracer = noopTracer,
		requestTimeoutMs: number = defaultRequestTimeoutMs,
	) {
		const suppressAccessLogRaw = serverConfig.http?.suppressAccessLog
		this.suppressAccessLog = suppressAccessLogRaw === true ? true : suppressAccessLogRaw ? new RegExp(suppressAccessLogRaw) : false
		this.trustedProxies = serverConfig.http?.trustedProxies
		this.forceHttpOkEnabled = serverConfig.http?.responseStatusHeader ?? true
		this.forcePrimaryHeaderEnabled = serverConfig.contentApi?.forcePrimaryHeader ?? false
		this.acceptIncomingTrace = serverConfig.telemetry?.traces?.acceptIncoming ?? 'trusted-proxies'
		this.traceIdResponseHeader = serverConfig.telemetry?.traces?.traceIdResponseHeader ?? false
		this.requestTimeout = new RequestTimeout(requestTimeoutMs)
	}

	addMiddleware(middleware: KoaMiddleware<any>) {
		this.middlewares.push(middleware)
	}

	public addRoute(module: string, mask: string, controller: HttpController, options: RouteOptions = {}): void {
		this.routes.push({
			module,
			controller,
			mask,
			match: createRequestMatcher(mask),
			carriesCredentials: options.carriesCredentials ?? false,
		})
	}

	public addInternalRoute(module: string, mask: string, controller: InternalHttpController): void {
		this.internalRoutes.push({
			module,
			controller,
			mask,
			match: createRequestMatcher(mask),
			carriesCredentials: false,
		})
	}

	public addWebsocketRoute(module: string, mask: string, controller: WebSocketController): void {
		this.websocketRoutes.push({
			module,
			controller,
			mask,
			match: createRequestMatcher(mask),
			carriesCredentials: false,
		})
	}

	async listen(): Promise<RunningApplication> {
		const koa = new Koa()
		// replaces Koa's default handler, which prints the stack of every error to stderr
		koa.on('error', (error: unknown, ctx: { req: IncomingMessage } | undefined) => this.logKoaError(error, ctx?.req))
		const wss = new WebSocketServer({ noServer: true })
		let closing = false
		koa.use(async (ctx, next) => {
			if (closing) {
				ctx.status = 503
				ctx.set('Connection', 'close')
				return
			}
			await next()
		})
		for (const middleware of this.middlewares) {
			koa.use(middleware)
		}
		koa.use(createCompressionMiddleware())
		koa.use(createRequestBodyMiddleware(this.serverConfig.http?.requestBodySize ?? defaultJsonBodyLimit))
		koa.use(createCorsMiddleware({ exposeHeaders: ['X-Contember-Mutation'] }))
		const versionMatch = this.version?.match(/^(0\.\d+|\d+)/)
		const versionSimplified = versionMatch?.[1] ?? 'unknown'
		koa.use(async ctx => {
			ctx.response.set('X-Powered-By', `Contember ${versionSimplified}` + (this.debugMode ? '-dev' : ''))
			await this.handleHttpRequest(ctx)
		})

		const activeHttpRequests = new Set<Promise<void>>()
		const handleHttpRequest = koa.callback()
		// Node's request limit applies to the whole server; RequestTimeout applies it per request, so a controller can lift it.
		const server = http.createServer({ requestTimeout: 0, headersTimeout: headersTimeoutMs }, (request, response) => {
			this.requestTimeout.start(request, response)
			if (closing) {
				handleHttpRequest(request, response)
				return
			}
			let resolveRequest = () => {}
			const completed = new Promise<void>(resolve => {
				resolveRequest = resolve
			})
			activeHttpRequests.add(completed)
			const complete = () => {
				response.off('finish', complete)
				response.off('close', complete)
				activeHttpRequests.delete(completed)
				resolveRequest()
			}
			response.once('finish', complete)
			response.once('close', complete)
			handleHttpRequest(request, response)
		})
		const abortController = new AbortController()

		const wsRequests = new Set<Promise<void>>()
		server.on('upgrade', (req, socket, head) => {
			if (closing) {
				socket.on('error', e => this.logger.info('Websocket connection error', { error: e }))
				this.sendRawHttpResponse(socket, new HttpErrorResponse(503, 'Server is shutting down'))
				return
			}
			const request = this.handleWebsocketRequest(wss, abortController.signal, req, socket, head).finally(() => {
				socket.destroy()
				wsRequests.delete(request)
			})
			wsRequests.add(request)
		})
		await new Promise<void>(resolve => {
			server.listen(this.serverConfig.port, () => resolve())
		})

		return {
			server,
			close: async () => {
				closing = true
				abortController.abort()
				await Promise.all([...wsRequests, ...activeHttpRequests])
				if (process.versions.bun !== undefined) {
					// Bun does not finish server.close() after a WebSocket upgrade unless all connections are closed first.
					server.closeAllConnections()
				} else {
					server.closeIdleConnections()
				}
				if (server.listening) {
					await new Promise<void>(resolve =>
						server.close(error => {
							if (error) {
								this.logger.error(error)
							}
							resolve()
						})
					)
				}
			},
		}
	}

	private async handleWebsocketRequest(
		wss: WebSocketServer,
		abortSignal: AbortSignal,
		req: IncomingMessage,
		socket: stream.Duplex,
		head: Buffer,
	): Promise<void> {
		let requestLogger = this.logger
		const { timer, send: sendTimer } = this.createTimer()
		socket.on('error', e => {
			requestLogger.info('Websocket connection error', { error: e })
		})
		const clientIp = getClientIP(req, this.trustedProxies)
		try {
			const url = new URL(req.url ?? '/', `http://${req.headers.host}`)
			const matchedRequest = this.matchRequest(this.websocketRoutes, url)
			if (!matchedRequest) {
				throw new HttpErrorResponse(404, 'Route not found')
			}
			const established = await this.withIncomingTrace(req, async () => {
				const span = this.tracer.startSpan(`WS ${matchedRequest.mask}`, {
					kind: 'server',
					attributes: {
						'http.request.method': req.method ?? 'GET',
						'url.path': url.pathname,
						'contember.module': matchedRequest.module,
					},
				})
				return await this.tracer.withSpan(span, async () => {
					const pendingWork: Promise<void>[] = []
					try {
						requestLogger = this.createRequestLogger(req, undefined, false, matchedRequest.module, clientIp, span.context)
						const groupContainer = await this.projectGroupResolver.resolveContainer({ request: req })
						requestLogger = requestLogger.child({ projectGroup: groupContainer.slug, project: matchedRequest.params.projectSlug })
						span.setAttribute('contember.project_group', groupContainer.slug ?? 'unknown')
						if (matchedRequest.params.projectSlug !== undefined) {
							span.setAttribute('contember.project', matchedRequest.params.projectSlug)
						}

						const forcePrimary = isForcePrimaryRequested(req, this.forcePrimaryHeaderEnabled)
						const authResult = await groupContainer.authenticator.authenticate({ request: req, timer, clientIp, forcePrimary })
						requestLogger.debug('User authenticated', { authResult })
						requestLogger = requestLogger.child({ user: authResult?.identityId })
						if (authResult) {
							span.setAttribute('contember.identity_id', authResult.identityId)
						}

						if (abortSignal.aborted) {
							throw new HttpErrorResponse(503, 'Server is shutting down')
						}
						// ws calls back synchronously, or never when it refuses the handshake
						const ws = await new Promise<WebSocket | null>(resolve => {
							wss.handleUpgrade(req, socket, head, ws => resolve(ws))
							resolve(null)
						})
						if (ws === null) {
							return undefined
						}
						const establishedAt = performance.now()
						const closed = new Promise<void>(resolve => ws.once('close', () => resolve()))
						ws.on('error', e => {
							requestLogger.error(e, {
								websocketOpenMs: performance.now() - establishedAt,
							})
						})
						span.setAttribute('http.response.status_code', 101)
						if (abortSignal.aborted) {
							await this.closeWebsocket(ws)
							return undefined
						}
						const context: WebSocketContext = {
							ws,
							abortSignal,
							logger: requestLogger,
							timer,
							tracer: this.tracer,
							url,
							request: req,
							clientIp: authResult?.clientIp ?? clientIp,
							authResult,
							forcePrimary,
							params: matchedRequest.params,
							projectGroup: groupContainer,
							waitUntil: promise => pendingWork.push(promise),
						}
						await matchedRequest.controller(context)
						if (abortSignal.aborted && ws.readyState === WebSocket.OPEN) {
							ws.close(1012)
						}
						return { closed, pendingWork, establishedAt }
					} catch (error) {
						const response = error instanceof HttpResponse ? error : new HttpErrorResponse(500, 'Internal server error')
						span.setAttribute('http.response.status_code', response.code)
						if (response.code >= 500) {
							span.setStatus('error')
						}
						if (!(error instanceof HttpResponse)) {
							span.recordException(error)
							requestLogger.error(error)
						}
						this.sendRawHttpResponse(socket, response)
						requestLogger.debug('Websocket connection failed')
						return undefined
					} finally {
						span.end()
					}
				})
			})
			if (established === undefined) {
				return
			}
			const { closed, pendingWork, establishedAt } = established
			requestLogger.debug('Websocket connection established')

			await closed
			await Promise.allSettled(pendingWork)
			requestLogger.debug('Websocket connection closed', {
				websocketOpenMs: performance.now() - establishedAt,
			})
		} catch (e) {
			if (e instanceof HttpResponse) {
				this.sendRawHttpResponse(socket, e)
			} else {
				this.sendRawHttpResponse(socket, new HttpErrorResponse(500, 'Internal server error'))
				requestLogger.error(e)
			}
			requestLogger.debug('Websocket connection failed')
		} finally {
			sendTimer({
				req,
				requestDebugMode: false,
				logger: requestLogger,
			})
		}
	}

	private async handleHttpRequest(ctx: KoaContext<{ module?: string; projectGroup?: string; project?: string }>) {
		const matchedRequest = this.matchRequest(this.routes, ctx.request.URL)
		if (!matchedRequest) {
			const internalMatchedRequest = this.matchRequest(this.internalRoutes, ctx.request.URL)
			if (internalMatchedRequest) {
				return await this.handleInternalRequest(internalMatchedRequest, ctx)
			}
			return await this.processHttpRequest(ctx, null)
		}
		return await this.withIncomingTrace(ctx.req, async () => {
			const span = this.tracer.startSpan(`HTTP ${ctx.request.method} ${matchedRequest.mask}`, {
				kind: 'server',
				attributes: {
					'http.request.method': ctx.request.method,
					'url.path': ctx.request.URL.pathname,
					'contember.module': matchedRequest.module,
				},
			})
			if (span.context.traceId === INVALID_TRACE_ID) {
				return await this.processHttpRequest(ctx, matchedRequest, span)
			}
			const endSpan = () => {
				ctx.res.off('finish', endSpan)
				ctx.res.off('close', closeSpan)
				span.end()
			}
			const closeSpan = () => {
				if (!ctx.res.writableFinished) {
					span.setStatus('error', 'Response closed before completion')
				}
				endSpan()
			}
			ctx.res.once('finish', endSpan)
			ctx.res.once('close', closeSpan)
			try {
				return await this.tracer.withSpan(span, () => this.processHttpRequest(ctx, matchedRequest, span))
			} catch (error) {
				span.recordException(error)
				span.setStatus('error')
				endSpan()
				throw error
			} finally {
				if (ctx.res.writableFinished) {
					endSpan()
				}
			}
		})
	}

	private async processHttpRequest(
		ctx: KoaContext<{ module?: string; projectGroup?: string; project?: string }>,
		matchedRequest: MatchedRequest<HttpController> | null,
		span?: Span,
	) {
		let httpContext: HttpContext | null = null
		const clientIp = getClientIP(ctx.req, this.trustedProxies)
		const carriesCredentials = matchedRequest?.carriesCredentials ?? false
		const loggedBody = maskRequestBody(ctx.request.body, carriesCredentials)
		let requestLogger = this.createRequestLogger(ctx.req, loggedBody, carriesCredentials, matchedRequest?.module, clientIp, span?.context)
		const { timer, send: sendTimer } = this.createTimer()

		try {
			if (!matchedRequest) {
				return this.sendHttpResponse(ctx, new HttpErrorResponse(404, 'Route not found'))
			}
			requestLogger.debug('Request processing started', {
				body: loggedBody,
				query: maskRequestBody(ctx.request.query, carriesCredentials),
			})

			// todo: solve without koa context (required by prom metrics)
			ctx.state.module = matchedRequest.module

			const groupContainer = await this.projectGroupResolver.resolveContainer({ request: ctx.req })
			requestLogger = requestLogger.child({
				projectGroup: groupContainer.slug,
				project: matchedRequest.params.projectSlug,
			})
			ctx.state.projectGroup = groupContainer.slug
			ctx.state.project = matchedRequest.params.projectSlug
			span?.setAttribute('contember.project_group', groupContainer.slug ?? 'unknown')
			if (matchedRequest.params.projectSlug !== undefined) {
				span?.setAttribute('contember.project', matchedRequest.params.projectSlug)
			}

			const forcePrimary = isForcePrimaryRequested(ctx.req, this.forcePrimaryHeaderEnabled)
			const authResult = await groupContainer.authenticator.authenticate({ request: ctx.req, timer, clientIp, forcePrimary })
			requestLogger.debug('User authenticated', { authResult })
			requestLogger = requestLogger.child({
				user: authResult?.identityId,
			})
			if (authResult) {
				span?.setAttribute('contember.identity_id', authResult.identityId)
			}

			const effectiveClientIp = authResult?.clientIp ?? clientIp

			const response = await requestLogger.scope(async logger => {
				httpContext = {
					koa: ctx,
					body: ctx.request.body,
					url: ctx.request.URL,
					clientIp: effectiveClientIp,
					logger,
					timer,
					tracer: this.tracer,
					request: ctx.req,
					response: ctx.res,
					requestDebugMode: false,
					authResult,
					forcePrimary,
					params: matchedRequest.params,
					projectGroup: groupContainer,
					liftRequestTimeout: () => this.requestTimeout.lift(ctx.req),
				}
				return await matchedRequest.controller(httpContext)
			})
			if (response) {
				this.sendHttpResponse(ctx, response)
			}
		} catch (e) {
			if (e instanceof HttpResponse) {
				this.sendHttpResponse(ctx, e)
			} else {
				this.sendHttpResponse(ctx, new HttpErrorResponse(500, 'Internal server error'))
				span?.recordException(e)
				span?.setStatus('error')
				requestLogger.error(e)
			}
		} finally {
			const responseStatus = ctx.status
			if (responseStatus >= 500) {
				span?.setStatus('error')
			}
			this.maybeForceHttpOk(ctx, matchedRequest?.module)
			const requestDebugMode = (httpContext as HttpContext | null)?.requestDebugMode ?? false
			span?.setAttribute('http.response.status_code', ctx.status)
			this.sendTraceIdHeader(ctx, span, requestDebugMode)
			if (span !== undefined && span.context.traceId !== INVALID_TRACE_ID && ctx.response.body instanceof Readable) {
				const contentLength = ctx.response.get('Content-Length')
				ctx.body = createTracedReadable(ctx.response.body, this.tracer, span)
				if (contentLength !== '') {
					ctx.set('Content-Length', contentLength)
				}
			}
			sendTimer({
				req: ctx.req,
				response: ctx.res,
				body: ctx.response.body,
				requestDebugMode,
				logger: requestLogger,
			})
			requestLogger.debug('Request processing finished')
		}
	}

	private withIncomingTrace<T>(request: IncomingMessage, cb: () => T): T {
		const incoming = resolveIncomingSpanContext(request, { mode: this.acceptIncomingTrace, trustedProxies: this.trustedProxies ?? [] })
		return incoming === undefined ? cb() : withSpanContext(incoming, cb)
	}

	private sendTraceIdHeader(ctx: KoaContext<{}>, span: Span | undefined, requestDebugMode: boolean): void {
		if (span === undefined || ctx.res.headersSent || span.context.traceId === INVALID_TRACE_ID) {
			return
		}
		if (!this.traceIdResponseHeader && !this.debugMode && !requestDebugMode) {
			return
		}
		ctx.set('x-contember-trace-id', span.context.traceId)
	}

	private async handleInternalRequest(matchedRequest: MatchedRequest<InternalHttpController>, ctx: KoaContext<{ module?: string }>) {
		try {
			const response = await this.logger.scope(async logger => {
				return await matchedRequest.controller({
					koa: ctx,
					clientIp: getClientIP(ctx.req, this.trustedProxies),
					body: ctx.request.body,
					url: ctx.request.URL,
					logger,
					request: ctx.req,
					response: ctx.res,
					params: matchedRequest.params,
				})
			})
			if (response) {
				this.sendHttpResponse(ctx, response)
			}
		} catch (e) {
			if (e instanceof HttpResponse) {
				this.sendHttpResponse(ctx, e)
			} else {
				this.sendHttpResponse(ctx, new HttpErrorResponse(500, 'Internal server error'))
				this.logger.error(e)
			}
		}
	}

	/**
	 * When the X-Contember-Force-Ok header is present (and the capability is enabled in config),
	 * coerce the HTTP status of a GraphQL API response (content/tenant/system) to 200, keeping the
	 * error information in the JSON body. Scoped to those modules so non-JSON / non-GraphQL responses
	 * are not mislabeled. Default behavior (real status codes) is preserved when the header is absent.
	 */
	private maybeForceHttpOk(ctx: KoaContext<{}>, module: string | undefined) {
		const coerce = shouldForceHttpOk({
			enabled: this.forceHttpOkEnabled,
			status: ctx.status,
			module,
			hasBody: ctx.body !== undefined && ctx.body !== null,
			headerRequested: isForceHttpOkRequested(ctx.req),
		})
		if (!coerce) {
			return
		}
		ctx.set('X-Contember-Original-Status', String(ctx.status))
		ctx.status = 200
	}

	private sendHttpResponse(ctx: KoaContext<{}>, response: HttpResponse) {
		if (response.contentType) {
			ctx.set('Content-type', response.contentType)
		}
		for (const [name, value] of Object.entries(response.headers ?? {})) {
			ctx.set(name, value)
		}
		ctx.status = response.code
		if (response.body !== undefined) {
			ctx.body = response.body
		}
	}

	private async closeWebsocket(ws: WebSocket): Promise<void> {
		if (ws.readyState === WebSocket.CLOSED) {
			return
		}
		ws.close(1012) // Service Restart
		await new Promise<void>(resolve => {
			// ws only gives up on the close handshake after 30 s, which outlives a typical shutdown grace period
			const timeout = setTimeout(() => {
				ws.terminate()
				resolve()
			}, websocketCloseTimeoutMs)
			ws.once('close', () => {
				clearTimeout(timeout)
				resolve()
			})
		})
	}

	private sendRawHttpResponse(socket: Duplex, response: HttpResponse) {
		const headers: Record<string, string> = {
			...response.headers,
			'Connection': 'close',
			'Content-Type': response.contentType ?? 'text/plain',
			'Content-Length': String(response.body?.length ?? 0),
		}

		socket.once('finish', socket.destroy)

		socket.end(
			`HTTP/1.1 ${response.code} ${http.STATUS_CODES[response.code]}\r\n`
				+ Object.keys(headers)
					.map(h => `${h}: ${headers[h]}`)
					.join('\r\n')
				+ '\r\n\r\n'
				+ (response.body ?? ''),
		)
	}

	private logKoaError(error: unknown, request: IncomingMessage | undefined): void {
		if (isClientHttpError(error)) {
			return
		}
		// the route is not known here, so the query is masked as if it carried credentials
		const requestAttributes = { method: request?.method, uri: maskRequestUri(request?.url, true) }
		const clientErrorCode = getClientConnectionErrorCode(error, request)
		if (clientErrorCode !== undefined) {
			// the code says it all; the stack only shows Node's HTTP internals
			this.logger.debug('Client closed the connection or sent a malformed request', { ...requestAttributes, code: clientErrorCode })
			return
		}
		this.logger.error(error, requestAttributes)
	}

	/** `loggedBody` must already be masked (`maskRequestBody`): it reaches logs and error reports. */
	private createRequestLogger(
		request: IncomingMessage,
		loggedBody: unknown,
		carriesCredentials: boolean,
		module?: string,
		remoteAddress?: string,
		spanContext?: SpanContext,
	): Logger {
		const traceAttributes = spanContext === undefined || spanContext.traceId === INVALID_TRACE_ID
			? {}
			: { traceId: spanContext.traceId, spanId: spanContext.spanId }
		return this.logger.child({
			method: request.method,
			uri: maskRequestUri(request.url, carriesCredentials),
			requestId: Math.random().toString().substring(2),
			module,
			remoteAddress,
			...traceAttributes,
			[LoggerRequestBody]: loggedBody,
		}, {
			handler: FingerCrossedLoggerHandler.factory(),
		})
	}

	private createTimer() {
		const times: EventTime[] = []
		const globalStart = performance.now()
		const cpuUsageStart = cpuUsage()
		const memoryUsageStart = memoryUsage()
		const timer = createEventTimer(this.tracer, times, globalStart)

		const send = (ctx: { req: IncomingMessage; response?: ServerResponse; body?: unknown; requestDebugMode: boolean; logger: Logger }) => {
			if (ctx.response && !ctx.response.headersSent && (ctx.requestDebugMode || this.debugMode) && times.length) {
				ctx.response.setHeader('server-timing', times.map(it => `${it.label};desc="${it.label} T+${it.start}";dur=${it.duration ?? -1}`).join(', '))
			}

			const emit = () => {
				const total = performance.now() - globalStart
				const timeLabel = total > 500 ? 'TIME_SLOW' : 'TIME_OK'
				const shouldSuppress = this.suppressAccessLog === true || !ctx.req.url
					|| (this.suppressAccessLog !== false && this.suppressAccessLog.test(ctx.req.url))

				const cpuUsageEnd = cpuUsage()
				const memoryUsageEnd = memoryUsage()

				const cpuUsageDiffMs = (cpuUsageEnd.user - cpuUsageStart.user) / 1000
				const memoryUsageDiff = memoryUsageEnd.heapUsed - memoryUsageStart.heapUsed
				const level = shouldSuppress ? 'debug' : 'info'
				ctx.logger.log(level, !ctx.response ? 'Connection established' : ctx.response.statusCode < 400 ? `Request successful` : 'Request failed', {
					status: ctx.response?.statusCode,
					timeLabel: timeLabel,
					totalTimeMs: Math.round(total),
					events: times,
					cpuUsageDiffMs,
					memoryUsageDiff,
					responseBodySize: ctx.body && typeof ctx.body === 'string' ? ctx.body.length : undefined,
				})
			}

			if (ctx.body instanceof Readable) {
				const body = ctx.body
				const streamTimer = timer('Stream', () => {
					return new Promise(resolve => {
						body.addListener('close', () => {
							resolve(null)
						})
					})
				})

				streamTimer.then(emit).catch(emit)
			} else {
				emit()
			}
		}
		return { timer, send }
	}

	private matchRequest<C>(routes: Route<C>[], url: URL): MatchedRequest<C> | null {
		for (const route of routes) {
			const params = route.match({ url })
			if (params !== null) {
				return { params, controller: route.controller, module: route.module, mask: route.mask, carriesCredentials: route.carriesCredentials }
			}
		}
		return null
	}
}

export type EventTime = { label: string; start: number; duration?: number }

export const createEventTimer = (tracer: Tracer, times: EventTime[], globalStart: number): Timer => (name, cb) => {
	const start = performance.now()
	const time: EventTime = { label: name, start: Math.round(start - globalStart) }
	times.push(time)
	const res = tracer.span(name, () => cb())

	if (res instanceof Promise) {
		;(async () => {
			try {
				await res
			} catch {
			} finally {
				time.duration = Math.round(performance.now() - start)
			}
		})()
	}
	return res
}

const createTracedReadable = (body: Readable, tracer: Tracer, span: Span): Readable => {
	const iterator = body[Symbol.asyncIterator]()
	return Readable.from((async function*() {
		let completed = false
		try {
			while (true) {
				const next = await tracer.withSpan(span, () => iterator.next())
				if (next.done) {
					completed = true
					return
				}
				yield next.value
			}
		} finally {
			if (!completed && iterator.return !== undefined) {
				await tracer.withSpan(span, () => iterator.return?.())
			}
		}
	})())
}

/** @deprecated use `tracer` from the request context instead */
export type Timer = <T>(event: string, cb: () => T) => T

export type MatchedRequest<C> = { params: Params; controller: C; module: string; mask: string; carriesCredentials: boolean }

export type BaseRequestContext = {
	logger: Logger
	request: IncomingMessage
	url: URL
	params: Params
	clientIp: string
}

export type ApplicationContext =
	& BaseRequestContext
	& {
		projectGroup: ProjectGroupContainer
		authResult: AuthResult | null
		/** The client sent X-Contember-Force-Primary and `contentApi.forcePrimaryHeader` allows it: look up the API key and the project on the tenant primary. */
		forcePrimary: boolean
		timer: Timer
		tracer: Tracer
	}

export type BaseHttpRequestContext = {
	koa: KoaContext<{}>
	body: unknown
	response: ServerResponse
}

export type HttpContext =
	& ApplicationContext
	& BaseHttpRequestContext
	& {
		requestDebugMode: boolean
		/** Lets the request take as long as it needs to send its body, for a controller that reads it while it works (an import). */
		liftRequestTimeout(): void
	}

export type InternalHttpContext =
	& BaseRequestContext
	& BaseHttpRequestContext

export type WebSocketContext =
	& ApplicationContext
	& {
		ws: WebSocket
		abortSignal: AbortSignal
		waitUntil(promise: Promise<void>): void
	}

export type HttpControllerResponse = Promise<HttpErrorResponse | undefined | void> | HttpErrorResponse | undefined | void
export type HttpController = (context: HttpContext) => HttpControllerResponse
export type InternalHttpController = (context: InternalHttpContext) => HttpControllerResponse

export type WebSocketController = (context: WebSocketContext) => void

type Params = { [param: string]: string }

type RequestMatcher = (args: { url: URL }) => Params | null
const createRequestMatcher = (
	mask: string,
): RequestMatcher => {
	const { regexp, keys } = pathToRegexp(mask)

	const match = function(url: string): Params | null {
		const match = regexp.exec(url)
		if (match) {
			return match.slice(1).reduce((acc, value, i) => ({ ...acc, [keys[i].name]: value }), {})
		}
		return null
	}

	return request => {
		return match(request.url.pathname)
	}
}

export const LoggerRequestBody = Symbol('RequestBody')

export interface RunningApplication {
	close(): Promise<void>
	readonly server: Server
}
