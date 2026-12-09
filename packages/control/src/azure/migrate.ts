// An Azure installation's migrations: a one-off job before Control's app is updated will run
// `bun packages/control/src/azure/migrate.ts`.

import { runMigrationProcess } from '../bun/migrate'

if (import.meta.main) runMigrationProcess()
