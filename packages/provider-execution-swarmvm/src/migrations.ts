import { definePostgresMigrationPlan, readPostgresMigrationBundle } from '@fabrika/platform-node'
import { fileURLToPath } from 'node:url'

export function swarmVmMigrationBundle() {
	return readPostgresMigrationBundle({
		name: 'execution-swarmvm',
		directory: fileURLToPath(new URL('../migrations/', import.meta.url)),
		files: ['0001-custody.sql'],
	})
}

export function swarmVmMigrationPlan() {
	return definePostgresMigrationPlan({
		ledgerTable: 'execution_swarmvm_schema_migrations',
		lockKey: 47201931,
		bundles: [swarmVmMigrationBundle()],
	})
}
