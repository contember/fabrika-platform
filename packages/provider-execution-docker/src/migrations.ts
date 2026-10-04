import { definePostgresMigrationPlan, readPostgresMigrationBundle } from '@fabrika/platform-node/postgres-migrations'
import { join } from 'node:path'

export function dockerExecutionMigrationBundle() {
	return readPostgresMigrationBundle({
		name: 'execution-docker',
		directory: join(import.meta.dir, '..', 'migrations'),
		files: ['0001-custody.sql'],
	})
}

export function dockerExecutionPostgresMigrationPlan() {
	return definePostgresMigrationPlan({
		ledgerTable: 'execution_docker_schema_migrations',
		lockKey: 174931201,
		bundles: [dockerExecutionMigrationBundle()],
	})
}
