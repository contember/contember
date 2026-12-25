// calls.mjs <module.node | -> <process binary | -> [schema.json requests.json] [repeats]
// Runs the same requests through the native module and through the process over a unix socket: the answers have to be equal, then the calls are timed.
// Requests: [{ name, databaseSchema, roles, variables, query }]. Without files it uses the schema of the tests.
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const [module, binary, schemaFile, requestsFile, repeats = '2000'] = process.argv.slice(2)
const here = dirname(fileURLToPath(import.meta.url))
const schema = readFileSync(schemaFile || join(here, '../content-read/tests/blog.json'), 'utf8')
const article = { operation: 'list', entity: 'Article' }
const requests = requestsFile ? JSON.parse(readFileSync(requestsFile, 'utf8')) : [
	{ name: 'one field', query: { ...article, fields: [{ name: 'title' }] } },
	{
		name: 'nested',
		query: {
			...article,
			args: { filter: { not: { author: { name: { eq: 'x' } } } }, orderBy: [{ title: 'asc' }], limit: 10 },
			fields: [{ name: 'title' }, { name: 'draftNote' }, { name: 'author', fields: [{ name: 'name' }] }, { name: 'comments', args: { limit: 3 }, fields: [{ name: 'text' }] }],
		},
	},
].map(it => ({ databaseSchema: 'stage_live', roles: ['reader'], variables: { reader__me: { in: ['00000000-0000-0000-0000-000000000001'] } }, ...it }))

const failed = []
const check = (what, holds) => {
	console.log(`${holds ? 'ok  ' : 'FAIL'} ${what}`)
	if (!holds) failed.push(what)
}
const time = async (count, run) => {
	const times = []
	for (let i = 0; i < count; i++) {
		const start = performance.now()
		await run()
		times.push(performance.now() - start)
	}
	times.sort((a, b) => a - b)
	return { median: times[count >> 1], p99: times[Math.floor(count * 0.99)] }
}
const us = it => (it * 1000).toFixed(0)
const megabytes = () => process.memoryUsage().rss / 1e6
console.log(`${process.versions.bun ? `Bun ${process.versions.bun}` : `Node ${process.versions.node}`}, ${process.platform} ${process.arch}, schema ${(schema.length / 1000).toFixed(0)} kB`)

let native
if (module !== '-') {
	const { ContentRead } = createRequire(import.meta.url)(resolve(module))
	const before = megabytes()
	const start = performance.now()
	const translator = new ContentRead(schema)
	console.log(`module: schema loaded in ${(performance.now() - start).toFixed(1)} ms, ${(megabytes() - before).toFixed(1)} MB`)
	native = it => {
		const { sql, parameters, shape, later } = translator.translate(it.databaseSchema, it.roles, JSON.stringify(it.variables), JSON.stringify(it.query))
		return { sql, parameters, shape: JSON.parse(shape), later }
	}
	const refuses = run => {
		try {
			run()
			return false
		} catch (e) {
			return e instanceof Error
		}
	}
	check('module: a wrong query is an exception', refuses(() => native({ ...requests[0], query: { operation: 'list', entity: 'Nothing', fields: [] } })))
	check('module: a broken schema is an exception', refuses(() => new ContentRead('{')))
	const deep = `{"operation":"list","entity":"Article","args":{"filter":${'{"not":'.repeat(100_000)}{}${'}'.repeat(100_000)}},"fields":[]}`
	check('module: a query nested 100,000 levels is an exception', refuses(() => translator.translate('s', [], '{}', deep)))
	check('module: it goes on after them', native(requests[0]).sql.length > 0)
}

let remote, child, directory
if (binary !== '-') {
	directory = mkdtempSync(join(tmpdir(), 'content-read-'))
	const path = join(directory, 'socket')
	child = spawn(resolve(binary), [path], { stdio: 'inherit' })
	while (!existsSync(path)) await new Promise(done => setTimeout(done, 5))
	const socket = connect(path)
	const waiting = []
	let parts = []
	socket.setEncoding('utf8')
	socket.on('data', chunk => {
		const lines = chunk.split('\n')
		for (let i = 0; i < lines.length - 1; i++) {
			parts.push(lines[i])
			waiting.shift()(JSON.parse(parts.join('')))
			parts = []
		}
		parts.push(lines.at(-1))
	})
	const ask = line => new Promise(done => {
		waiting.push(done)
		socket.write(`${line}\n`)
	})
	const start = performance.now()
	await ask(`{"load":{"name":"s","schema":${JSON.stringify(JSON.parse(schema))}}}`)
	const status = `/proc/${child.pid}/status`
	const size = existsSync(status) ? /VmRSS:\s+(\d+)/.exec(readFileSync(status, 'utf8'))?.[1] : undefined
	console.log(`process: schema loaded in ${(performance.now() - start).toFixed(1)} ms, the process has ${(Number(size) / 1000).toFixed(1)} MB`)
	remote = ({ databaseSchema, roles, variables, query }) => ask(JSON.stringify({ translate: { schema: 's', databaseSchema, roles, variables, query } }))
	check('process: a broken line is an error', (await ask('{')).error !== undefined)
	check('process: it goes on after it', (await remote(requests[0])).sql?.length > 0)
}

console.log('| query | kB of SQL | module us (p99) | process us (p99) |\n|---|---|---|---|')
for (const it of requests) {
	const answer = native ? native(it) : await remote(it)
	if (native && remote) check(`${it.name}: both answer the same`, JSON.stringify(answer) === JSON.stringify(await remote(it)))
	const count = Number(repeats)
	if (native) await time(count / 4, () => native(it))
	const a = native && await time(count, () => native(it))
	if (remote) await time(count / 4, () => remote(it))
	const b = remote && await time(count, () => remote(it))
	const cell = t => t ? `${us(t.median)} (${us(t.p99)})` : ''
	console.log(`| ${it.name} | ${(answer.sql.length / 1000).toFixed(1)} | ${cell(a)} | ${cell(b)} |`)
}
child?.kill()
if (directory) rmSync(directory, { recursive: true })
process.exit(failed.length ? 1 : 0)
