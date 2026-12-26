// Actions held through a relation only, as an application declares and uses them: read by the static reader and compiled
// from the evaluated module alike.

import { app } from './src/app-kit'
import { mail } from './src/endpoints'
import { sync } from './src/sync'

export const contract = app.contract((c) => ({
	api: c.rpc('/api', { mail }),
	health: c.health('/healthz'),
	jobs: { sync },
}))
