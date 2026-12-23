// A Google Cloud installation's migrations: a Job before Control's Deployment is updated will run
// `bun packages/control/src/gcp/migrate.ts`.

import { runMigrationProcess } from '../bun/migrate'

if (import.meta.main) runMigrationProcess()
