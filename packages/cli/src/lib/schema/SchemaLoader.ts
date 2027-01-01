import { join } from 'node:path'
import { Schema } from '@contember/schema'
import { IntendedAclRule, schemaType } from '@contember/schema-utils'
import { JsCodeRunner } from '../js/JsCodeRunner.js'
import * as Typesafe from '@contember/typesafe'
import { Workspace } from '../workspace/Workspace.js'

const reasonType = (input: unknown, path: PropertyKey[] = []): string => {
	const reason = Typesafe.string(input, path)
	return reason.trim() !== '' ? reason : Typesafe.fail(path, 'must not be empty')
}

const intendedAclRulesType = Typesafe.partial({
	intendedAclRules: Typesafe.array(Typesafe.object({
		code: Typesafe.string,
		path: Typesafe.string,
		roles: Typesafe.array(Typesafe.string),
		reason: reasonType,
	})),
})

const parseSchema = (module: unknown): Schema => Typesafe.object({ default: schemaType })(module).default
const parseIntendedAclRules = (module: unknown): readonly IntendedAclRule[] => intendedAclRulesType(module).intendedAclRules ?? []

export class ImportSchemaLoader implements SchemaLoader {
	constructor(
		private readonly workspace: Workspace,
	) {
	}

	loadSchema = async (): Promise<Schema> => parseSchema(await this.loadModule())

	loadIntendedAclRules = async (): Promise<readonly IntendedAclRule[]> => parseIntendedAclRules(await this.loadModule())

	private async loadModule(): Promise<unknown> {
		return await import(join(this.workspace.apiDir, 'index.ts'))
	}
}

export class TranspilingSchemaLoader implements SchemaLoader {
	private module: Promise<unknown> | undefined

	constructor(
		private readonly workspace: Workspace,
		private readonly jsCodeRunner: JsCodeRunner,
	) {
	}

	loadSchema = async (): Promise<Schema> => parseSchema(await this.loadModule())

	loadIntendedAclRules = async (): Promise<readonly IntendedAclRule[]> => parseIntendedAclRules(await this.loadModule())

	private loadModule(): Promise<unknown> {
		return this.module ??= this.jsCodeRunner.run(join(this.workspace.apiDir, 'index.ts'))
	}
}

export interface SchemaLoader {
	loadSchema(): Promise<Schema>
	/** The `intendedAclRules` export of `api/index.ts`. Throws `Typesafe.ParseError` when it is malformed. */
	loadIntendedAclRules(): Promise<readonly IntendedAclRule[]>
}
