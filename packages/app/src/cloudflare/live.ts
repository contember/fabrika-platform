// The hub of an environment's live connections on Cloudflare (ADR-0105): a Durable Object of its own, `live` in every
// environment, so the pages that wait for news keep no other object awake. Its sockets hibernate: while nothing
// happens the object is in no memory and costs nothing, and what a connection is stays with its socket. The
// application decides who may connect, wherever it runs; its Worker then opens the socket here.

import { FABRIKA_CONTRACT_DIGEST, FABRIKA_LIVE_KEYS, FABRIKA_PROXY_SECRET, LIVE_SOCKET_PATH, PROXY_SECRET_HEADER } from '@fabrika/auth-core'
import { createHash, timingSafeEqual } from 'node:crypto'
import { z } from 'zod/v4'
import { parseEncodedArtifact } from '../contract/artifact-schema.js'
import { proxySecretDigest } from '../implement/hop.js'
import { type LiveKeys, readLiveKeys } from '../live/grant.js'
import { type HubSocket, type LiveCaller, type LiveConnection, LiveHub } from '../live/hub.js'
import { type RunSql, SqlChangeLog } from '../live/log.js'
import { callerSchema, changeSchema, endsSchema, LIVE_LOOK_MS, LIVE_TELL_MS, type LivePort, liveUnavailable } from '../live/port.js'
import { LIVE_CLOSE, LIVE_PING, LIVE_PONG, unpackTopics } from '../live/protocol.js'
import { type RoomRules, roomRules, seatSchema } from '../live/rooms.js'
import { proxySecretOf } from './bindings.js'
import { boundObject } from './bound-object.js'
import { assertObjectJurisdiction } from './jurisdiction.js'
import { CLOUDFLARE_LIVE_BINDING } from './names.js'

/** What the object needs of a server's WebSocket; workerd's fits it. */
export interface LiveObjectSocket {
	readonly readyState: number
	send(text: string): void
	close(code?: number, reason?: string): void
	serializeAttachment(value: unknown): void
	deserializeAttachment(): unknown
}

/** What the object needs of its `DurableObjectState`. */
export interface LiveObjectState {
	readonly storage: {
		readonly sql: { exec(query: string, ...bindings: (string | number)[]): { toArray(): Record<string, unknown>[] } }
		setAlarm(at: number): Promise<void>
		getAlarm(): Promise<number | null>
	}
	/** When the page's last ping was answered without the object. */
	getWebSocketAutoResponseTimestamp(socket: LiveObjectSocket): Date | null
	acceptWebSocket(socket: LiveObjectSocket, tags: string[]): void
	getWebSockets(tag?: string): LiveObjectSocket[]
	setWebSocketAutoResponse(pair: unknown): void
	blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>
}

/** The one object of an environment that holds its connections. */
const LIVE_OBJECT = 'live'
/** Whom the application admitted, on its answer to its own Worker and on the Worker's handshake with the hub. */
export const LIVE_ADMITTED_HEADER = 'x-fabrika-live-admitted'
/** `WebSocket.OPEN`: one that is closing is nobody's any more. */
const OPEN = 1

const admittedSchema = z.object({ caller: callerSchema, protocol: z.string().nullable() })

const callSchema = z.discriminatedUnion('kind', [
	z.object({ kind: z.literal('renew'), connection: z.string(), caller: callerSchema }),
	z.object({ kind: z.literal('remove'), at: z.number(), ends: endsSchema }),
	z.object({ kind: z.literal('publish'), change: changeSchema }),
	z.object({ kind: z.literal('visible'), principals: z.array(z.string()) }),
])
type LiveCall = z.output<typeof callSchema>

const answerSchema = z.object({ ok: z.boolean() })
const lookSchema = z.object({ visible: z.array(z.string()) })

// ─── The application's side ──────────────────────────────────────────

/**
 * The hub as the application reaches it, or nothing where the platform bound none or wrote no keys: an older platform,
 * or a contract without `realtime`. An admitted handshake is not a socket yet. It is the answer `withLiveSocket` turns
 * into one, so an application that runs in an object does not hold the connections of its pages.
 */
export function bindingLive(env: Readonly<Record<string, unknown>>, tellMs = LIVE_TELL_MS): { readonly live?: LivePort } {
	if (env[CLOUDFLARE_LIVE_BINDING] === undefined || env[FABRIKA_LIVE_KEYS] === undefined) return {}
	const ask = async (message: LiveCall, ms: number): Promise<unknown> => {
		const response = await askHub(env, { method: 'POST', body: JSON.stringify(message) }, ms)
		if (!response.ok) throw liveUnavailable(`the hub of the live connections answered ${response.status}`)
		return await response.json()
	}
	const call = async (message: LiveCall): Promise<boolean> => answerSchema.parse(await ask(message, tellMs)).ok
	return {
		live: {
			async open(request, caller, protocol) {
				if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') return new Response(null, { status: 426, headers: { upgrade: 'websocket' } })
				return new Response(null, { status: 204, headers: { [LIVE_ADMITTED_HEADER]: encodeAdmitted({ caller, protocol }) } })
			},
			renew: (connection, caller) => call({ kind: 'renew', connection, caller }),
			async remove(ends, at) {
				await call({ kind: 'remove', at, ends: [...ends] })
			},
			async publish({ ids, topics, at, origin }) {
				await call({ kind: 'publish', change: { ids: [...ids], topics: [...topics], at, origin } })
			},
			async visible(principals) {
				return lookSchema.parse(await ask({ kind: 'visible', principals: [...principals] }, LIVE_LOOK_MS)).visible
			},
		},
	}
}

/** The application's answer to `request`, with the socket of a handshake it admitted. */
export async function withLiveSocket(
	request: Request,
	answer: Response,
	env: Readonly<Record<string, unknown>>,
	tellMs = LIVE_TELL_MS,
): Promise<Response> {
	const admitted = new URL(request.url).pathname === LIVE_SOCKET_PATH ? answer.headers.get(LIVE_ADMITTED_HEADER) : null
	if (admitted === null) return answer
	try {
		return await askHub(env, { headers: { upgrade: 'websocket', [LIVE_ADMITTED_HEADER]: admitted } }, tellMs)
	} catch {
		return new Response(null, { status: 503 })
	}
}

/** The hub's answer. An object that is being replaced fails its calls, and the page asks again. */
async function askHub(env: Readonly<Record<string, unknown>>, init: RequestInit, tellMs: number): Promise<Response> {
	const headers = new Headers(init.headers)
	headers.set(PROXY_SECRET_HEADER, proxySecretOf(env))
	const hub = boundObject(env, CLOUDFLARE_LIVE_BINDING, LIVE_OBJECT)
	try {
		return await inTime(hub(new Request('https://live.invalid/', { ...init, headers, redirect: 'manual' })), tellMs)
	} catch (error) {
		console.error('fabrika: the hub of the live connections did not answer:', error instanceof Error ? error.message : error)
		throw liveUnavailable('the hub of the live connections did not answer')
	}
}

/** What `work` answers, or a rejection once `ms` passed. */
function inTime<T>(work: Promise<T>, ms: number): Promise<T> {
	const { promise, resolve, reject } = Promise.withResolvers<T>()
	const timer = setTimeout(() => reject(new Error('the hub of the live connections was not told in time')), ms)
	work.then(resolve, reject)
	return promise.finally(() => clearTimeout(timer))
}

const encodeAdmitted = (admitted: z.output<typeof admittedSchema>): string => Buffer.from(JSON.stringify(admitted)).toString('base64url')

// ─── The object ──────────────────────────────────────────────────────

/** What the object is once it has the environment's secret and keys. */
interface Served {
	readonly secret: Uint8Array
	readonly hub: LiveHub
}

/**
 * The hub's Durable Object, which the generated entrypoint exports. The platform binds it to every application, and
 * one whose contract declares no `realtime` never calls it. It answers its own Worker and application only.
 */
export class FabrikaLiveObject {
	readonly #state: LiveObjectState
	readonly #rules: RoomRules | null
	readonly #served: Served | null
	/** The alarm that is set, and the earliest one asked for since. */
	#alarm: number | null = null
	#wanted: number | null = null

	constructor(state: LiveObjectState, env: Readonly<Record<string, unknown>>, rules: RoomRules | null = null) {
		assertObjectJurisdiction(env, state)
		this.#state = state
		this.#rules = rules
		const secret = env[FABRIKA_PROXY_SECRET]
		const listed = env[FABRIKA_LIVE_KEYS]
		const contract = env[FABRIKA_CONTRACT_DIGEST]
		const keys = readLiveKeys(typeof listed === 'string' ? listed : undefined, typeof contract === 'string' ? contract : undefined, [])
		if (typeof secret !== 'string' || secret === '' || keys === null) {
			this.#served = null
			// Nobody here can renew or end them any more, and an open socket would wait for an alarm that is never set.
			for (const ws of state.getWebSockets()) this.#restart(ws)
			return
		}
		const text = env['FABRIKA_RELEASE']
		const release = typeof text === 'string' ? text.trim() || null : null
		this.#served = { secret: proxySecretDigest(secret), hub: this.#hub(keys, release) }
		// A deploy leaves the sockets open, and a page learns the release only when it connects.
		if (!this.#sameRelease(release)) { for (const ws of state.getWebSockets()) this.#restart(ws) }
		// The page's ping is answered while the object sleeps.
		state.setWebSocketAutoResponse(construct('WebSocketRequestResponsePair', LIVE_PING, LIVE_PONG))
		void state.blockConcurrencyWhile(async () => {
			this.#alarm = await state.storage.getAlarm()
		})
	}

	async fetch(request: Request): Promise<Response> {
		const served = this.#served
		const presented = request.headers.get(PROXY_SECRET_HEADER) ?? ''
		// Another Worker on the account that binds this class learns nothing.
		if (served === null || presented === '' || !timingSafeEqual(proxySecretDigest(presented), served.secret)) {
			return new Response(null, { status: 404 })
		}
		const admitted = request.headers.get(LIVE_ADMITTED_HEADER)
		if (admitted !== null) {
			const { caller, protocol } = admittedSchema.parse(JSON.parse(Buffer.from(admitted, 'base64url').toString()))
			return this.#open(served.hub, caller, protocol)
		}
		const call = callSchema.parse(await request.json())
		if (call.kind === 'visible') return Response.json({ visible: served.hub.visible(call.principals) })
		return Response.json({ ok: this.#settled(() => answer(served.hub, call)) })
	}

	webSocketMessage(ws: LiveObjectSocket, data: unknown): void {
		if (data === LIVE_PING) {
			// Only a runtime without automatic answers wakes the object for it.
			ws.send(LIVE_PONG)
			return
		}
		const socket = this.#socket(ws)
		// A frame that was on its way when the hub closed the connection is nobody's.
		if (socket !== null) this.#settled(() => this.#served?.hub.message(socket, data))
	}

	webSocketClose(ws: LiveObjectSocket): void {
		const connection = connectionOf(ws)
		ws.serializeAttachment(null)
		if (connection !== null) this.#settled(() => this.#served?.hub.closed(connection))
		try {
			// Before the compatibility date 2026-04-07 the page's close is only over once it is answered.
			ws.close(1000)
		} catch {
			// The page went away without a word: there is nobody to answer.
		}
	}

	webSocketError(ws: LiveObjectSocket): void {
		this.webSocketClose(ws)
	}

	alarm(): void {
		this.#alarm = null
		this.#settled(() => this.#served?.hub.tick())
	}

	#open(hub: LiveHub, caller: LiveCaller, protocol: string | null): Response {
		const [client, server] = socketPair()
		this.#settled(() =>
			hub.open(caller, protocol, (connection) => {
				this.#state.acceptWebSocket(server, [personTag(connection.principal), connectionTag(connection.id)])
				const socket = new ObjectSocket(server, connection, this.#state)
				socket.keep(connection)
				return socket
			})
		)
		const init: ResponseInit = { status: 101 }
		// In workerd the socket travels beside the status. Whether `ResponseInit` knows of it depends on the types of whoever compiles this.
		Reflect.set(init, 'webSocket', client)
		return new Response(null, init)
	}

	#hub(keys: LiveKeys, release: string | null): LiveHub {
		return new LiveHub({
			sockets: (principal) => this.#sockets(principal === undefined ? undefined : personTag(principal)),
			socket: (connection) => this.#sockets(connectionTag(connection))[0] ?? null,
			log: new SqlChangeLog(runSql(this.#state), Date.now()),
			wake: (at) => {
				this.#wanted = Math.min(at, this.#wanted ?? at)
			},
			keys,
			now: () => Date.now(),
			release,
			rules: () => this.#rules,
		})
	}

	/** Whether the object last ran as `release`, which it is from now on. */
	#sameRelease(release: string | null): boolean {
		const run = runSql(this.#state)
		const name = release ?? ''
		run('CREATE TABLE IF NOT EXISTS live_release (only INTEGER PRIMARY KEY CHECK (only = 1), name TEXT NOT NULL)')
		const before = run('SELECT name FROM live_release')[0]?.['name']
		if (before === name) return true
		run('INSERT INTO live_release (only, name) VALUES (1, ?) ON CONFLICT (only) DO UPDATE SET name = excluded.name', name)
		return false
	}

	#restart(ws: LiveObjectSocket): void {
		if (ws.readyState !== OPEN) return
		ws.serializeAttachment(null)
		ws.close(LIVE_CLOSE.restart, 'restart')
	}

	#sockets(tag: string | undefined): ObjectSocket[] {
		return this.#state.getWebSockets(tag).map((ws) => this.#socket(ws)).filter((socket) => socket !== null)
	}

	/** The connection behind an open socket; `null` for one the hub has closed. */
	#socket(ws: LiveObjectSocket): ObjectSocket | null {
		if (ws.readyState !== OPEN) return null
		const connection = connectionOf(ws)
		return connection === null ? null : new ObjectSocket(ws, connection, this.#state)
	}

	/** `work`, and then the alarm it asked for: one write for all its connections, and none while an earlier one is set. */
	#settled<T>(work: () => T): T {
		const result = work()
		const at = this.#wanted
		this.#wanted = null
		if (at !== null && (this.#alarm === null || at < this.#alarm)) {
			this.#alarm = at
			// The object answers nothing before this is written.
			void this.#state.storage.setAlarm(at)
		}
		return result
	}
}

const runSql = ({ storage }: LiveObjectState): RunSql => (sql, ...binds) => storage.sql.exec(sql, ...binds).toArray()

/** The hub's object of a contract that says who sees whom, which the generated entrypoint of such an application exports. */
export function liveObjectOf(encoded: string): new(state: LiveObjectState, env: Readonly<Record<string, unknown>>) => FabrikaLiveObject {
	let rules: RoomRules | undefined
	return class extends FabrikaLiveObject {
		constructor(state: LiveObjectState, env: Readonly<Record<string, unknown>>) {
			// Read once per isolate, and in none that runs no hub.
			super(state, env, rules ??= roomRules(parseEncodedArtifact(JSON.parse(encoded))))
		}
	}
}

function answer(hub: LiveHub, call: Exclude<LiveCall, { kind: 'visible' }>): boolean {
	switch (call.kind) {
		case 'renew':
			return hub.renew(call.connection, call.caller)
		case 'remove':
			hub.remove(call.ends, call.at)
			return true
		case 'publish':
			hub.publish(call.change)
			return true
	}
}

/** A socket and what is kept beside it, for the length of one event. */
class ObjectSocket implements HubSocket {
	readonly #ws: LiveObjectSocket
	readonly #state: LiveObjectState
	#connection: LiveConnection

	constructor(ws: LiveObjectSocket, connection: LiveConnection, state: LiveObjectState) {
		this.#state = state
		this.#ws = ws
		this.#connection = connection
	}

	get open(): boolean {
		return this.#ws.readyState === OPEN
	}

	connection(): LiveConnection {
		return this.#connection
	}

	keep(connection: LiveConnection): void {
		this.#connection = connection
		const { held, visible, hidden, rooms, ...rest } = connection
		// Kept only where there are any: a connection of an application without rooms is what it was.
		const present = {
			...(visible === undefined ? {} : { visible }),
			...(hidden === undefined ? {} : { hidden }),
			...(rooms === undefined ? {} : { rooms: rooms.map((seat) => ({ ...seat })) }),
		}
		const kept: z.input<typeof attachmentSchema> = { ...rest, ...present, held: held.map(({ from, until, topics }) => [from, until, topics.join('')]) }
		this.#ws.serializeAttachment(kept)
	}

	heardAt(): number | null {
		return this.#state.getWebSocketAutoResponseTimestamp(this.#ws)?.getTime() ?? null
	}

	send(text: string): void {
		try {
			this.#ws.send(text)
		} catch {
			// It is going away, and the page finds out by itself.
		}
	}

	close(code: number, reason: string): void {
		// Nobody's from now on, also for a hub that slept before the page answered the close.
		this.#ws.serializeAttachment(null)
		try {
			this.#ws.close(code, reason)
		} catch {
			// It is closed already.
		}
	}
}

/**
 * A connection beside its socket. workerd keeps 16 384 bytes there, so topics travel as one string: the most a
 * connection may hold takes 11 000 of them, and its grants 3 000. The rooms it is in take from the same 14 000.
 */
const attachmentSchema = z.object({
	principal: z.string(),
	external: z.boolean(),
	id: z.string(),
	openedAt: z.number(),
	askedAt: z.number(),
	renewAt: z.number(),
	endsAt: z.number(),
	held: z.array(z.tuple([z.number(), z.number(), z.string()])),
	visible: z.boolean().optional(),
	hidden: z.literal(true).optional(),
	rooms: z.array(seatSchema).optional(),
	left: z.record(z.string(), z.number()).optional(),
})

/** What is kept beside `ws`; one another release wrote and this one cannot read is ended, so its page connects again. */
function connectionOf(ws: LiveObjectSocket): LiveConnection | null {
	const kept = ws.deserializeAttachment()
	if (kept === null || kept === undefined) return null
	const read = attachmentSchema.safeParse(kept)
	if (!read.success) {
		ws.serializeAttachment(null)
		ws.close(LIVE_CLOSE.restart, 'restart')
		return null
	}
	return { ...read.data, held: read.data.held.map(([from, until, topics]) => ({ from, until, topics: unpackTopics(topics) })) }
}

const connectionTag = (id: string): string => `c:${id}`
/** A tag is short, and nothing bounds the name of a person here. */
const personTag = (principal: string): string => `p:${createHash('sha256').update(principal).digest('base64url')}`

/** An instance of a class only workerd has. */
function construct(name: string, ...args: unknown[]): unknown {
	const found: unknown = Reflect.get(globalThis, name)
	if (typeof found !== 'function') throw new Error(`the runtime has no ${name}`)
	return Reflect.construct(found, args)
}

function socketPair(): readonly [client: unknown, server: LiveObjectSocket] {
	const pair = construct('WebSocketPair')
	const [client, server]: unknown[] = typeof pair === 'object' && pair !== null ? Object.values(pair) : []
	if (!isServerSocket(server)) throw new Error('the runtime made no pair of sockets')
	return [client, server]
}

function isServerSocket(value: unknown): value is LiveObjectSocket {
	return typeof value === 'object' && value !== null && 'serializeAttachment' in value && 'accept' in value
}
