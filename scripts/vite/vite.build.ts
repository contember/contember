import { defineConfig } from 'vite'
import { resolve } from 'path'
import { packages, rootDirectory } from './packages'
import { resolveConfig } from './resolveConfig.js'

const extraEntrypoints = {
	'engine-server': ['start'],
	'cli': ['run', 'index'],
	'create': ['run'],
	'client-content-generator': ['generate', 'index'],
	'workload-identity': ['index', 'testing'],
	playground: [],
	// Vite apps, not libraries — they have their own build. Listed with no entrypoints so the
	// library build skips them while `tsc --build` still typechecks them.
	'panel-ui': [],
}

export default defineConfig(({ command, mode }) => {
	const inputs = Object.fromEntries(
		Array.from(packages.entries()).flatMap(([packageName, packagePath]) => {
			if (extraEntrypoints[packageName]) {
				return extraEntrypoints[packageName].map((
					entrypoint,
					i,
				) => [packageName + '/' + entrypoint, resolve(rootDirectory, `${packagePath}/src/${entrypoint}.ts`)])
			}
			return [[packageName + '/' + 'index', resolve(rootDirectory, `${packagePath}/src/index.ts`)]]
		}),
	)

	const inputPaths = new Set(Object.values(inputs))

	return ({
		// No @vitejs/plugin-react here: it forces React's JSX runtime on every package, while the cli templates are Preact. Each tsconfig decides.
		esbuild: {
			target: 'es2020',
		},
		build: {
			minify: false,
			// lib: {},
			ssr: true,
			outDir: resolve(rootDirectory, `dist/${mode}`),
			modulePreload: false,
			rollupOptions: {
				input: inputs,
				external: (id, importer, resolved) => {
					return !resolved && !id.startsWith('./') && !id.startsWith('../') && id !== '.' && !inputPaths.has(id)
				},
				output: [
					{
						format: 'esm',
						preserveModules: true,
						entryFileNames: '[name].js',
					},
					{
						format: 'cjs',
						preserveModules: true,
						entryFileNames: '[name].cjs',
					},
				],
				// treeshake: {
				// 	moduleSideEffects: false,
				// },
				preserveEntrySignatures: 'strict',
			},
			sourcemap: true,
			target: 'es2020',
		},
		resolve: resolveConfig,
	})
})
