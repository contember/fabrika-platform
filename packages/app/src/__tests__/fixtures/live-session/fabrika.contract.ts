// Procedures only a live session reaches (ADR-0104), as an application declares them: read by the static reader and
// compiled from the evaluated module alike.

import { app } from './src/app-kit'
import { mail, scripts } from './src/endpoints'

export const contract = app.contract((c) => ({
	api: c.rpc('/api', { mail }),
	tools: c.rpc('/tools', { scripts }),
	identify: c.spa('/identify', { dir: 'dist/identify', access: { public: true } }),
	health: c.health('/healthz'),
}))
