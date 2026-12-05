import { FileSystem } from '../FileSystem.js'
import { join } from 'node:path'
import jsyaml from 'js-yaml'

import { PackageJson } from '../PackageJson.js'
import { PackageManager } from './PackageManager.js'
import { Package } from '../Package.js'
import { PackageManagerHelpers } from './PackageManagerHelpers.js'
import { CommandRunner } from '../CommandRunner.js'
import { CliError } from '../../application/CliError.js'

export class Pnpm implements PackageManager {
	constructor(
		private readonly fs: FileSystem,
		private readonly commandRunner: CommandRunner,
	) {
	}

	async install({ pckg, dependencies, isDev }: { pckg: Package; isDev: boolean; dependencies: Record<string, string> }): Promise<void> {
		const { output } = this.commandRunner.runCommand('pnpm', [
			'add',
			isDev ? '--save-dev' : '--save',
			pckg.isRoot ? '--ignore-workspace-root-check' : undefined,
			...PackageManagerHelpers.formatPackagesToInstall(dependencies),
		], {
			cwd: pckg.dir,
			display: 'pnpm add dependencies',
		})
		await output
	}

	async isActive({ dir, packageJson }: { dir: string; packageJson: PackageJson }): Promise<boolean> {
		return await this.fs.pathExists(join(dir, 'pnpm-lock.yaml'))
	}

	async readWorkspacePackages({ dir, packageJson }: { dir: string; packageJson: PackageJson }): Promise<Package[]> {
		return await PackageManagerHelpers.readWorkspacePackages({
			fs: this.fs,
			dir,
			workspaces: await this.readWorkspacePatterns(join(dir, 'pnpm-workspace.yaml')),
		})
	}

	private async readWorkspacePatterns(path: string): Promise<string[]> {
		if (!(await this.fs.pathExists(path))) {
			return []
		}
		const content = await this.fs.readFile(path, 'utf-8')
		let config: unknown
		try {
			config = jsyaml.load(content)
		} catch (e) {
			throw new CliError(`Invalid ${path}: ${e instanceof Error ? e.message : String(e)}`, { code: 'INVALID_PNPM_WORKSPACE', cause: e })
		}
		// An empty file or one with only settings (catalog, onlyBuiltDependencies, …) declares no workspace packages.
		if (config === null || config === undefined) {
			return []
		}
		if (typeof config !== 'object' || Array.isArray(config)) {
			throw new CliError(`Invalid ${path}: expected a mapping.`, { code: 'INVALID_PNPM_WORKSPACE' })
		}
		const packages = 'packages' in config ? config.packages : undefined
		if (packages === undefined || packages === null) {
			return []
		}
		if (!Array.isArray(packages) || !packages.every((it): it is string => typeof it === 'string' && it !== '')) {
			throw new CliError(`Invalid ${path}: "packages" must be a list of non-empty strings.`, { code: 'INVALID_PNPM_WORKSPACE' })
		}
		return packages
	}
}
