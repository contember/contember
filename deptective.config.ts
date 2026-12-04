import type { DepsLintConfig } from 'deptective'

const allowedUnusedDependencies = [
	'pg',
	// types-only: published declarations import 'pg'
	'@types/pg',
	'graphql',
	'graphql-ts-client-api',
]

export default {
	globalModules: [],
	ignoredPackages: ['@contember/playground'],
	allowedUnusedDependencies,
	allowedDirectoryImports: [
		'react-dom/client',
		'yawn-yaml/cjs',
	],
	packageOverrides: {
		// provides the react-dom peer of its @radix-ui/* dependencies
		'@contember/react-ui-lib-base': { allowedUnusedDependencies: [...allowedUnusedDependencies, 'react-dom'] },
	},
} satisfies Partial<DepsLintConfig>
