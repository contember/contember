import { SchemaBuilder } from '@contember/schema-definition'
import { Acl, Model } from '@contember/schema'
import { test } from 'bun:test'
import { execute } from '../../../../../src/test'
import { GQL, SQL } from '../../../../../src/tags'
import { testUuid } from '../../../../../src/testUuid'

// A relation hop's row-level read predicate is compiled into the hop's table source (a guarded LEFT JOIN /
// EXISTS), so an unreadable author reads the same as an absent one. The condition does not hold for either, and a
// `not` around it, above the hop or inside it, holds for both: the result never tells "hidden author" from "no author".

const schema = new SchemaBuilder()
	.entity('Company', e => e.column('name').column('isPublic', c => c.type(Model.ColumnType.Bool)))
	.entity('Author', e =>
		e
			.column('name')
			.column('isPublic', c => c.type(Model.ColumnType.Bool))
			.manyHasOne('company', r => r.target('Company'))
			.oneHasMany('books', r => r.target('Book').ownedBy('author')))
	.entity('Article', e => e.column('title').manyHasOne('author', r => r.target('Author')))
	.entity('Book', e => e.column('note'))
	.buildSchema()

const permissions: Acl.Permissions = {
	Article: { predicates: {}, operations: { read: { id: true, title: true, author: true } } },
	Author: {
		predicates: { pub: { isPublic: { eq: true } } },
		operations: { read: { id: 'pub', name: 'pub', isPublic: 'pub', company: 'pub', books: 'pub' } },
	},
	Company: {
		predicates: { pub: { isPublic: { eq: true } } },
		operations: { read: { id: 'pub', name: 'pub', isPublic: 'pub' } },
	},
	Book: {
		predicates: { shown: { note: { notEq: 'hidden' } } },
		operations: { read: { id: 'shown', note: 'shown' } },
	},
}

const openPermissions: Acl.Permissions = {
	Article: { predicates: {}, operations: { read: { id: true, title: true, author: true } } },
	Author: { predicates: {}, operations: { read: { id: true, name: true, isPublic: true, company: true, books: true } } },
	Company: { predicates: {}, operations: { read: { id: true, name: true, isPublic: true } } },
	Book: { predicates: {}, operations: { read: { id: true, note: true } } },
}

const authorJoin = `left join "public"."author" as "root_author$0" on "root_"."author_id" = "root_author$0"."id"`

test('not inside a to-one hop holds where the target is not readable', async () => {
	await execute({
		schema,
		permissions,
		variables: {},
		query: GQL`
        query {
          listArticle(filter: { author: { not: { name: { eq: "zzz" } } } }) {
            id
          }
        }`,
		executes: [
			{
				sql: SQL`
					select "root_"."id" as "root_id"
					from "public"."article" as "root_"
					${authorJoin}
					where not("root_author$0"."name" = ? and coalesce("root_author$0"."is_public" = ?, false))
				`,
				parameters: ['zzz', true],
				response: { rows: [{ root_id: testUuid(1) }] },
			},
		],
		return: {
			data: {
				listArticle: [{ id: testUuid(1) }],
			},
		},
	})
})

test('not above a to-one hop holds where the target is not readable', async () => {
	await execute({
		schema,
		permissions,
		variables: {},
		query: GQL`
        query {
          listArticle(filter: { not: { author: { name: { eq: "zzz" } } } }) {
            id
          }
        }`,
		executes: [
			{
				sql: SQL`
					select "root_"."id" as "root_id"
					from "public"."article" as "root_"
					${authorJoin}
					where not("root_author$0"."name" = ? and coalesce("root_author$0"."is_public" = ?, false))
				`,
				parameters: ['zzz', true],
				response: { rows: [{ root_id: testUuid(1) }] },
			},
		],
		return: {
			data: {
				listArticle: [{ id: testUuid(1) }],
			},
		},
	})
})

test('not over a deeper hop tests the read predicate of every hop on the path', async () => {
	await execute({
		schema,
		permissions,
		variables: {},
		query: GQL`
        query {
          listArticle(filter: { author: { not: { company: { name: { eq: "zzz" } } } } }) {
            id
          }
        }`,
		executes: [
			{
				sql: SQL`
					select "root_"."id" as "root_id"
					from "public"."article" as "root_"
					${authorJoin}
					left join "public"."company" as "root_author$0_company$0" on "root_author$0"."company_id" = "root_author$0_company$0"."id"
					where not("root_author$0_company$0"."name" = ? and coalesce("root_author$0_company$0"."is_public" = ?, false)
						and coalesce("root_author$0"."is_public" = ?, false))
				`,
				parameters: ['zzz', true, true],
				response: { rows: [{ root_id: testUuid(1) }] },
			},
		],
		return: {
			data: {
				listArticle: [{ id: testUuid(1) }],
			},
		},
	})
})

test('not inside a has-many hop keeps the target read predicate outside the negation', async () => {
	await execute({
		schema,
		permissions,
		variables: {},
		query: GQL`
        query {
          listAuthor(filter: { books: { not: { note: { eq: "zzz" } } } }) {
            id
          }
        }`,
		executes: [
			{
				sql: SQL`
					select "root_"."id" as "root_id"
					from "public"."author" as "root_"
					where exists (select 1 from "public"."book" as "root_books$"
						where "root_"."id" = "root_books$"."author_id" and not("root_books$"."note" = ?) and "root_books$"."note" != ?)
					and "root_"."is_public" = ?
				`,
				parameters: ['zzz', 'hidden', true],
				response: { rows: [{ root_id: testUuid(1) }] },
			},
		],
		return: {
			data: {
				listAuthor: [{ id: testUuid(1) }],
			},
		},
	})
})

test('a predicate hop and a filter hop through the same relation do not share the join', async () => {
	// Article readable only through its author's name (as-definer, plain join); the user filter on the same
	// relation reads through the guarded source. Sharing one guarded join would apply the reader's Author
	// guard to the definer's rule.
	const definerPermissions: Acl.Permissions = {
		...permissions,
		Article: {
			predicates: { viaAuthor: { author: { name: { notEq: 'secret' } } } },
			operations: { read: { id: 'viaAuthor', title: 'viaAuthor', author: 'viaAuthor' } },
		},
	}
	await execute({
		schema,
		permissions: definerPermissions,
		variables: {},
		query: GQL`
        query {
          listArticle(filter: { author: { name: { eq: "zzz" } } }) {
            id
          }
        }`,
		executes: [
			{
				sql: SQL`
					select "root_"."id" as "root_id"
					from "public"."article" as "root_"
					left join (select "root_author$".* from "public"."author" as "root_author$" where "root_author$"."is_public" = ?) as "root_author$"
						on "root_"."author_id" = "root_author$"."id"
					left join "public"."author" as "root_author" on "root_"."author_id" = "root_author"."id"
					where "root_author$"."name" = ? and "root_author"."name" != ?
				`,
				parameters: [true, 'zzz', 'secret'],
				response: { rows: [{ root_id: testUuid(1) }] },
			},
		],
		return: {
			data: {
				listArticle: [{ id: testUuid(1) }],
			},
		},
	})
})

test('a filter hop whose read guard the row predicate implies shares the predicate join', async () => {
	// The Article read predicate makes every returned article's author public, so the author read guard holds on
	// every author the filter can reach and the hop reads the plain table the predicate already joins.
	const definerPermissions: Acl.Permissions = {
		...permissions,
		Article: {
			predicates: { viaAuthor: { author: { isPublic: { eq: true } } } },
			operations: { read: { id: 'viaAuthor', title: 'viaAuthor', author: 'viaAuthor' } },
		},
	}
	await execute({
		schema,
		permissions: definerPermissions,
		variables: {},
		query: GQL`
        query {
          listArticle(filter: { author: { not: { name: { eq: "zzz" } } } }) {
            id
          }
        }`,
		executes: [
			{
				sql: SQL`
					select "root_"."id" as "root_id"
					from "public"."article" as "root_"
					left join "public"."author" as "root_author" on "root_"."author_id" = "root_author"."id"
					where not("root_author"."name" = ?) and "root_author"."is_public" = ?
				`,
				parameters: ['zzz', true],
				response: { rows: [{ root_id: testUuid(1) }] },
			},
		],
		return: {
			data: {
				listArticle: [{ id: testUuid(1) }],
			},
		},
	})
})

test('relation absence without a read predicate keeps the FK shortcut', async () => {
	await execute({
		schema,
		permissions: openPermissions,
		variables: {},
		query: GQL`
        query {
          listArticle(filter: { author: { id: { isNull: true } } }) {
            id
          }
        }`,
		executes: [
			{
				sql: SQL`
					select "root_"."id" as "root_id"
					from "public"."article" as "root_"
					where "root_"."author_id" is null
				`,
				parameters: [],
				response: { rows: [{ root_id: testUuid(1) }] },
			},
		],
		return: {
			data: {
				listArticle: [{ id: testUuid(1) }],
			},
		},
	})
})

test('relation absence is evaluated together with the read predicate of the target', async () => {
	await execute({
		schema,
		permissions,
		variables: {},
		query: GQL`
        query {
          listArticle(filter: { author: { id: { isNull: true } } }) {
            id
          }
        }`,
		executes: [
			{
				sql: SQL`
					select "root_"."id" as "root_id" from "public"."article" as "root_"
					left join "public"."author" as "root_author$0" on "root_"."author_id" = "root_author$0"."id"
					where "root_author$0"."id" is null and coalesce("root_author$0"."is_public" = ?, false)
				`,
				parameters: [true],
				response: { rows: [{ root_id: testUuid(1) }] },
			},
		],
		return: {
			data: {
				listArticle: [{ id: testUuid(1) }],
			},
		},
	})
})

test('a negated isNull is evaluated under the read predicate of the target', async () => {
	await execute({
		schema,
		permissions,
		variables: {},
		query: GQL`
        query {
          listArticle(filter: { not: { author: { or: [{ id: { isNull: true } }, { name: { eq: "x" } }] } } }) {
            id
          }
        }`,
		executes: [
			{
				sql: SQL`
					select "root_"."id" as "root_id" from "public"."article" as "root_"
					left join "public"."author" as "root_author$0" on "root_"."author_id" = "root_author$0"."id"
					where not(("root_author$0"."id" is null and coalesce("root_author$0"."is_public" = ?, false) or "root_author$0"."name" = ? and coalesce("root_author$0"."is_public" = ?, false)))
				`,
				parameters: [true, 'x', true],
				response: { rows: [{ root_id: testUuid(1) }] },
			},
		],
		return: {
			data: {
				listArticle: [{ id: testUuid(1) }],
			},
		},
	})
})

test('the deprecated null operator is evaluated together with the read predicate of the target', async () => {
	await execute({
		schema,
		permissions,
		variables: {},
		query: GQL`
        query {
          listArticle(filter: { author: { and: [{ not: { name: { null: true } } }] } }) {
            id
          }
        }`,
		executes: [
			{
				sql: SQL`
					select "root_"."id" as "root_id" from "public"."article" as "root_"
					left join "public"."author" as "root_author$0" on "root_"."author_id" = "root_author$0"."id"
					where not("root_author$0"."name" is null and coalesce("root_author$0"."is_public" = ?, false))
				`,
				parameters: [true],
				response: { rows: [{ root_id: testUuid(1) }] },
			},
		],
		return: {
			data: {
				listArticle: [{ id: testUuid(1) }],
			},
		},
	})
})

test('a read predicate without any condition does not restrict isNull', async () => {
	await execute({
		schema,
		permissions: {
			...permissions,
			Author: { ...permissions.Author, predicates: { pub: { name: {} } } },
		},
		variables: {},
		query: GQL`
        query {
          listArticle(filter: { author: { name: { isNull: true } } }) {
            id
          }
        }`,
		executes: [
			{
				sql: SQL`
					select "root_"."id" as "root_id"
					from "public"."article" as "root_"
					left join "public"."author" as "root_author$0" on "root_"."author_id" = "root_author$0"."id"
					where "root_author$0"."name" is null
				`,
				parameters: [],
				response: { rows: [{ root_id: testUuid(1) }] },
			},
		],
		return: {
			data: {
				listArticle: [{ id: testUuid(1) }],
			},
		},
	})
})
