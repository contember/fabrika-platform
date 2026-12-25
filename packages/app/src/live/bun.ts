// The hub of the live connections in a Bun process (ADR-0105): its sockets are the server's own, its log is memory, and
// the other processes of the environment, if there may be any, are on the line.

import type { LiveKeys } from './grant'
import { type HubSocket, type LiveCaller, type LiveChange, type LiveConnection, type LiveEnd, LiveHub } from './hub'
import { type LineMessage, LiveLine, type OpenChannel } from './line'
import { MemoryChangeLog, randomId } from './log'
import { type LivePort, liveUnavailable } from './port'
import { LIVE_LIMITS, LIVE_PING, LIVE_PONG } from './protocol'

/** What the handshake was admitted as, and the connection it became. */
export interface LiveSocketData {
	readonly caller: LiveCaller
	readonly protocol: string | null
	socket: BunSocket | null
}

export interface BunLiveOptions {
	readonly keys: LiveKeys
	readonly release: string | null
	/** How other processes of this environment are reached; `null` when there is one process only. */
	readonly channel: OpenChannel | null
	/** The server's own request behind the one the runtime answers, where something between them copies it. */
	readonly held?: () => Request | undefined
}

/** How long a renewal waits for the process that holds the connection. */
const RENEWED_ELSEWHERE_MS = 2_000
/** Such a process ends the connections once it hears of it, and all of its own when it hears nobody. */
const UNHEARD = 'fabrika: a process of this application did not say in time that it ended live connections: live_remove_unheard'
/** What a socket may lag behind before it is closed: a page that does not read is not one to keep news for. */
const BACKPRESSURE_BYTES = 1024 * 1024
/** Above the page's ping interval; Bun closes a socket that was silent for longer. */
const IDLE_SECONDS = 120

class BunSocket implements HubSocket {
	readonly #ws: Bun.ServerWebSocket<LiveSocketData>
	readonly #closed: (socket: BunSocket) => void
	#connection: LiveConnection

	constructor(ws: Bun.ServerWebSocket<LiveSocketData>, connection: LiveConnection, closed: (socket: BunSocket) => void) {
		this.#ws = ws
		this.#connection = connection
		this.#closed = closed
	}

	get open(): boolean {
		return this.#ws.readyState === WebSocket.OPEN
	}

	connection(): LiveConnection {
		return this.#connection
	}

	keep(connection: LiveConnection): void {
		this.#connection = connection
	}

	send(text: string): void {
		this.#ws.send(text)
	}

	close(code: number, reason: string): void {
		// Out of the hub's sight at once: the server reports the end later.
		this.#closed(this)
		this.#ws.close(code, reason)
	}
}

export class BunLive implements LivePort {
	readonly #hub: LiveHub
	readonly #line: LiveLine | null
	readonly #sockets = new Map<string, BunSocket>()
	/** The requests that became sockets, which get no response. */
	readonly #upgraded = new WeakSet<Request>()
	readonly #renewals = new Map<string, () => void>()
	readonly #held: () => Request | undefined
	/** From when on this process knows what the application ended: since it started, and since it hears the others. */
	#knowsSince = Date.now()
	#log = new MemoryChangeLog(this.#knowsSince)
	#server: Bun.Server<LiveSocketData> | null = null
	#stopped = false
	#wake: { readonly at: number; readonly timer: ReturnType<typeof setTimeout> } | null = null

	constructor(options: BunLiveOptions) {
		const { keys, channel } = options
		this.#held = options.held ?? (() => undefined)
		const currentLog = () => this.#log
		this.#hub = new LiveHub({
			sockets: (principal) => {
				const all = [...this.#sockets.values()]
				return principal === undefined ? all : all.filter((socket) => socket.connection().principal === principal)
			},
			socket: (connection) => this.#sockets.get(connection) ?? null,
			get log() {
				return currentLog()
			},
			wake: (at) => this.#wakeAt(at),
			keys,
			now: () => Date.now(),
			release: options.release,
		})
		this.#line = channel === null ? null : new LiveLine({
			open: channel,
			keys,
			receive: (message) => this.#heard(message),
			heard: () => {
				// What the others said before is in no memory here, so this one must not vouch for having told it.
				this.#knowsSince = Date.now()
				this.#log = new MemoryChangeLog(this.#knowsSince)
			},
			lost: () => this.#hub.restart(),
		})
	}

	/** Takes the handshakes of `server` from now on, and hears the other processes. */
	serve(server: Bun.Server<LiveSocketData>): void {
		this.#server = server
		this.#line?.start()
	}

	/** Whether the request became a socket; the server then sends no response of its own. */
	upgraded(request: Request): boolean {
		return this.#upgraded.has(request)
	}

	readonly websocket: Bun.WebSocketHandler<LiveSocketData> = {
		maxPayloadLength: LIVE_LIMITS.frameBytes,
		idleTimeout: IDLE_SECONDS,
		backpressureLimit: BACKPRESSURE_BYTES,
		closeOnBackpressureLimit: true,
		perMessageDeflate: false,
		open: (ws) => {
			const { caller, protocol } = ws.data
			this.#hub.open(caller, protocol, (connection) => {
				const socket = new BunSocket(ws, connection, (closed) => this.#gone(closed))
				ws.data.socket = socket
				this.#sockets.set(connection.id, socket)
				return socket
			})
		},
		message: (ws, data) => {
			if (data === LIVE_PING) {
				ws.send(LIVE_PONG)
				return
			}
			const { socket } = ws.data
			// A frame that was on its way when the hub closed the connection is nobody's.
			if (socket !== null && this.#sockets.has(socket.connection().id)) this.#hub.message(socket, data)
		},
		close: (ws) => {
			if (ws.data.socket !== null) this.#gone(ws.data.socket)
		},
	}

	async open(request: Request, caller: LiveCaller, protocol: string | null): Promise<Response> {
		// A handshake decided earlier may be of a person whose connections all were ended since; one asked for again is not.
		const unknown = caller.askedAt <= this.#knowsSince + LIVE_LIMITS.clocksMs
		if (this.#stopped || this.#server === null || this.#line?.up === false || unknown) {
			throw liveUnavailable('this process takes no live connection now')
		}
		const own = this.#held() ?? request
		if (!this.#server.upgrade(own, { data: { caller, protocol, socket: null } })) {
			return new Response(null, { status: 426, headers: { upgrade: 'websocket' } })
		}
		this.#upgraded.add(own)
		return new Response(null)
	}

	async renew(connection: string, caller: LiveCaller): Promise<boolean> {
		// Asked first: a connection past its end is gone once the hub was asked.
		const here = this.#sockets.has(connection)
		if (this.#hub.renew(connection, caller)) return true
		const line = this.#line
		if (line === null || here) return false
		// Nobody answers for a connection that is nowhere, and a late answer is as silent, so silence is no refusal.
		const call = randomId()
		const { promise, resolve, reject } = Promise.withResolvers<boolean>()
		const unheard = () => reject(liveUnavailable('no process answered for the live connection'))
		const timer = setTimeout(unheard, RENEWED_ELSEWHERE_MS)
		this.#renewals.set(call, () => resolve(true))
		line.send({ kind: 'renew', call, connection, caller }).catch(unheard)
		try {
			return await promise
		} finally {
			clearTimeout(timer)
			this.#renewals.delete(call)
		}
	}

	/** Rejects when the others could not be told, and waits until they did it: before that, one may still tell those people. */
	async remove(ends: readonly LiveEnd[], at: number): Promise<void> {
		this.#hub.remove(ends, at)
		if (await this.#line?.remove(ends, at) === false) console.error(UNHEARD)
	}

	/**
	 * Rejects when the line did not take it. This process hears it there too, and only then tells its own pages: every
	 * process so hears of a change after each end that was said before it, whoever said it and however late it comes.
	 */
	async publish(change: LiveChange): Promise<void> {
		if (this.#line === null) this.#hub.publish(change)
		else await this.#line.send({ kind: 'changed', change: { ids: [...change.ids], topics: [...change.topics], at: change.at, origin: change.origin } })
	}

	/** Sends every page to another process, or to this one's successor, and takes none any more. */
	release(): void {
		this.#stopped = true
		clearTimeout(this.#wake?.timer)
		this.#hub.restart()
	}

	/** Leaves the line too: nothing is told to the others from now on. */
	async stop(): Promise<void> {
		this.release()
		await this.#line?.close()
	}

	#heard(message: LineMessage): void {
		switch (message.kind) {
			case 'changed':
				this.#hub.publish(message.change)
				return
			case 'remove':
				this.#hub.remove(message.ends, message.at)
				return
			case 'renew':
				if (this.#hub.renew(message.connection, message.caller)) {
					// Unheard, the renewal is asked for again: the page connects anew.
					this.#line?.send({ kind: 'renewed', call: message.call }).catch(() => undefined)
				}
				return
			case 'renewed':
				this.#renewals.get(message.call)?.()
				return
		}
	}

	#gone(socket: BunSocket): void {
		const { id } = socket.connection()
		this.#sockets.delete(id)
		this.#hub.closed(id)
	}

	#wakeAt(at: number): void {
		if (this.#stopped || (this.#wake !== null && this.#wake.at <= at)) return
		clearTimeout(this.#wake?.timer)
		const timer = setTimeout(() => {
			this.#wake = null
			this.#hub.tick()
		}, Math.max(0, at - Date.now()))
		timer.unref()
		this.#wake = { at, timer }
	}
}
