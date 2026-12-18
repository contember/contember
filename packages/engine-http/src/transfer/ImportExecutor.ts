import { Client, Connection, ConstraintHelper, DatabaseMetadataResolver, wrapIdentifier } from '@contember/database'
import { Model, Schema } from '@contember/schema'
import * as Typesafe from '@contember/typesafe'
import { ParseError } from '@contember/typesafe'
import { Command, CommandArgsMap, CommandName } from './Command.js'
import { DatabaseContext, StageBySlugQuery } from '@contember/engine-system-api'
import { isImpossibleCalendarDate } from '@contember/engine-content-api'
import { DbColumnSchema, TransferMapping, TransferTableMapping } from './TransferMapping.js'
import { ContentSchemaTransferMappingFactory } from './ContentSchemaTransferMappingFactory.js'
import { SystemSchemaTransferMappingFactory } from './SystemSchemaTransferMappingFactory.js'
import { AuthResult, HttpErrorResponse } from '../common/index.js'
import { ProjectGroupContainer } from '../projectGroup/ProjectGroupContainer.js'

type Cell = boolean | number | string | readonly string[] | readonly number[] | readonly boolean[] | null
type Row = readonly Cell[]

type InsertContext = {
	tableName: string
	insertStartFragment: string
	rowFragment: string
	rowParser: Typesafe.Type<Row>
	rows: Array<Row>
	insertedRowCount: number
}

export class ImportError extends Error {
}

const parsePgTextArray = (value: string): string[] => {
	if (value === '{}') return []
	if (!value.startsWith('{') || !value.endsWith('}')) {
		throw new ParseError([], `invalid PostgreSQL array literal: ${value}`)
	}
	const inner = value.slice(1, -1)
	const result: string[] = []
	let current = ''
	let inQuotes = false
	let escaped = false
	for (const ch of inner) {
		if (escaped) {
			current += ch
			escaped = false
		} else if (ch === '\\') {
			escaped = true
		} else if (ch === '"') {
			inQuotes = !inQuotes
		} else if (ch === ',' && !inQuotes) {
			result.push(current)
			current = ''
		} else {
			current += ch
		}
	}
	result.push(current)
	return result
}

const listType = <T extends Typesafe.Json>(arrayType: Typesafe.Type<T>): Typesafe.Type<T> => {
	return (input: unknown, path: PropertyKey[] = []) => {
		if (Array.isArray(input)) {
			return arrayType(input, path)
		}
		if (typeof input === 'string' && input.startsWith('{')) {
			return arrayType(parsePgTextArray(input), path)
		}
		return arrayType(input, path)
	}
}

// PostgreSQL would fail the whole batch insert on an empty or impossible date with a server error that names neither column nor row.
const calendarDate: Typesafe.Type<string> = (input: unknown, path: PropertyKey[] = []) => {
	const value = Typesafe.string(input, path)
	if (value.trim() === '' || isImpossibleCalendarDate(value)) {
		throw new ParseError(path, `${JSON.stringify(value)} is not a valid date`)
	}
	return value
}

type CommandProcessor<T extends CommandName> = (it: CommandIterator<T>) => Promise<CommandIterator | null>
type CommandProcessorMap<T extends CommandName> = { [N in CommandName]?: N extends T ? CommandProcessor<N> : undefined }

class CommandIterator<T extends CommandName = CommandName> {
	private constructor(
		public readonly commandName: T,
		public readonly commandArgs: CommandArgsMap[T],
		private readonly commandIterator: AsyncIterator<Command>,
	) {
	}

	public static async create(commands: AsyncIterable<Command>): Promise<CommandIterator | null> {
		const commandIterator = commands[Symbol.asyncIterator]()
		const result = await commandIterator.next()

		if (result.done) {
			return null
		}

		const [name, ...args] = result.value
		return new CommandIterator(name, args, commandIterator)
	}

	async next(): Promise<CommandIterator | null> {
		const result = await this.commandIterator.next()

		if (result.done) {
			return null
		}

		const [name, ...args] = result.value
		return new CommandIterator(name, args, this.commandIterator)
	}
}

export class ImportExecutor {
	constructor(
		private readonly contentSchemaTransferMappingFactory: ContentSchemaTransferMappingFactory,
		private readonly systemSchemaTransferMappingFactory: SystemSchemaTransferMappingFactory,
		private readonly databaseMetadataResolver: DatabaseMetadataResolver,
	) {
	}

	/** Calls `onAccessGranted` when the identity passes the access check of a part of the import. */
	async import(groupContainer: ProjectGroupContainer, authResult: AuthResult, commands: AsyncIterable<Command>, onAccessGranted: () => void) {
		const it = await CommandIterator.create(commands)

		const final = await this.match(it, {
			importContentSchemaBegin: it => this.importContentSchemaBegin(groupContainer, authResult, it, onAccessGranted),
			importSystemSchemaBegin: it => this.importSystemSchemaBegin(groupContainer, authResult, it, onAccessGranted),
		})

		if (final !== null) {
			throw new ImportError(`Unexpected ${final.commandName}`)
		}
	}

	private async match<T extends CommandName>(it: CommandIterator<T> | null, processors: CommandProcessorMap<T>) {
		let next: CommandIterator | null = it

		while (next !== null) {
			const processor = processors[next.commandName]

			if (processor) {
				next = await processor(next as any)
			} else {
				break
			}
		}

		return next
	}

	private async importContentSchemaBegin(
		groupContainer: ProjectGroupContainer,
		authResult: AuthResult,
		it: CommandIterator<'importContentSchemaBegin'>,
		onAccessGranted: () => void,
	) {
		const [options] = it.commandArgs
		const projectContainer = await this.createProjectContainer(groupContainer, options.project)
		const systemDatabaseContext = projectContainer.systemDatabaseContext
		const stage = await this.fetchStageBySlug(systemDatabaseContext, options.project, options.stage)

		const contentSchema = await projectContainer.contentSchemaResolver.getSchema({ db: systemDatabaseContext, stage: stage.slug, normalize: true })

		if (contentSchema.meta.version !== options.schemaVersion) {
			throw new ImportError(
				`Incompatible schema version (import version ${options.schemaVersion} does not match server version ${contentSchema.meta.version})`,
			)
		}

		await this.requireImportAccess(groupContainer, contentSchema.schema, authResult, options.project, 'content')
		onAccessGranted()
		const contentDatabaseClient = projectContainer.connection.createClient(stage.schema, {})
		const mapping = this.contentSchemaTransferMappingFactory.createContentSchemaMapping(contentSchema.schema)
		this.requireMappedTables(mapping, options.tables, `content schema of project ${options.project}`)

		return await contentDatabaseClient.transaction(async db => {
			await this.disableTimeouts(db)
			await this.disableTriggers(db, options.tables)
			await this.lockTables(db, options.tables)
			await this.truncateTables(db, options.tables)

			const metadata = await this.databaseMetadataResolver.resolveMetadata(db, db.schema)
			const constraintHelper = new ConstraintHelper(db, metadata)
			await constraintHelper.setConstraintsDeferred('foreignKey')

			const result = await this.match(await it.next(), {
				importSequence: it => this.importSequence(db, mapping, it),
				insertBegin: it => this.insertBegin(db, mapping, it),
			})

			await constraintHelper.setConstraintsImmediate('foreignKey')
			await this.enableTriggers(db, options.tables)

			return result
		})
	}

	private async importSystemSchemaBegin(
		groupContainer: ProjectGroupContainer,
		authResult: AuthResult,
		it: CommandIterator<'importSystemSchemaBegin'>,
		onAccessGranted: () => void,
	) {
		const [options] = it.commandArgs
		const projectContainer = await this.createProjectContainer(groupContainer, options.project)
		const schema = await groupContainer.projectSchemaResolver.getSchema(options.project)

		if (schema === undefined) {
			throw new ImportError(`Project ${options.project} does not have schema`)
		}

		await this.requireImportAccess(groupContainer, schema, authResult, options.project, 'system')
		onAccessGranted()
		const systemDatabaseContext = projectContainer.systemDatabaseContext
		const mapping = this.systemSchemaTransferMappingFactory.build()
		this.requireMappedTables(mapping, options.tables, `system schema of project ${options.project}`)

		return await systemDatabaseContext.client.transaction(async db => {
			await this.disableTimeouts(db)
			await this.truncateTables(db, options.tables)

			const metadata = await this.databaseMetadataResolver.resolveMetadata(db, db.schema)
			const constraintHelper = new ConstraintHelper(db, metadata)
			await constraintHelper.setConstraintsDeferred('foreignKey')

			return await this.match(await it.next(), {
				insertBegin: it => this.insertBegin(db, mapping, it),
			})
		})
	}

	private async importSequence(
		db: Client<Connection.TransactionLike>,
		mapping: TransferMapping,
		it: CommandIterator<'importSequence'>,
	): Promise<CommandIterator | null> {
		const [options] = it.commandArgs
		if (!Object.hasOwn(mapping.tables, options.table) || !Object.hasOwn(mapping.tables[options.table].columns, options.column)) {
			throw new ImportError(`Unknown column ${options.table}.${options.column}`)
		}

		await db.query(
			'SELECT setval(pg_get_serial_sequence(?, ?), ?)',
			[`${db.schema}.${options.table}`, options.column, options.value],
		)

		return it.next()
	}

	private async insertBegin(
		db: Client<Connection.TransactionLike>,
		mapping: TransferMapping,
		it: CommandIterator<'insertBegin'>,
	): Promise<CommandIterator | null> {
		const [options] = it.commandArgs
		const insertContext = await this.buildInsertContext(db, mapping, db.schema, options.table, options.columns)
		let insertRowsPromise: Promise<Connection.Result> | null = null

		// postgresql has a limit of 65535 parameters per query
		const batchSize = Math.max(1, Math.min(1000, Math.floor(65500 / options.columns.length)))

		const result = await this.match(await it.next(), {
			insertRow: async it => {
				const [values] = it.commandArgs

				try {
					insertContext.rows.push(insertContext.rowParser(values))
				} catch (e) {
					if (e instanceof ParseError) {
						const rowNumber = insertContext.insertedRowCount + insertContext.rows.length + 1
						// The row parser is a tuple over the insertBegin columns, so the first path segment is the column index.
						const [columnIndex, ...valuePath] = e.path
						const columnName = columnIndex !== undefined ? options.columns[Number(columnIndex)] : undefined
						const elementLocation = valuePath.length > 0 ? `, element /${valuePath.map(String).join('/')}` : ''
						const location = columnName !== undefined ? `table ${options.table}, column ${columnName}${elementLocation}` : `table ${options.table}`
						const reason = columnName !== undefined ? e.reason : e.message
						throw new ImportError(`Invalid row #${rowNumber} ${JSON.stringify(values)} for ${location}: ${reason}`)
					} else {
						throw e
					}
				}

				if (insertContext.rows.length === batchSize) {
					await insertRowsPromise
					insertRowsPromise = this.insertRows(db, insertContext)
					insertContext.insertedRowCount += insertContext.rows.length
					insertContext.rows = []
				}

				return await it.next()
			},
		})

		if (insertContext.rows.length > 0) {
			await insertRowsPromise
			await this.insertRows(db, insertContext)
			insertContext.insertedRowCount += insertContext.rows.length
			insertContext.rows = []
		}

		if (result === null || result.commandName !== 'insertEnd') {
			throw new ImportError(`Missing insertEnd command`)
		}

		return await result.next()
	}

	private async createProjectContainer(groupContainer: ProjectGroupContainer, projectSlug: string) {
		const projectContainerResolver = groupContainer.projectContainerResolver
		// An import writes to the project, so it must not miss a project the tenant replica lacks.
		const projectContainer = await projectContainerResolver.getProjectContainer(projectSlug, { alias: true, forcePrimary: true })

		if (projectContainer === undefined) {
			throw new ImportError(`Project ${projectSlug} does not exists.`)
		}

		return projectContainer
	}

	private async requireImportAccess(
		groupContainer: ProjectGroupContainer,
		schema: Schema,
		authResult: AuthResult,
		projectSlug: string,
		kind: 'content' | 'system',
	) {
		const { effective: memberships } = await groupContainer.projectMembershipResolver.resolveMemberships({
			request: { get: () => '' },
			acl: schema.acl,
			projectSlug: projectSlug,
			identity: {
				identityId: authResult.identityId,
				roles: authResult.roles,
				credential: authResult.credential,
			},
		})

		const projectRoles = memberships.map(it => it.role)

		if (!projectRoles.some(role => schema.acl.roles[role]?.[kind]?.import)) {
			throw new HttpErrorResponse(403, `You are not allowed to import ${kind} in ${projectSlug}`)
		}
	}

	/** The tables an import truncates must come from the same mapping an export of this schema lists. */
	private requireMappedTables(mapping: TransferMapping, tableNames: readonly string[], target: string) {
		for (const tableName of tableNames) {
			if (!Object.hasOwn(mapping.tables, tableName)) {
				throw new ImportError(`Table ${tableName} is not part of the ${target}`)
			}
		}
	}

	private async fetchStageBySlug(systemDatabaseContext: DatabaseContext, projectSlug: string, stageSlug: string) {
		const stage = await systemDatabaseContext.queryHandler.fetch(new StageBySlugQuery(stageSlug))

		if (stage === null) {
			throw new ImportError(`Project ${projectSlug} does not have stage ${stageSlug}.`)
		}

		return stage
	}

	private async disableTriggers(db: Client, tableNames: readonly string[]) {
		for (const tableName of tableNames) {
			const tableNameQuoted = `${wrapIdentifier(db.schema)}.${wrapIdentifier(tableName)}`
			await db.query(`ALTER TABLE ${tableNameQuoted} DISABLE TRIGGER USER`)
		}
	}

	private async enableTriggers(db: Client, tableNames: readonly string[]) {
		for (const tableName of tableNames) {
			const tableNameQuoted = `${wrapIdentifier(db.schema)}.${wrapIdentifier(tableName)}`
			await db.query(`ALTER TABLE ${tableNameQuoted} ENABLE TRIGGER USER`)
		}
	}

	private async lockTables(db: Client, tableNames: readonly string[]) {
		const tableNamesQuoted = tableNames.map(it => `${wrapIdentifier(db.schema)}.${wrapIdentifier(it)}`)
		await db.query(`LOCK ${tableNamesQuoted.join(', ')} IN EXCLUSIVE MODE`)
	}

	private async truncateTables(db: Client, tableNames: readonly string[]) {
		const tableNamesQuoted = tableNames.map(it => `${wrapIdentifier(db.schema)}.${wrapIdentifier(it)}`)
		await db.query(`TRUNCATE ${tableNamesQuoted.join(', ')}`)
	}

	private async disableTimeouts(db: Client) {
		await db.query('SET LOCAL statement_timeout = 0')
		await db.query('SET LOCAL lock_timeout = 0')
	}

	private async insertRows(db: Client, context: InsertContext) {
		const rowsFragment = context.rows.map(_ => context.rowFragment).join(',\n')
		const sql = context.insertStartFragment + rowsFragment
		const parameters: Cell[] = []

		for (const row of context.rows) {
			for (const cell of row) {
				parameters.push(cell)
			}
		}

		return await db.query(sql, parameters)
	}

	private async buildInsertContext(
		db: Client,
		mapping: TransferMapping,
		schema: string,
		tableName: string,
		columnNames: readonly string[],
	): Promise<InsertContext> {
		const tableMapping = Object.hasOwn(mapping.tables, tableName) ? mapping.tables[tableName] : undefined
		const columns = []

		if (tableMapping === undefined) {
			throw new ImportError(`Unknown table ${tableName}`)
		}

		for (const columnName of columnNames) {
			const column = Object.hasOwn(tableMapping.columns, columnName) ? tableMapping.columns[columnName] : undefined

			if (column === undefined) {
				throw new ImportError(`Unknown column ${tableName}.${columnName}`)
			}

			columns.push(column)
		}

		const insertStartFragment = (tableMapping.createInsertStartFragment ?? this.createInsertStartFragment)(schema, tableName, columnNames)
		const rowFragment = '(' + columns.map(_ => '?').join(', ') + ')'
		const rowParser = await this.buildRowParser(db, tableMapping, columns)

		return {
			tableName,
			insertStartFragment,
			rowFragment,
			rowParser,
			rows: [],
			insertedRowCount: 0,
		}
	}

	private createInsertStartFragment(schema: string, tableName: string, columnNames: readonly string[]): string {
		const tableQuoted = `${wrapIdentifier(schema)}.${wrapIdentifier(tableName)}`
		const columnsQuoted = '(' + columnNames.map(it => wrapIdentifier(it)).join(', ') + ')'
		return `INSERT INTO ${tableQuoted} ${columnsQuoted} VALUES\n`
	}

	private async buildRowParser(db: Client, tableMapping: TransferTableMapping, columns: DbColumnSchema[]): Promise<Typesafe.Type<readonly Cell[]>> {
		const baseType = Typesafe.tuple(...columns.map(it => {
			const base = this.buildColumnRuntimeType(it)
			return it.nullable ? Typesafe.nullable(base) : base
		}))

		if (tableMapping.createRowParser === undefined) {
			return baseType
		}

		return await tableMapping.createRowParser(db, columns.map(it => it.name), baseType)
	}

	private buildColumnRuntimeType(column: DbColumnSchema): Typesafe.Type<Exclude<Cell, null>> {
		switch (column.type) {
			case Model.ColumnType.Uuid:
			case Model.ColumnType.String:
			case Model.ColumnType.Enum:
			case Model.ColumnType.Time:
			case Model.ColumnType.Json:
			// Numeric is transferred as a string to avoid JS float precision loss.
			case Model.ColumnType.Numeric:
				return column.list ? listType(Typesafe.array(Typesafe.string)) : Typesafe.string
			case Model.ColumnType.Date:
			case Model.ColumnType.DateTime:
				return column.list ? listType(Typesafe.array(calendarDate)) : calendarDate
			case Model.ColumnType.Int:
			case Model.ColumnType.Double:
				return column.list ? listType(Typesafe.array(Typesafe.number)) : Typesafe.number
			case Model.ColumnType.Bool:
				return column.list ? listType(Typesafe.array(Typesafe.boolean)) : Typesafe.boolean
		}
	}
}
