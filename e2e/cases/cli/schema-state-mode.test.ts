import { afterEach, beforeEach, expect, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import { join, resolve } from 'node:path'
import { Acl, Actions, Schema } from '@contember/schema'
import { createSchema, SchemaDefinition as def } from '@contember/schema-definition'
import { AllowAllPermissionFactory, emptySchema } from '@contember/schema-utils'
import { ModificationHandlerFactory, SchemaDiffer, SchemaMigrator, VERSION_LATEST } from '@contember/schema-migrations'
import { apiUrl, rand, rootToken } from '../../src/tester.js'

const repoRoot = resolve(import.meta.dir, '../../..')
const cliEntry = join(repoRoot, 'packages/cli/src/run.ts')
const differ = new SchemaDiffer(new SchemaMigrator(new ModificationHandlerFactory(ModificationHandlerFactory.defaultFactoryMap)))

let workspace: string
let migrationsDir: string
let project: string

beforeEach(async () => {
	workspace = await fs.mkdtemp(join(os.tmpdir(), 'contember-cli-state-'))
	migrationsDir = join(workspace, 'api/migrations')
	project = `test_${rand()}`
	await fs.mkdir(migrationsDir, { recursive: true })
})

afterEach(async () => {
	await fs.rm(workspace, { recursive: true, force: true })
})

const execute = async (...args: string[]) => {
	const proc = Bun.spawn(['bun', '--conditions=typescript', cliEntry, 'migrations:execute', '--yes', ...args], {
		cwd: repoRoot,
		env: {
			...process.env,
			CONTEMBER_SKIP_VERSION_CHECK: '1',
			CONTEMBER_DIR: workspace,
			CONTEMBER_API_URL: apiUrl,
			CONTEMBER_API_TOKEN: rootToken,
			CONTEMBER_PROJECT_NAME: project,
		},
		stdout: 'pipe',
		stderr: 'pipe',
	})
	const [stderr, exitCode, stdout] = await Promise.all([new Response(proc.stderr).text(), proc.exited, new Response(proc.stdout).text()])
	return { stderr, exitCode, stdout }
}

const query = async (path: string, query: string) => {
	const response = await fetch(`${apiUrl}${path}`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rootToken}` },
		body: JSON.stringify({ query }),
	})
	return await response.json() as { data?: any; errors?: unknown }
}

const content = (gql: string) => query(`/content/${project}/live`, gql)
const storedSchema = async (): Promise<Schema> => (await query(`/system/${project}`, `query { schema }`)).data.schema

const executedMigrations = async (): Promise<string[]> =>
	(await query(`/system/${project}`, `query { executedMigrations { name } }`)).data.executedMigrations.map((it: { name: string }) => it.name)

type Options = {
	reader?: Acl.EntityPermissions
	triggers?: Actions.Schema['triggers']
}

/** An explicit `admin` role with a right to every entity of the model. Without it, `admin` may do everything. */
const withRights = (model: Record<string, unknown>, { reader, triggers = {} }: Options = {}): Schema => {
	const schema = createSchema(model)
	return {
		...schema,
		acl: {
			roles: {
				admin: { variables: {}, stages: '*', entities: new AllowAllPermissionFactory().create(schema.model) },
				...(reader ? { reader: { variables: {}, stages: '*', entities: { Article: reader } } } : {}),
			},
		},
		actions: {
			triggers,
			targets: Object.keys(triggers).length > 0 ? { hook: { type: 'webhook', name: 'hook', url: 'http://localhost:1/' } } : {},
		},
	}
}

const writeModelMigration = async (name: string, from: Schema, to: Schema) =>
	await fs.writeFile(
		join(migrationsDir, `${name}.json`),
		JSON.stringify({ formatVersion: VERSION_LATEST, modifications: differ.diffSchemas(from, to, { skipNonModelDiffers: true }) }),
	)

const writeFullMigration = async (name: string, from: Schema, to: Schema) =>
	await fs.writeFile(
		join(migrationsDir, `${name}.json`),
		JSON.stringify({ formatVersion: VERSION_LATEST, modifications: differ.diffSchemas(from, to) }),
	)

const writeState = async (schema: Schema) => {
	await fs.mkdir(join(migrationsDir, 'state'), { recursive: true })
	for (const key of ['acl', 'validation', 'actions', 'settings'] as const) {
		await fs.writeFile(join(migrationsDir, 'state', `${key}.json`), JSON.stringify(schema[key]))
	}
}

/** A data migration that stores the rights it runs under, reads with `read` and returns the queries `write` makes of the rows. */
const writeFactory = async (name: string, { read, write }: { read: string; write: string }) =>
	await fs.writeFile(
		join(migrationsDir, `${name}.ts`),
		`
import { writeFileSync } from 'node:fs'
export default async ({ apiBaseUrl, projectName, apiToken }) => {
	const request = async (path, query) => {
		const response = await fetch(apiBaseUrl + path, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiToken },
			body: JSON.stringify({ query }),
		})
		const body = await response.json()
		if (body.errors) throw new Error('factory: ' + JSON.stringify(body.errors))
		return body.data
	}
	const { schema } = await request('/system/' + projectName, 'query { schema }')
	writeFileSync(${JSON.stringify(join(workspace, 'during.json'))}, JSON.stringify(schema))
	const data = await request('/content/' + projectName + '/live', ${JSON.stringify(read)})
	const write = ${write}
	for (const query of write(data)) await request('/content/' + projectName + '/live', query)
	return { queries: [] }
}
`,
	)

const schemaDuringFactory = async (): Promise<Schema> => JSON.parse(await fs.readFile(join(workspace, 'during.json'), 'utf8'))

namespace V1 {
	export class Article {
		title = def.stringColumn()
		subtitle = def.stringColumn()
		isPublic = def.boolColumn()
	}
}

namespace WithSlugAndNote {
	export class Article {
		title = def.stringColumn()
		subtitle = def.stringColumn()
		isPublic = def.boolColumn()
		slug = def.stringColumn()
		isApproved = def.boolColumn()
	}

	export class Note {
		text = def.stringColumn()
	}
}

namespace WithoutSubtitle {
	export class Article {
		title = def.stringColumn()
		isPublic = def.boolColumn()
		slug = def.stringColumn()
		isApproved = def.boolColumn()
	}

	export class Note {
		text = def.stringColumn()
	}
}

namespace WithoutPublic {
	export class Article {
		title = def.stringColumn()
		subtitle = def.stringColumn()
	}
}

namespace WithNoteWithoutPublic {
	export class Article {
		title = def.stringColumn()
		subtitle = def.stringColumn()
	}

	export class Note {
		text = def.stringColumn()
	}
}

const withoutAdmin = (schema: Schema): Schema => ({ ...schema, acl: { roles: {} } })

const deployV1 = async ({ adminDefined = true, ...options }: Options & { adminDefined?: boolean } = {}) => {
	const v1 = adminDefined ? withRights(V1, options) : withoutAdmin(withRights(V1, options))
	await writeModelMigration('2024-01-01-120000-init', emptySchema, v1)
	await writeState(v1)
	expect(await execute()).toMatchObject({ exitCode: 0 })
	const created = await content(`mutation { createArticle(data: { title: "Hello", subtitle: "World", isPublic: false }) { ok } }`)
	expect(created.data.createArticle.ok).toBe(true)
	return v1
}

const copySubtitle = {
	read: `query { listArticle { id subtitle } }`,
	write:
		`data => data.listArticle.flatMap(it => ['mutation { updateArticle(by: { id: "' + it.id + '" }, data: { slug: "' + it.subtitle + '" }) { ok } createNote(data: { text: "' + it.subtitle + '" }) { ok } }'])`,
}

test('a data migration uses what the same run created and will remove, when the server does not define admin', async () => {
	const v1 = await deployV1({ adminDefined: false })
	const v2 = withRights(WithSlugAndNote)
	const v3 = withRights(WithoutSubtitle)
	await writeModelMigration('2024-01-02-120000-add', v1, v2)
	await writeFactory('2024-01-03-120000-fill', copySubtitle)
	await writeModelMigration('2024-01-04-120000-drop', v2, v3)
	await writeState(v3)

	const result = await execute()
	expect(result).toMatchObject({ exitCode: 0 })
	expect(result.stderr).not.toContain('lacks some of its rights')
	expect((await content(`query { listArticle { slug } listNote { text } }`)).data)
		.toStrictEqual({ listArticle: [{ slug: 'World' }], listNote: [{ text: 'World' }] })
	expect((await storedSchema()).acl).toStrictEqual(v3.acl)
}, 60000)

test('a data migration without its rights fails before anything is lost, and the deploy passes when it is split', async () => {
	const v1 = await deployV1()
	const v2 = withRights(WithSlugAndNote)
	const v3 = withRights(WithoutSubtitle)
	const [add, fill, drop] = ['2024-01-02-120000-add', '2024-01-03-120000-fill', '2024-01-04-120000-drop']
	await writeModelMigration(add, v1, v2)
	await writeFactory(fill, copySubtitle)
	await writeModelMigration(drop, v2, v3)
	await writeState(v3)

	for (const attempt of ['first', 'retry']) {
		const failed = await execute()
		expect([attempt, failed.exitCode]).not.toStrictEqual([attempt, 0])
		expect(failed.stderr).toContain('FUNCTION_MIGRATION_FAILED')
		expect(failed.stderr).toContain('Article.slug')
		expect(failed.stderr).toContain('First deploy a version')
		expect(await executedMigrations()).toStrictEqual(['2024-01-01-120000-init', add])
		expect((await storedSchema()).acl).toStrictEqual(v1.acl)
		expect((await content(`query { listArticle { subtitle } }`)).data).toStrictEqual({ listArticle: [{ subtitle: 'World' }] })
	}

	// The version of the project before the data migration.
	const later = [`${fill}.ts`, `${drop}.json`]
	for (const file of later) {
		await fs.rename(join(migrationsDir, file), join(workspace, file))
	}
	await writeState(v2)
	expect(await execute()).toMatchObject({ exitCode: 0 })

	for (const file of later) {
		await fs.rename(join(workspace, file), join(migrationsDir, file))
	}
	await writeState(v3)
	const second = await execute()
	expect(second).toMatchObject({ exitCode: 0 })
	expect(second.stderr).not.toContain('lacks some of its rights')
	expect((await content(`query { listArticle { slug } listNote { text } }`)).data)
		.toStrictEqual({ listArticle: [{ slug: 'World' }], listNote: [{ text: 'World' }] })
	expect((await storedSchema()).acl).toStrictEqual(v3.acl)
}, 90000)

test('the same migrations replay from scratch, also after migrations that carried the rights', async () => {
	const v1 = withRights(V1)
	const v2 = withRights(WithSlugAndNote)
	const v3 = withRights(WithoutSubtitle)
	await writeFullMigration('2024-01-01-120000-init', emptySchema, v1)
	await writeModelMigration('2024-01-02-120000-add', v1, v2)
	await writeFactory('2024-01-03-120000-fill', {
		read: `query { listArticle { subtitle } }`,
		write: `() => ['mutation { createNote(data: { text: "x" }) { ok } }']`,
	})
	await writeModelMigration('2024-01-04-120000-drop', v2, v3)
	await writeState(v3)

	expect(await execute()).toMatchObject({ exitCode: 0 })
	expect((await content(`query { listNote { text } }`)).data).toStrictEqual({ listNote: [{ text: 'x' }] })
	expect((await storedSchema()).acl).toStrictEqual(v3.acl)
}, 60000)

const publicReader: Acl.EntityPermissions = {
	predicates: { public: { isPublic: { eq: true } } },
	operations: { read: { id: 'public', title: 'public' } },
}
const readerWithoutPublic: Acl.EntityPermissions = { predicates: {}, operations: { read: { id: false, title: false } } }

test('no role gets its new rights while a data migration runs, and the deployer is told', async () => {
	const v1 = await deployV1({ reader: publicReader })
	const v2 = withRights(WithSlugAndNote, {
		reader: { predicates: { noSlug: { slug: { isNull: true } } }, operations: { read: { id: 'noSlug', title: 'noSlug' } } },
	})
	await writeModelMigration('2024-01-02-120000-add', v1, v2)
	await writeFactory('2024-01-03-120000-noop', { read: `query { listArticle { id } }`, write: `() => []` })
	await writeState(v2)

	const result = await execute()
	expect(result).toMatchObject({ exitCode: 0 })
	expect(result.stderr).toContain('- in 2024-01-03-120000-noop: Article.slug, Article.isApproved, Note')
	expect((await schemaDuringFactory()).acl).toStrictEqual(v1.acl)
	expect((await storedSchema()).acl).toStrictEqual(v2.acl)
}, 60000)

test('removing a field of a predicate denies the rows while a data migration runs, also when it fails', async () => {
	const v1 = await deployV1({ reader: publicReader })
	const v2 = withRights(WithoutPublic, {
		reader: { predicates: { hello: { title: { eq: 'Hello' } } }, operations: { read: { id: 'hello', title: 'hello' } } },
	})
	await writeModelMigration('2024-01-02-120000-drop', v1, v2)
	await writeFactory('2024-01-03-120000-noop', { read: `query { listArticle { missing } }`, write: `() => []` })
	await writeState(v2)

	expect((await execute()).exitCode).not.toBe(0)
	expect((await storedSchema()).acl.roles.reader.entities.Article).toStrictEqual(readerWithoutPublic)

	await writeFactory('2024-01-03-120000-noop', { read: `query { listArticle { id } }`, write: `() => []` })
	expect(await execute()).toMatchObject({ exitCode: 0 })
	expect((await schemaDuringFactory()).acl.roles.reader.entities.Article).toStrictEqual(readerWithoutPublic)
	expect((await storedSchema()).acl).toStrictEqual(v2.acl)
}, 60000)

namespace WithoutWatched {
	export class Article {
		title = def.stringColumn()
		isPublic = def.boolColumn()
	}
}

test('--until leaves the current rights without what was removed, and a later run finishes them', async () => {
	const v1 = await deployV1({ reader: publicReader })
	const v2 = withRights(WithoutPublic)
	const v3 = withRights(WithNoteWithoutPublic, {
		reader: { predicates: { hello: { title: { eq: 'Hello' } } }, operations: { read: { id: 'hello', title: 'hello' } } },
	})
	await writeModelMigration('2024-01-02-120000-drop', v1, v2)
	await writeModelMigration('2024-01-03-120000-note', v2, v3)
	await writeState(v3)

	expect(await execute('--until', '2024-01-02-120000')).toMatchObject({ exitCode: 0 })
	const { acl } = await storedSchema()
	expect(acl.roles.reader.entities.Article).toStrictEqual(readerWithoutPublic)
	expect(acl.roles.admin.entities.Note).toBeUndefined()

	expect(await execute()).toMatchObject({ exitCode: 0 })
	expect((await storedSchema()).acl).toStrictEqual(v3.acl)
}, 60000)

const watchTrigger = (watch: Actions.SelectionNode, selection: Actions.SelectionNode): Actions.Schema['triggers'] => ({
	article_watch: { type: 'watch', name: 'article_watch', entity: 'Article', target: 'hook', watch, selection },
})

for (const scratch of [false, true]) {
	test(`a field that a trigger watches and selects can be removed${scratch ? ' (replay from scratch)' : ''}`, async () => {
		const v1 = withRights(V1, { triggers: watchTrigger(['title', 'subtitle'], ['id', 'subtitle']) })
		await writeFullMigration('2024-01-01-120000-init', emptySchema, v1)
		if (!scratch) {
			await writeState(v1)
			expect(await execute()).toMatchObject({ exitCode: 0 })
		}
		const v2 = withRights(WithoutWatched, { triggers: watchTrigger(['title'], ['id', 'title']) })
		await writeModelMigration('2024-01-02-120000-drop', v1, v2)
		await writeState(v2)

		expect(await execute()).toMatchObject({ exitCode: 0 })
		expect((await storedSchema()).actions).toStrictEqual(v2.actions)
	}, 60000)
}

const snapshot = async () => {
	const proc = Bun.spawn(['bun', '--conditions=typescript', cliEntry, 'migrations:snapshot', '--yes'], {
		cwd: repoRoot,
		env: { ...process.env, CONTEMBER_SKIP_VERSION_CHECK: '1', CONTEMBER_DIR: workspace },
		stdout: 'ignore',
		stderr: 'ignore',
	})
	expect(await proc.exited).toBe(0)
}

test('a replay from scratch removes a watched field before a rights migration merged later', async () => {
	const v1 = withRights(V1, { reader: publicReader, triggers: watchTrigger(['title', 'subtitle'], ['id', 'subtitle']) })
	const v2 = withRights(WithoutWatched, { reader: publicReader, triggers: watchTrigger(['title'], ['id', 'title']) })
	await writeFullMigration('2024-01-01-120000-init', emptySchema, v1)
	await writeModelMigration('2024-01-02-120000-drop', v1, v2)
	await writeFactory('2024-01-03-120000-noop', { read: `query { listArticle { id } }`, write: `() => []` })
	await writeFullMigration('2024-01-04-120000-rights', v2, withRights(WithoutWatched, { triggers: v2.actions.triggers }))
	const target = withRights(WithoutWatched, { triggers: v2.actions.triggers })
	await writeState(target)

	expect(await execute()).toMatchObject({ exitCode: 0 })
	expect((await schemaDuringFactory()).acl.roles).toStrictEqual({})
	expect(await storedSchema()).toMatchObject({ acl: target.acl, actions: target.actions })
}, 60000)

test('a project bootstraps from a snapshot older than two model migrations', async () => {
	const v1 = withRights(V1)
	const v2 = withRights(WithoutWatched)
	const v3 = withRights(WithoutSubtitle)
	await writeModelMigration('2024-01-01-120000-init', emptySchema, v1)
	await writeState(v1)
	await snapshot()
	await writeModelMigration('2024-01-02-120000-drop', v1, v2)
	await writeModelMigration('2024-01-03-120000-add', v2, v3)
	await writeState(v3)

	const result = await execute()
	expect(result.stderr).toContain('Snapshot applied')
	expect(result.exitCode).toBe(0)
	expect((await storedSchema()).acl).toStrictEqual(v3.acl)
}, 60000)

test('a data migration runs after a snapshot', async () => {
	const v1 = withRights(V1)
	const v2 = withRights(WithSlugAndNote)
	await writeModelMigration('2024-01-01-120000-init', emptySchema, v1)
	await writeState(v1)
	await snapshot()
	await writeModelMigration('2024-01-02-120000-add', v1, v2)
	await writeFactory('2024-01-03-120000-fill', {
		read: `query { listArticle { id } }`,
		write: `() => ['mutation { createNote(data: { text: "x" }) { ok } }']`,
	})
	await writeState(v2)

	expect(await execute()).toMatchObject({ exitCode: 0 })
	expect((await content(`query { listNote { text } }`)).data).toStrictEqual({ listNote: [{ text: 'x' }] })
}, 60000)

test('a rights migration that does not fit the rights on the server is overridden by the state', async () => {
	const v1 = withRights(V1, { reader: { predicates: {}, operations: { read: { id: true, title: true } } } })
	await writeModelMigration('2024-01-01-120000-init', emptySchema, v1)
	await writeState(v1)
	expect(await execute()).toMatchObject({ exitCode: 0 })
	await fs.writeFile(
		join(migrationsDir, '2024-01-02-120000-old-rights.json'),
		JSON.stringify({
			formatVersion: VERSION_LATEST,
			modifications: [{
				modification: 'patchAclSchema',
				patch: [{ op: 'replace', path: '/roles/gone/entities/Article/operations/read/title', value: true }],
			}],
		}),
	)

	const result = await execute()
	expect(result).toMatchObject({ exitCode: 0 })
	expect((await storedSchema()).acl).toStrictEqual(v1.acl)

	await writeFactory('2024-01-03-120000-noop', { read: `query { listArticle { id } }`, write: `() => []` })
	expect(await execute()).toMatchObject({ exitCode: 0 })
}, 60000)

test('an older version without state/ gets a warning that the server keeps the newer rights', async () => {
	const warning = 'this version of the project has no state/ directory'
	const reader = (title: boolean): Options => ({ reader: { predicates: {}, operations: { read: { id: true, title } } } })
	const older = withRights(V1, reader(false))
	const newer = withRights(V1, reader(true))
	await writeFullMigration('2024-01-01-120000-init', emptySchema, older)
	expect(await execute()).toMatchObject({ exitCode: 0 })
	expect((await execute()).stderr).not.toContain(warning)

	await writeState(newer)
	expect(await execute()).toMatchObject({ exitCode: 0 })

	await fs.rm(join(migrationsDir, 'state'), { recursive: true })
	const nothingPending = await execute()
	expect(nothingPending).toMatchObject({ exitCode: 0 })
	expect(nothingPending.stderr).toContain(warning)
	expect(JSON.parse((await execute('--json')).stdout)).toMatchObject({ status: 'noop', keptServerState: true })

	await writeModelMigration('2024-01-02-120000-add', older, withRights(WithSlugAndNote, reader(false)))
	const pending = await execute('--json')
	expect(pending).toMatchObject({ exitCode: 0 })
	expect(JSON.parse(pending.stdout)).toMatchObject({ status: 'completed', keptServerState: true })
	expect(await executedMigrations()).toStrictEqual(['2024-01-01-120000-init', '2024-01-02-120000-add'])
	const afterPending = await execute()
	expect(afterPending).toMatchObject({ exitCode: 0 })
	expect(afterPending.stderr).toContain(warning)
	expect((await storedSchema()).acl).toStrictEqual(newer.acl)

	// What migrations:init-state writes in the older version.
	await writeState(older)
	const fixed = await execute()
	expect(fixed).toMatchObject({ exitCode: 0 })
	expect(fixed.stderr).not.toContain(warning)
	expect((await storedSchema()).acl).toStrictEqual(older.acl)
}, 60000)
