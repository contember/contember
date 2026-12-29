import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import { join, resolve } from 'node:path'

const packagesDir = resolve(import.meta.dir, '../../../..')
const testBuiltCli = process.env.CONTEMBER_TEST_BUILT_CLI === '1'

const run = async (command: string[], cwd: string) => {
	const proc = Bun.spawn(command, {
		cwd,
		env: { ...process.env, CONTEMBER_SKIP_VERSION_CHECK: '1', NO_COLOR: '1' },
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
	})
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	])
	return { stdout, stderr, exitCode }
}

const runOrThrow = async (command: string[], cwd: string): Promise<string> => {
	const { stdout, stderr, exitCode } = await run(command, cwd)
	if (exitCode !== 0) {
		throw new Error(`${command.join(' ')} exited with ${exitCode}\n${stdout}\n${stderr}`)
	}
	return stdout
}

/** The CLI and every workspace package it depends on; the unreleased versions are not on the registry. */
const collectWorkspacePackages = (name: string, collected = new Set<string>()): Set<string> => {
	if (!collected.has(name)) {
		collected.add(name)
		const packageJson: { dependencies?: Record<string, string> } = JSON.parse(fs.readFileSync(join(packagesDir, name, 'package.json'), 'utf8'))
		for (const [dependency, version] of Object.entries(packageJson.dependencies ?? {})) {
			if (version.startsWith('workspace:')) {
				collectWorkspacePackages(dependency.replace('@contember/', ''), collected)
			}
		}
	}
	return collected
}

describe.skipIf(!testBuiltCli)('the packed CLI installed by npm runs under Node', () => {
	let directory: string
	let project: string
	const runCli = (entrypoint: 'run.js' | 'run.cjs', ...args: string[]) =>
		run(['node', join(project, 'node_modules/@contember/cli/dist/production', entrypoint), ...args], project)

	beforeAll(async () => {
		directory = fs.mkdtempSync(join(os.tmpdir(), 'contember-cli-package-'))
		project = join(directory, 'project')
		const tarballs = await Promise.all(
			Array.from(collectWorkspacePackages('cli')).map(async name => {
				if (!fs.existsSync(join(packagesDir, name, 'dist/production'))) {
					throw new Error(`Package ${name} is not built`)
				}
				return (await runOrThrow(['bun', 'pm', 'pack', '--quiet', '--destination', directory], join(packagesDir, name))).trim()
			}),
		)

		fs.mkdirSync(join(project, 'api/migrations'), { recursive: true })
		fs.writeFileSync(join(project, 'package.json'), '{}')
		fs.writeFileSync(
			join(project, 'api/index.ts'),
			`import { createSchema } from '@contember/schema-definition'
			import * as model from './model'
			export default createSchema(model)`,
		)
		// a Node built-in stays a \`require\` call in the bundled schema
		fs.writeFileSync(
			join(project, 'api/model.ts'),
			`import { c } from '@contember/schema-definition'
			import { basename } from 'node:path'
			export class Article {
				title = c.stringColumn().default(basename('/articles/untitled'))
			}`,
		)
		await runOrThrow(['npm', 'install', '--no-audit', '--no-fund', '--no-package-lock', ...tarballs], project)
	}, 120_000)

	afterAll(() => {
		fs.rmSync(directory, { recursive: true, force: true })
	})

	test('it starts without packages it does not declare', async () => {
		expect(fs.existsSync(join(project, 'node_modules/react'))).toBe(false)
		const result = await run([join(project, 'node_modules/.bin/contember'), 'version'], project)
		expect(result.stderr).toBe('')
		expect(result.exitCode).toBe(0)
	}, 30_000)

	test.each(['run.js', 'run.cjs'] as const)('%s loads the schema definition of the project', async entrypoint => {
		const result = await runCli(entrypoint, 'project', 'print-schema', '--format', 'schema')
		expect(result.stderr).toBe('')
		expect(result.exitCode).toBe(0)
		expect(JSON.parse(result.stdout).model.entities.Article.fields.title.default).toBe('untitled')
	}, 30_000)

	test('a migration is created and the project validates', async () => {
		const diff = await runCli('run.js', 'migrations', 'diff', 'init', '--yes')
		expect(diff.stderr).not.toContain('require is not defined')
		expect(diff.exitCode).toBe(0)
		expect(fs.readdirSync(join(project, 'api/migrations')).some(it => it.endsWith('-init.json'))).toBe(true)

		const validate = await runCli('run.js', 'project', 'validate')
		expect(validate.stderr).toContain('Project schema is valid')
		expect(validate.exitCode).toBe(0)
	}, 30_000)

	test('the generated project documentation contains its styles', async () => {
		const result = await runCli('run.js', 'project', 'generate-doc', '--output', 'doc.html')
		expect(result.stderr).not.toContain('ENOENT')
		expect(result.exitCode).toBe(0)

		const html = fs.readFileSync(join(project, 'doc.html'), 'utf8')
		expect(html).toContain('Article')
		const styles = html.slice(html.indexOf('<style>'), html.indexOf('</style>'))
		expect(styles).toContain('.font-bold {')
	}, 30_000)
})
