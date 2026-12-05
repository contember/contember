import { afterEach, describe, expect, test } from 'bun:test'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { CliError } from '../../../src/application/CliError.js'
import { CommandRunner } from '../../../src/npm/CommandRunner.js'
import { FileSystem } from '../../../src/npm/FileSystem.js'
import { Pnpm } from '../../../src/npm/packageManagers/Pnpm.js'

const tempDirs: string[] = []

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

/** Real files on disk; directory listing is stubbed so the test sees exactly which patterns Pnpm passes on. */
const createWorkspace = async (files: Record<string, string>, directories: string[] = []) => {
	const dir = await mkdtemp(join(tmpdir(), 'cli-common-pnpm-'))
	tempDirs.push(dir)
	for (const [path, content] of Object.entries(files)) {
		await mkdir(dirname(join(dir, path)), { recursive: true })
		await writeFile(join(dir, path), content)
	}
	const listed: string[][] = []
	const fs: FileSystem = {
		readFile,
		pathExists: path => access(path).then(() => true, () => false),
		listDirectories: async (_dir, patterns) => {
			listed.push(patterns)
			return patterns.length === 0 ? [] : directories
		},
	}
	const readWorkspacePackages = () => new Pnpm(fs, new CommandRunner()).readWorkspacePackages({ dir, packageJson: { name: 'root', version: '1.0.0' } })
	return { dir, listed, readWorkspacePackages }
}

describe('Pnpm.readWorkspacePackages', () => {
	test('reads packages from a YAML pnpm-workspace.yaml', async () => {
		const { dir, listed, readWorkspacePackages } = await createWorkspace({
			'pnpm-workspace.yaml': [
				'# workspace',
				'packages:',
				'  - "packages/*"',
				'  - apps/*',
				'  - "!**/test/**"',
				'catalog:',
				'  react: ^19.0.0',
				'',
			].join('\n'),
			'packages/a/package.json': JSON.stringify({ name: 'a', version: '1.0.0' }),
		}, ['packages/a', 'apps/b'])

		const packages = await readWorkspacePackages()

		expect(listed).toEqual([['packages/*', 'apps/*', '!**/test/**']])
		expect(packages.map(it => [it.dir, it.isRoot, it.packageJson.name])).toEqual([[join(dir, 'packages/a'), false, 'a']])
	})

	test('treats a project without pnpm-workspace.yaml as having no workspace packages', async () => {
		const { listed, readWorkspacePackages } = await createWorkspace({}, ['packages/a'])

		expect(await readWorkspacePackages()).toEqual([])
		expect(listed).toEqual([[]])
	})

	test.each([
		['an empty file', ''],
		['settings only', 'onlyBuiltDependencies:\n  - esbuild\n'],
	])('treats pnpm-workspace.yaml with %s as having no workspace packages', async (_, content) => {
		const { listed, readWorkspacePackages } = await createWorkspace({ 'pnpm-workspace.yaml': content }, ['packages/a'])

		expect(await readWorkspacePackages()).toEqual([])
		expect(listed).toEqual([[]])
	})

	test.each([
		['packages is a string', 'packages: packages/*\n', '"packages" must be a list of non-empty strings.'],
		['packages contains a non-string', 'packages:\n  - packages/*\n  - 1\n', '"packages" must be a list of non-empty strings.'],
		['packages contains an empty string', 'packages:\n  - ""\n', '"packages" must be a list of non-empty strings.'],
		['the document is a list', '- packages/*\n', 'expected a mapping.'],
		['the YAML is malformed', 'packages: [packages/*\n', ''],
	])('rejects pnpm-workspace.yaml where %s', async (_, content, message) => {
		const { dir, readWorkspacePackages } = await createWorkspace({ 'pnpm-workspace.yaml': content })

		const error = await readWorkspacePackages().then(() => null, (e: unknown) => e)

		expect(error).toBeInstanceOf(CliError)
		expect(error).toMatchObject({ code: 'INVALID_PNPM_WORKSPACE' })
		expect(String(error)).toContain(`Invalid ${join(dir, 'pnpm-workspace.yaml')}: ${message}`)
	})
})
