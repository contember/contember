import { MigrationBuilder } from '@contember/database-migrations'

// With a default, so an older engine that shares the database during a rolling deploy can still save the schema.
const sql = `
ALTER TABLE "schema" ADD COLUMN "has_state" BOOLEAN NOT NULL DEFAULT FALSE;
`

export default async function(builder: MigrationBuilder) {
	builder.sql(sql)
}
