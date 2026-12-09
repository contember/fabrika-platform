// An Azure installation's maintenance pass: a scheduled job will run `bun packages/control/src/azure/cron.ts`.

import { runMaintenanceProcess } from '../bun/cron'
import { createRuntime } from './runtime'

if (import.meta.main) runMaintenanceProcess(createRuntime)
