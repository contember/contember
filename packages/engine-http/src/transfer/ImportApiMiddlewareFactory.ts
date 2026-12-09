import { HttpController } from '../application/index.js'
import { HttpErrorResponse } from '../common/index.js'
import { fromBuffer } from './CommandStream.js'
import { ImportError, ImportExecutor } from './ImportExecutor.js'
import { createGunzip } from 'node:zlib'
import { IncomingMessage } from 'node:http'
import { pipeline, Readable } from 'node:stream'
import { ProjectGroupResolver } from '../projectGroup/ProjectGroupResolver.js'
import { Command } from './Command.js'

export const readImportCommands = (body: Readable, isGzip: boolean): AsyncIterable<Command> => {
	// pipe() would not pass on an aborted request, and the import would wait for the rest of the body forever;
	// pipeline() destroys the gunzip with the error, which rejects the read. The callback only satisfies the API.
	return fromBuffer(isGzip ? pipeline(body, createGunzip(), () => {}) : body)
}

export type ImportResponse =
	| { status: 200; body: { ok: true } }
	| { status: 400; body: { ok: false; error: string } }
	| { status: 499 }

/** Runs the import read from the request body and maps how it ended to the response; any other failure is rethrown. */
export const runImport = async (
	req: IncomingMessage,
	isGzip: boolean,
	execute: (commands: AsyncIterable<Command>) => Promise<void>,
): Promise<ImportResponse> => {
	try {
		await execute(readImportCommands(req, isGzip))
		return { status: 200, body: { ok: true } }
	} catch (e) {
		if (req.destroyed && !req.complete) {
			// The client closed the connection mid-upload: no server error, so nginx's 499 as in the content API, and the
			// request log line is the only record; nobody reads the response.
			return { status: 499 }
		}
		if (e instanceof ImportError) {
			return { status: 400, body: { ok: false, error: e.message } }
		}
		throw e
	}
}

export class ImportApiMiddlewareFactory {
	constructor(
		private readonly projectGroupResolver: ProjectGroupResolver,
		private readonly importExecutor: ImportExecutor,
	) {
	}

	create(): HttpController {
		return async ctx => {
			const { projectGroup, authResult, koa } = ctx
			const { request, response } = koa
			if (!authResult) {
				return new HttpErrorResponse(401, 'Authentication required')
			}

			if (request.headers['content-type'] !== 'application/x-ndjson') {
				throw new HttpErrorResponse(400, `Unsupported content type`)
			}

			if (request.headers['content-encoding'] !== undefined && request.headers['content-encoding'] !== 'gzip') {
				throw new HttpErrorResponse(415, `Unsupported content encoding`)
			}

			response.headers['Content-Type'] = 'application/json'

			const isGzip = request.headers['content-encoding'] === 'gzip'
			const result = await runImport(request.req, isGzip, commands => this.importExecutor.import(projectGroup, authResult, commands))
			response.status = result.status
			if (result.status !== 499) {
				response.body = result.body
			}
		}
	}
}
