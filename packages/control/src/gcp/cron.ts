// A Google Cloud installation's maintenance pass: a CronJob will run `bun packages/control/src/gcp/cron.ts`.

import { runMaintenanceProcess } from '../bun/cron'
import { createRuntime } from './runtime'

if (import.meta.main) runMaintenanceProcess(createRuntime)
