// The hub's Durable Object (ADR-0105) over a state of the test's own, with a clock that can be moved: whom it answers,
// what it leaves beside a socket for a release after it, and how often its connections wake it, which is what they cost.

import { FABRIKA_LIVE_KEYS, FABRIKA_PROXY_SECRET, LIVE_SOCKET_PATH, PROXY_SECRET_HEADER } from '@fabrika/auth-core'
import { Database } from 'bun:sqlite'
import { afterAll, afterEach, beforeAll, describe, expect, setSystemTime, spyOn, test } from 'bun:test'
import { bindingLive, FabrikaLiveObject, type LiveObjectSocket, type LiveObjectState, withLiveSocket } from '../cloudflare/live'
import type { LiveCaller } from '../live/hub'
import type { LivePort } from '../live/port'
import { LIVE_CLOSE, LIVE_LIMITS, parseServerFrame } from '../live/protocol'
import type { RoomRules } from '../live/rooms'
import { caller, grantOf, keys, liveKey } from './fixtures/live-pages'
import { RULES } from './fixtures/live-room-rules'
import { roomOf, ticketOf } from './fixtures/live-rooms'

class ObjectSide implements LiveObjectSocket {
	readyState = 1
	readonly frames: string[] = []
	closed: number | null = null
	#attachment: string | undefined
	accept(): void {}

	send(text: string): void {
		const parsed = parseServerFrame(text)
		this.frames.push(parsed.kind === 'frame' ? parsed.frame.type : text)
	}

	close(code = 1005): void {
		this.readyState = 2
		this.closed ??= code
	}

	serializeAttachment(value: unknown): void {
		this.#attachment = JSON.stringify(value)
		if (Buffer.byteLength(this.#attachment) > 16_384) throw new Error('the attachment is too large')
	}

	deserializeAttachment(): unknown {
		return this.#attachment === undefined ? null : JSON.parse(this.#attachment)
	}
}

/** What stays when the object sleeps: its storage, its alarm and its sockets. */
class State implements LiveObjectState {
	readonly #db = new Database(':memory:')
	readonly sockets: { readonly socket: LiveObjectSocket; readonly tags: readonly string[] }[] = []
	alarm: number | null = null
	alarmsSet = 0
	readonly storage = {
		sql: {
			exec: (query: string, ...bindings: (string | number)[]) => ({
				toArray: () => this.#db.query<Record<string, unknown>, (string | number)[]>(query).all(...bindings),
			}),
		},
		setAlarm: (at: number) => {
			this.alarm = at
			this.alarmsSet++
			return Promise.resolve()
		},
		getAlarm: () => Promise.resolve(this.alarm),
	}

	acceptWebSocket(socket: LiveObjectSocket, tags: string[]): void {
		this.sockets.push({ socket, tags })
	}

	getWebSockets(tag?: string): LiveObjectSocket[] {
		return this.sockets.filter(({ tags }) => tag === undefined || tags.includes(tag)).map(({ socket }) => socket)
	}

	setWebSocketAutoResponse(): void {}

	getWebSocketAutoResponseTimestamp(): Date | null {
		return null
	}

	blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T> {
		return callback()
	}
}

const SECRET = 'the-secret-of-an-environment-0123456789'
const ENV = { [FABRIKA_PROXY_SECRET]: SECRET, [FABRIKA_LIVE_KEYS]: liveKey(7).toString('base64url'), FABRIKA_RELEASE: 'v1' }

/** The sockets the test's runtime made, newest last. */
const made: ObjectSide[] = []
const before = { pair: Reflect.get(globalThis, 'WebSocketPair'), response: Reflect.get(globalThis, 'WebSocketRequestResponsePair') }
beforeAll(() => {
	class Pair {
		readonly 0 = {}
		readonly 1 = new ObjectSide()
		constructor() {
			made.push(this[1])
		}
	}
	Object.assign(globalThis, { WebSocketPair: Pair, WebSocketRequestResponsePair: class {} })
})
afterAll(() => {
	Object.assign(globalThis, { WebSocketPair: before.pair, WebSocketRequestResponsePair: before.response })
})
afterEach(() => {
	setSystemTime()
	made.length = 0
})

/** An environment whose Worker reaches the object; `sleep` drops its memory and nothing else, and wakes it as `env` says. */
async function environment(rules: RoomRules | null = null) {
	const state = new State()
	let object = new FabrikaLiveObject(state, ENV, rules)
	await Promise.resolve()
	let calls = 0
	const env = {
		...ENV,
		FABRIKA_LIVE: {
			idFromName: (name: string) => name,
			get: () => ({
				fetch: (request: Request) => {
					calls++
					return object.fetch(request)
				},
			}),
		},
	}
	const { live } = bindingLive(env)
	if (live === undefined) throw new Error('no hub')
	return {
		state,
		live,
		calls: () => calls,
		object: () => object,
		env,
		open: (port: LivePort, person: string) => opened(port, env, caller(person)),
		async sleep(env: Readonly<Record<string, unknown>> = ENV) {
			object = new FabrikaLiveObject(state, env, rules)
			await Promise.resolve()
		},
	}
}

async function opened(
	live: LivePort,
	env: Readonly<Record<string, unknown>>,
	who: LiveCaller,
): Promise<{ readonly socket: ObjectSide; readonly id: string }> {
	const request = new Request(`https://app.test${LIVE_SOCKET_PATH}?v=1`, { headers: { upgrade: 'websocket' } })
	const answer = await withLiveSocket(request, await live.open(request, who, '1'), env)
	expect(answer.status).toBe(101)
	const socket = made.at(-1)
	if (socket === undefined) throw new Error('no socket')
	const kept = socket.deserializeAttachment()
	return { socket, id: typeof kept === 'object' && kept !== null && 'id' in kept ? String(kept.id) : '' }
}

describe('the object', () => {
	test('answers its own Worker only, and nobody without its secret or its keys', async () => {
		const ask = async (env: Readonly<Record<string, unknown>>, secret: string | null) => {
			const object = new FabrikaLiveObject(new State(), env)
			const headers = new Headers(secret === null ? [] : [[PROXY_SECRET_HEADER, secret]])
			return (await object.fetch(
				new Request('https://live.invalid/', { method: 'POST', headers, body: '{"kind":"remove","at":1,"ends":[{"principal":"ada"}]}' }),
			)).status
		}
		expect(await ask(ENV, SECRET)).toBe(200)
		for (const secret of [null, '', 'another']) expect(await ask(ENV, secret)).toBe(404)
		expect(await ask({ ...ENV, [FABRIKA_LIVE_KEYS]: undefined }, SECRET)).toBe(404)
		expect(await ask({ ...ENV, [FABRIKA_PROXY_SECRET]: undefined }, '')).toBe(404)
	})

	test('an application whose platform bound no hub, or gave no keys, has none', () => {
		expect(bindingLive({ FABRIKA_LIVE: {} })).toEqual({})
		expect(bindingLive({ [FABRIKA_LIVE_KEYS]: liveKey(7).toString('base64url') })).toEqual({})
	})

	test('a hub that slept ends what is over before it says anything, though its alarm is late', async () => {
		const place = await environment()
		const { socket } = await place.open(place.live, 'ada')
		place.object().webSocketMessage(socket, JSON.stringify({ type: 'sub', grants: [grantOf('ada', ['a'])] }))
		setSystemTime(Date.now() + LIVE_LIMITS.admittedMs)
		await place.sleep()
		await place.live.publish({ ids: ['1'], topics: keys.published(['a']), at: Date.now(), origin: null })
		expect([socket.closed, socket.frames]).toEqual([LIVE_CLOSE.expired, ['hello']])
	})

	test('a connection another release wrote down in a way this one cannot read is sent to connect again', async () => {
		const place = await environment()
		const { socket } = await place.open(place.live, 'ada')
		const { socket: whole } = await place.open(place.live, 'ada')
		socket.serializeAttachment({ person: 'ada' })
		await place.live.remove([{ principal: 'bob' }], Date.now())
		expect(await place.live.renew('x', caller('ada'))).toBe(false)
		await place.live.publish({ ids: ['1'], topics: keys.published(['a']), at: Date.now(), origin: null })
		expect([socket.closed, whole.closed]).toEqual([LIVE_CLOSE.restart, null])
	})

	test('a deploy sends the pages to connect again, which is how they learn of the release; the same release leaves them', async () => {
		const place = await environment()
		const { socket } = await place.open(place.live, 'ada')
		await place.sleep()
		expect(socket.closed).toBeNull()
		await place.sleep({ ...ENV, FABRIKA_RELEASE: 'v2' })
		expect(socket.closed).toBe(LIVE_CLOSE.restart)
		const { socket: again } = await place.open(place.live, 'ada')
		await place.sleep({ ...ENV, FABRIKA_RELEASE: 'v2' })
		expect(again.closed).toBeNull()
	})

	test('one that wakes without its keys leaves no page open that it cannot serve', async () => {
		const place = await environment()
		const { socket } = await place.open(place.live, 'ada')
		await place.sleep({ ...ENV, [FABRIKA_LIVE_KEYS]: undefined })
		expect(socket.closed).toBe(LIVE_CLOSE.restart)
	})

	test('a hub that slept still refuses a handshake decided before the application ended its person', async () => {
		const place = await environment()
		const at = Date.now()
		await place.live.remove([{ principal: 'ada' }], at)
		await place.sleep()
		const decided = async (askedAt: number) => (await opened(place.live, place.env, caller('ada', { askedAt }))).socket.closed
		expect(await decided(at + LIVE_LIMITS.clocksMs)).toBe(LIVE_CLOSE.removed)
		expect(await decided(at + LIVE_LIMITS.clocksMs + 1)).toBeNull()
	})

	test('one that fails or does not answer is no failure of the application, and keeps nobody waiting', async () => {
		const log = spyOn(console, 'error').mockImplementation(() => {})
		try {
			for (const fetch of [() => Promise.reject(new Error('its code was replaced')), () => new Promise(() => undefined)]) {
				const env = { ...ENV, FABRIKA_LIVE: { idFromName: (name: string) => name, get: () => ({ fetch }) } }
				const { live } = bindingLive(env, 20)
				if (live === undefined) throw new Error('no hub')
				await expect(live.renew('x', caller('ada'))).rejects.toMatchObject({ reason: 'live_unavailable', status: 503 })
				await expect(live.remove([{ principal: 'ada' }], Date.now())).rejects.toMatchObject({ reason: 'live_unavailable' })
				const request = new Request(`https://app.test${LIVE_SOCKET_PATH}?v=1`, { headers: { upgrade: 'websocket' } })
				expect((await withLiveSocket(request, await live.open(request, caller('ada'), '1'), env, 20)).status).toBe(503)
			}
			expect(log).toHaveBeenCalledTimes(6)
		} finally {
			log.mockRestore()
		}
	})

	test('tells whom a closed page left alone in a room, and knows who is there and who looks after it slept', async () => {
		const place = await environment(RULES)
		const pages: ObjectSide[] = []
		for (const person of ['ann', 'bob']) {
			const { socket } = await place.open(place.live, person)
			for (const frame of [{ type: 'page', visible: true }, { type: 'room', op: 'join', room: roomOf('1'), grant: ticketOf(person) }]) {
				place.object().webSocketMessage(socket, JSON.stringify(frame))
			}
			pages.push(socket)
		}
		const [ann, bob] = pages
		if (ann === undefined || bob === undefined) throw new Error('no pages')
		await place.sleep()
		expect(await place.live.visible(['ann', 'bob', 'cyd'])).toEqual(['ann', 'bob'])
		expect(JSON.parse(ann.frames.at(-1) ?? '')).toMatchObject({ type: 'room', op: 'state', others: [{ principal: 'bob' }] })
		place.object().webSocketClose(bob)
		expect(JSON.parse(ann.frames.at(-1) ?? '')).toMatchObject({ type: 'room', op: 'state', others: [] })
		expect(await place.live.visible(['ann', 'bob'])).toEqual(['ann'])
	})

	test('a page that says goodbye is answered, and told nothing more', async () => {
		const place = await environment()
		const { socket, id } = await place.open(place.live, 'ada')
		socket.readyState = 2
		place.object().webSocketClose(socket)
		expect(socket.closed).toBe(1000)
		expect(await place.live.renew(id, caller('ada'))).toBe(false)
	})
})

describe('what it costs', () => {
	/** An hour of `people` with one page each, which renew when asked. */
	const hour = async (people: number) => {
		const start = Date.now()
		setSystemTime(start)
		const place = await environment()
		const pages: { readonly socket: ObjectSide; readonly id: string; readonly person: string }[] = []
		for (let index = 0; index < people; index++) pages.push({ person: `p${index}`, ...(await place.open(place.live, `p${index}`)) })
		const [calls, set] = [place.calls(), place.state.alarmsSet]
		let alarms = 0
		while (place.state.alarm !== null && place.state.alarm < start + 3_600_000) {
			setSystemTime(place.state.alarm)
			place.state.alarm = null
			await place.sleep()
			place.object().alarm()
			alarms++
			for (const { socket, id, person } of pages) {
				if (socket.frames.at(-1) === 'renew') expect(await place.live.renew(id, caller(person))).toBe(true)
			}
		}
		expect(pages.every(({ socket }) => socket.closed === null)).toBe(true)
		return { renewals: (place.calls() - calls) / people, alarms: alarms / people, alarmsSet: (place.state.alarmsSet - set) / people }
	}

	// The numbers ADR-0105 counts with, an hour and a connection: 160 renewals, and what wakes the hub to ask for them.
	test('a renewal every 20 to 25 seconds; one page alone wakes the hub twice for each, thirty share their alarms', async () => {
		const alone = await hour(1)
		const thirty = await hour(30)
		for (const { renewals } of [alone, thirty]) {
			expect(renewals).toBeGreaterThan(144)
			expect(renewals).toBeLessThan(181)
		}
		expect(alone.alarms).toBeLessThanOrEqual(alone.renewals * 2)
		expect(thirty.alarms).toBeLessThan(80)
		for (const { alarms, alarmsSet } of [alone, thirty]) expect(alarmsSet).toBeLessThanOrEqual(alarms + 1)
	})

	test('nobody connected: no alarm is left', async () => {
		const place = await environment()
		const { socket } = await place.open(place.live, 'ada')
		place.object().webSocketClose(socket)
		socket.readyState = 3
		place.state.alarm = null
		place.object().alarm()
		expect(place.state.alarm).toBeNull()
	})
})
