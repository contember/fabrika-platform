import type { SqlDatabase } from '@fabrika/platform'
import { PostgresDatabase } from '@fabrika/platform-node'
import { SOURCE_MUTATION_MIGRATIONS } from './mutation-store'
import { ZEROPS_PREPARED_CANDIDATE_MIGRATIONS } from './prepared-candidate'
import { SOURCE_REVISION_BINDING_MIGRATIONS } from './revision-binding'

/** Explicit operator installer. Runtime construction and public mutation requests never install revision-binding DDL. */
export async function applySourceMigrations(database: SqlDatabase): Promise<void> {
	for (const migration of [...SOURCE_MUTATION_MIGRATIONS, ...SOURCE_REVISION_BINDING_MIGRATIONS, ...ZEROPS_PREPARED_CANDIDATE_MIGRATIONS]) {
		await database.batch(migration.statements.map(statement => database.prepare(statement)))
	}
}

if (import.meta.main) {
	const url = process.env['FABRIKA_SOURCE_DATABASE_URL']
	if (url === undefined || url.length === 0) throw new Error('FABRIKA_SOURCE_DATABASE_URL is required')
	const database = PostgresDatabase.connect(url, { max: 1 })
	try {
		await applySourceMigrations(database)
		console.info('source migrations applied')
	} catch {
		console.error('source migrations failed')
		process.exitCode = 1
	} finally {
		await database.close()
	}
}
