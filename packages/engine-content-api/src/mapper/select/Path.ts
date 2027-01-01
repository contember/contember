const MAX_IDENTIFIER_LENGTH = 63

const utf8Encoder = new TextEncoder()
const byteLength = (value: string): number => utf8Encoder.encode(value).length

export type HopGuards = { readonly row: boolean; readonly field: boolean }

/**
 * Path segment of a relation hop. JoinBuilder reuses a join by alias, so hops whose joins differ must differ in
 * alias: a read-guarded target source must not be shared with the same relation traversed unguarded (as-definer)
 * by an ACL predicate, and a join restricted by the relation field's guard must not be shared with an order-by
 * hop, which masks that field with CASE instead. `$` cannot occur in a field name, so no alias collides with a field.
 */
export const hopPathSegment = (fieldName: string, guards: HopGuards): string =>
	guards.field ? `${fieldName}$$` : guards.row ? `${fieldName}$` : fieldName

export class AliasContext {
	private indexByKey = new Map<string, number>()
	private keyByAlias = new Map<string, string>()

	public getPathIndex(key: string): number {
		const index = this.indexByKey.get(key)
		if (index !== undefined) {
			return index
		}
		const newIndex = this.indexByKey.size + 1
		this.indexByKey.set(key, newIndex)
		return newIndex
	}

	/** Gives the alias to the first path that asks for it. */
	public claim(alias: string, key: string): boolean {
		const owner = this.keyByAlias.get(alias)
		if (owner === undefined) {
			this.keyByAlias.set(alias, key)
		}
		return owner === undefined || owner === key
	}
}

export class PathFactory {
	private aliasContext = new AliasContext()

	public create(path: string[], rootAlias = 'root_') {
		return new Path(path, this.aliasContext, rootAlias)
	}
}

/**
 * Two paths have the same alias only if they are the same path, because JoinBuilder reuses a join by its alias. A name may
 * contain the separator `_`: of paths that read the same (`author_company`, `author` -> `company`) the first keeps the alias,
 * the others get an index after `$`, which no name contains.
 */
export class Path {
	public readonly alias: string

	constructor(
		public readonly path: string[],
		private readonly aliasContext: AliasContext,
		public readonly rootAlias = 'root_',
		private readonly keys: readonly string[] = path,
	) {
		this.alias = this.createAlias()
	}

	public get fullAlias() {
		return this.rootAlias + this.path.join('_')
	}

	public back() {
		return new Path(this.path.slice(0, -1), this.aliasContext, this.rootAlias, this.keys.slice(0, -1))
	}

	public for(path: string) {
		return new Path([...this.path, path], this.aliasContext, this.rootAlias, [...this.keys, path])
	}

	/** Path of a table the engine adds to a query, e.g. a junction. A field of the same name has another alias. */
	public forTable(name: string) {
		return new Path([...this.path, name], this.aliasContext, this.rootAlias, [...this.keys, '$' + name])
	}

	// Engine-owned columns share the alias namespace with client GraphQL aliases. `$` is outside the GraphQL Name
	// grammar, so no client alias (nor `_`-joined aliases) can produce the segment; `kind` must not contain `_`.
	public forInternal(kind: string) {
		return this.for('$' + kind)
	}

	// PostgreSQL limits identifiers in bytes. Untruncated aliases stay below the limit and truncated ones fill it
	// exactly (padded when a multi-byte character does not fit), so the two can never coincide.
	private createAlias(): string {
		const alias = this.fullAlias
		const key = [this.rootAlias, ...this.keys].join('\0')
		if (byteLength(alias) < MAX_IDENTIFIER_LENGTH) {
			if (this.aliasContext.claim(alias, key)) {
				return alias
			}
			const indexed = `${alias}$${this.aliasContext.getPathIndex(key)}`
			if (byteLength(indexed) < MAX_IDENTIFIER_LENGTH) {
				return indexed
			}
		}
		const suffix = '_' + this.aliasContext.getPathIndex(key).toString()
		const prefixBytes = MAX_IDENTIFIER_LENGTH - suffix.length
		let prefix = ''
		let usedBytes = 0
		for (const char of alias) {
			const charBytes = byteLength(char)
			if (usedBytes + charBytes > prefixBytes) {
				break
			}
			prefix += char
			usedBytes += charBytes
		}
		return prefix + '_'.repeat(prefixBytes - usedBytes) + suffix
	}
}
