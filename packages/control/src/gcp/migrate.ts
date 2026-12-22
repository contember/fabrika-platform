// A Google Cloud installation's migrations: Control's container runs `bun packages/control/src/gcp/migrate.ts` before its
// server at every start.

import { runMigrationProcess } from '../bun/migrate'

if (import.meta.main) runMigrationProcess()
