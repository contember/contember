import { createServer, request } from 'node:http'
import { gzipSync } from 'node:zlib'
import { readImportCommands, runImport } from '../../../src/transfer/ImportApiMiddlewareFactory'

// Driven by importClientAbort.test.ts: uploads an import, whole or half of it and then drops the connection,
// and prints how reading the commands ended — COMPLETED, REJECTED, or HANGING when it neither ends nor fails.
// With `respond`, it prints the status the import endpoint answers instead, or THROWN for a server error.
// `stall` sends half of the body and keeps the connection open; `timeout` does the same against a server whose
// request timeout cuts it. `badline` starts the body with a line that is not JSON; `failing` imports with an
// executor that fails after a few commands.
const isGzip = process.argv[2] === 'gzip'
const upload = process.argv[3]
const printsResponse = process.argv[4] === 'respond'
const variant = process.argv[5]
const lines = Array.from({ length: 2000 }, (_, i) => JSON.stringify(['insertRow', [i, 'x'.repeat(100)]]) + '\n')
const ndjson = Buffer.from((variant === 'badline' ? 'not json\n' : '') + lines.join(''))
const body = isGzip ? gzipSync(ndjson, { level: 0 }) : ndjson

const finish = (outcome: string) => {
	process.stdout.write(`${outcome}\n`)
	process.exit(0)
}

const drain = async (commands: AsyncIterable<unknown>) => {
	for await (const _ of commands) {
	}
}

const failAfterTenCommands = async (commands: AsyncIterable<unknown>) => {
	let count = 0
	for await (const _ of commands) {
		if (++count === 10) {
			throw new Error('The database rejected the insert')
		}
	}
}

const serverOptions = upload === 'timeout' ? { requestTimeout: 1000, connectionsCheckingInterval: 200 } : {}
const server = createServer(serverOptions, async req => {
	if (printsResponse) {
		try {
			finish(String((await runImport(req, isGzip, variant === 'failing' ? failAfterTenCommands : drain)).status))
		} catch {
			finish('THROWN')
		}
		return
	}
	try {
		for await (const _ of readImportCommands(req, isGzip)) {
		}
		finish('COMPLETED')
	} catch {
		finish('REJECTED')
	}
})

server.listen(0, '127.0.0.1', () => {
	const address = server.address()
	if (address === null || typeof address === 'string') {
		throw new Error('The server does not listen on a TCP port')
	}
	const client = request({ host: '127.0.0.1', port: address.port, method: 'POST', headers: { 'Content-Length': body.length } })
	client.on('error', () => {})
	if (upload === 'complete') {
		client.end(body)
	} else {
		client.write(body.subarray(0, body.length / 2))
	}
	if (upload === 'abort') {
		setTimeout(() => client.destroy(), 100)
	}
	setTimeout(() => finish('HANGING'), 3000)
})
