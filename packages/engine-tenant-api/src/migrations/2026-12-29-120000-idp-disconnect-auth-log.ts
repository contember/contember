import { MigrationBuilder } from '@contember/database-migrations'

// All pending migrations run in one transaction, which cannot use the value yet. None of them does.
const sql = `
ALTER TYPE "auth_log_type" ADD VALUE IF NOT EXISTS 'idp_disconnect';
`

export default async function(builder: MigrationBuilder) {
	builder.sql(sql)
}
