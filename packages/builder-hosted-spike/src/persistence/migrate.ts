import type { SqlDatabase } from '@fabrika/platform'
import {
	applyPostgresMigrations,
	definePostgresMigrationPlan,
	platformNodePostgresMigrationBundle,
	readPostgresMigrationBundle,
} from '@fabrika/platform-node'

export function builderMigrationPlan() {
	return definePostgresMigrationPlan({
		ledgerTable: 'builder_schema_migrations',
		lockKey: 8537126409,
		bundles: [
			platformNodePostgresMigrationBundle(['0001_jobs.sql']),
			readPostgresMigrationBundle({ name: 'builder', directory: `${import.meta.dir}/migrations` }),
		],
	})
}

/** Use a dedicated max:1 Postgres connection; migration locks are session-scoped. */
export async function migrateBuilder(db: SqlDatabase): Promise<string[]> {
	return applyPostgresMigrations(db, builderMigrationPlan())
}
