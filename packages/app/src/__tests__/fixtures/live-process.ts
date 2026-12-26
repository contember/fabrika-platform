// A process of its own with a hub of live connections (ADR-0105) over Postgres `NOTIFY`, for a test that runs two of
// them: a handshake is admitted as the person its address names, `POST /publish` and `POST /remove` are what the
// application's own code does. It prints its port, and ends when its input does.

import { openPostgresChannel } from '@fabrika/db/postgres'
import { z } from 'zod/v4'
import { BunLive, type LiveSocketData } from '../../live/bun'
import { LiveKeys } from '../../live/grant'
import { admitted } from './live-admitted'
import { RULES } from './live-room-rules'

const { url, channel, key } = z.object({ url: z.string(), channel: z.string(), key: z.string() }).parse(JSON.parse(process.argv[2] ?? '{}'))
const keys = new LiveKeys([Buffer.from(key, 'base64url')], '')
const live = new BunLive({
	keys,
	release: null,
	channel: () => openPostgresChannel({ url, channel }),
})
live.present(RULES)
const server = Bun.serve<LiveSocketData>({
	port: 0,
	hostname: '127.0.0.1',
	async fetch(request) {
		const { pathname } = new URL(request.url)
		if (request.method === 'POST') {
			const name = await request.text()
			if (pathname === '/publish') await live.publish({ ids: [name], topics: keys.published([name]), at: Date.now(), origin: null })
			else await live.remove([{ principal: name }], Date.now())
			return new Response(null, { status: 204 })
		}
		const { caller, protocol } = admitted(request.url)
		const response = await live.open(request, caller, protocol).catch(() => new Response(null, { status: 503 }))
		return live.upgraded(request) ? undefined : response
	},
	websocket: live.websocket,
})
live.serve(server)
console.log(server.port)
await Bun.stdin.text()
await live.stop()
await server.stop(true)
