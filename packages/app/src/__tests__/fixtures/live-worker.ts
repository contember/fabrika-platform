// The Worker of `live-workerd.test.ts`: an application whose every handshake is admitted, over the hub's real object.

import { bindingLive, FabrikaLiveObject, type LiveObjectState, withLiveSocket } from '../../cloudflare/live'
import { callerSchema, changeSchema, endsSchema } from '../../live/port'
import { admitted } from './live-admitted'
import { RULES } from './live-room-rules'

/** Says when the object comes into memory, which it does again after it slept, and when it is woken or writes an alarm. */
export class FabrikaLive extends FabrikaLiveObject {
	constructor(state: LiveObjectState, env: Readonly<Record<string, unknown>>) {
		const { storage } = state
		super(
			{
				storage: {
					sql: storage.sql,
					getAlarm: () => storage.getAlarm(),
					setAlarm: (at) => {
						console.log('live: alarm set')
						return storage.setAlarm(at)
					},
				},
				acceptWebSocket: (socket, tags) => state.acceptWebSocket(socket, tags),
				getWebSockets: (tag) => state.getWebSockets(tag),
				setWebSocketAutoResponse: (pair) => state.setWebSocketAutoResponse(pair),
				getWebSocketAutoResponseTimestamp: (socket) => state.getWebSocketAutoResponseTimestamp(socket),
				blockConcurrencyWhile: (callback) => state.blockConcurrencyWhile(callback),
			},
			env,
			env['ROOMS'] === 'yes' ? RULES : null,
		)
		console.log('live: constructed')
	}

	override alarm(): void {
		console.log('live: alarm')
		super.alarm()
	}
}

export default {
	async fetch(request: Request, env: Readonly<Record<string, unknown>>): Promise<Response> {
		const { live } = bindingLive(env)
		if (live === undefined) return new Response(null, { status: 503 })
		const { pathname, searchParams } = new URL(request.url)
		const connection = searchParams.get('connection') ?? undefined
		switch (pathname) {
			case '/':
				return new Response('up')
			case '/renew':
				return Response.json(await live.renew(connection ?? '', callerSchema.parse(await request.json())))
			case '/remove':
				await live.remove(endsSchema.parse(await request.json()), Number(searchParams.get('at')))
				return Response.json(true)
			case '/publish':
				await live.publish(changeSchema.parse(await request.json()))
				return Response.json(true)
			default: {
				const { caller, protocol } = admitted(request.url)
				return await withLiveSocket(request, await live.open(request, caller, protocol), env)
			}
		}
	},
}
