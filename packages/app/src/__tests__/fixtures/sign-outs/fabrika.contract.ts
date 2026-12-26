// An application that signs its people out everywhere (ADR-0104 §6), as an application declares it: read by the static
// reader and compiled from the evaluated module alike.

import { app } from './src/app-kit'
import { account, assistant, people } from './src/endpoints'
import { follow, idle } from './src/jobs'

export const contract = app.contract((c) => ({
	api: c.rpc('/api', { account, people }),
	agents: c.rpc('/agents', { assistant }),
	health: c.health('/healthz'),
	jobs: { follow, idle },
}))
