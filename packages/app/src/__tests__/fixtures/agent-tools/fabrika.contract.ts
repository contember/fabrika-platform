// An application an agent uses through MCP tools (ADR-0109), as one declares them: read by the static reader, compiled
// from the evaluated module, and served behind both proxies by the tests that call a tool.

import { app } from './src/app-kit'
import { tasks } from './src/endpoints'

export const contract = app.contract((c) => ({
	api: c.rpc('/api', { tasks }),
	health: c.health('/healthz'),
	app: c.spa('/', { dir: 'dist/app', access: { member: true } }),
}))
