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
	const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited, new Response(proc.stdout).text()])
	return { stderr, exitCode }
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

type Options = {
	reader?: Acl.EntityPermissions
	triggers?: Actions.Schema['triggers']
}

/** An explicit `admin` role listing every entity of the model, as a project that generates it from its model has. */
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

const deployV1 = async (options: Options = {}) => {
	const v1 = withRights(V1, options)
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

test('a data migration sees the entity and the field created earlier in the same run', async () => {
	const v1 = await deployV1()
	const v2 = withRights(WithSlugAndNote)
	await writeModelMigration('2024-01-02-120000-add', v1, v2)
	await writeFactory('2024-01-03-120000-fill', copySubtitle)
	await writeState(v2)

	expect(await execute()).toMatchObject({ exitCode: 0 })
	expect((await content(`query { listArticle { slug } listNote { text } }`)).data)
		.toStrictEqual({ listArticle: [{ slug: 'World' }], listNote: [{ text: 'World' }] })
	expect((await storedSchema()).acl).toStrictEqual(v2.acl)
}, 60000)

test('a data migration reads a field that a later migration of the same run removes', async () => {
	const v1 = await deployV1()
	const v2 = withRights(WithSlugAndNote)
	const v3 = withRights(WithoutSubtitle)
	await writeModelMigration('2024-01-02-120000-add', v1, v2)
	await writeFactory('2024-01-03-120000-fill', copySubtitle)
	await writeModelMigration('2024-01-04-120000-drop', v2, v3)
	await writeState(v3)

	expect(await execute()).toMatchObject({ exitCode: 0 })
	expect((await content(`query { listArticle { slug } listNote { text } }`)).data)
		.toStrictEqual({ listArticle: [{ slug: 'World' }], listNote: [{ text: 'World' }] })
	expect((await storedSchema()).acl).toStrictEqual(v3.acl)
}, 60000)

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

test('between the batches no role holds a right that neither the old nor the new state gives', async () => {
	const publicOnly = { isPublic: { eq: true } }
	const v1 = await deployV1({
		reader: { predicates: { public: publicOnly }, operations: { read: { id: 'public', title: 'public' } } },
	})
	const v2 = withRights(WithSlugAndNote)
	// The new state guards `title` by a field that only the last migration creates.
	const guarded = {
		predicates: { public: publicOnly, approved: { isPublic: { eq: true }, isApproved: { eq: true } } },
		operations: { read: { id: 'public', title: 'approved', subtitle: 'public' } },
	}
	const withoutApproved: Schema = {
		...v2,
		model: {
			...v2.model,
			entities: {
				...v2.model.entities,
				Article: {
					...v2.model.entities.Article,
					fields: Object.fromEntries(Object.entries(v2.model.entities.Article.fields).filter(([name]) => name !== 'isApproved')),
				},
			},
		},
	}
	await writeModelMigration('2024-01-02-120000-add', v1, { ...withoutApproved, acl: { roles: {} } })
	await writeFactory('2024-01-03-120000-fill', copySubtitle)
	await writeModelMigration('2024-01-04-120000-approved', { ...withoutApproved, acl: { roles: {} } }, { ...v2, acl: { roles: {} } })
	const target = withRights(WithSlugAndNote, { reader: guarded })
	await writeState(target)

	expect(await execute()).toMatchObject({ exitCode: 0 })
	const during = await schemaDuringFactory()
	expect(during.acl.roles.reader.entities.Article).toStrictEqual({
		predicates: { public: publicOnly },
		operations: { read: { id: 'public', title: false, subtitle: 'public' } },
	})
	expect((await storedSchema()).acl).toStrictEqual(target.acl)
}, 60000)

test('removing a field of a predicate does not open the rows while a data migration runs', async () => {
	const v1 = await deployV1({
		reader: { predicates: { public: { isPublic: { eq: true } } }, operations: { read: { id: 'public', title: 'public' } } },
	})
	const v2 = withRights(WithoutPublic, {
		reader: { predicates: { hello: { title: { eq: 'Hello' } } }, operations: { read: { id: 'hello', title: 'hello' } } },
	})
	await writeModelMigration('2024-01-02-120000-drop', v1, v2)
	await writeFactory('2024-01-03-120000-noop', { read: `query { listArticle { id } }`, write: `() => []` })
	await writeState(v2)

	expect(await execute()).toMatchObject({ exitCode: 0 })
	expect((await schemaDuringFactory()).acl.roles.reader).toStrictEqual(v2.acl.roles.reader)
}, 60000)

namespace WithoutWatched {
	export class Article {
		title = def.stringColumn()
		isPublic = def.boolColumn()
	}
}

test('--until leaves the rights to the model it reached, and a later run finishes them', async () => {
	const v1 = await deployV1({
		reader: { predicates: { public: { isPublic: { eq: true } } }, operations: { read: { id: 'public', title: 'public' } } },
	})
	const v2 = withRights(WithoutPublic)
	const v3 = withRights(WithNoteWithoutPublic, {
		reader: { predicates: { hello: { title: { eq: 'Hello' } } }, operations: { read: { id: 'hello', title: 'hello' } } },
	})
	await writeModelMigration('2024-01-02-120000-drop', v1, v2)
	await writeModelMigration('2024-01-03-120000-note', v2, v3)
	await writeState(v3)

	expect(await execute('--until', '2024-01-02-120000')).toMatchObject({ exitCode: 0 })
	const { acl } = await storedSchema()
	expect(acl.roles.reader).toStrictEqual(v3.acl.roles.reader)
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
}, 60000)
