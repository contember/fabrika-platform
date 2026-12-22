// A Google Cloud installation's Control process: its container's command will run `bun packages/control/src/gcp/server.ts`.

import { runControlServer } from '../bun/server'
import { createRuntime } from './runtime'

export { startControlServer } from '../bun/server'

if (import.meta.main) runControlServer(createRuntime)
