// An Azure installation's Control process: its container app's command will run `bun packages/control/src/azure/server.ts`.

import { runControlServer } from '../bun/server'
import { createRuntime } from './runtime'

export { startControlServer } from '../bun/server'

if (import.meta.main) runControlServer(createRuntime)
