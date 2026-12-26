// A kit application on Cloudflare over Postgres (`cloudflare-postgres-*.test.ts`): one dimension table, a write that
// kicks a job, a write that puts a file, a read, the jobs and a relay, served by the Worker over Hyperdrive.

import { app } from './src/app-kit'
import { fanout, hook, nested1, nested2, nested3, notes, overrun, stall1, stall2, stall3, stall4, tally } from './src/notes/endpoints'

export const contract = app.contract((c) => ({
	api: c.rpc('/api', { notes }),
	hook,
	fanout,
	health: c.health('/healthz'),
	files: { attachments: c.files({ maxBytes: 4096, types: ['text/plain'] }) },
	jobs: { tally, stall1, stall2, stall3, stall4, nested1, nested2, nested3, overrun },
}))
