// The hub of the live connections in a Bun process (ADR-0105): its sockets are the server's own, its log is memory, and
// the other processes of the environment, if there may be any, are on the line.

import type { LiveKeys } from './grant'
import { type HubSocket, type LiveCaller, type LiveChange, type LiveConnection, type LiveEnd, LiveHub } from './hub'
import { type LineMessage, LiveLine, type OpenChannel } from './line'
import { MemoryChangeLog, randomId } from './log'
import { LIVE_LOOK_MS, type LivePort, liveUnavailable } from './port'
import { LIVE_LIMITS, LIVE_PING, LIVE_PONG } from './protocol'
import { PLACE_SILENT_MS, type Present, type RoomRules } from './rooms'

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
/** How long a process that stops takes to say that nobody is there any more. */
const LEAVE_MS = 1_000
/** What a socket may lag behind before it is closed: a page that does not read is not one to keep news for. */
const BACKPRESSURE_BYTES = 1024 * 1024
/** Above the page's ping interval; Bun closes a socket that was silent for longer. */
const IDLE_SECONDS = 120

class BunSocket implements HubSocket {
	readonly #ws: Bun.ServerWebSocket<LiveSocketData>
	readonly #closed: (socket: BunSocket) => void
	#connection: LiveConnection
	/** When the page last pinged. */
	pingedAt: number | null = null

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

	heardAt(): number | null {
		return this.pingedAt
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

/** Between two tries to tell the others who is in a room. */
const SAY_AGAIN_MS = 1_000
/** Whoever asked waits for `LIVE_LOOK_MS` in all, so the others have a little less. */
const LOOK_ELSEWHERE_MS = LIVE_LOOK_MS - 100

export class BunLive implements LivePort {
	readonly #hub: LiveHub
	readonly #line: LiveLine | null
	readonly #sockets = new Map<string, BunSocket>()
	/** The requests that became sockets, which get no response. */
	readonly #upgraded = new WeakSet<Request>()
	readonly #renewals = new Map<string, () => void>()
	readonly #held: () => Request | undefined
	#rules: RoomRules | null = null
	/** Settles once this process hears the others. */
	#hears = Promise.withResolvers<void>()
	/** The other processes, by when each was last heard. */
	readonly #places = new Map<string, number>()
	readonly #looks = new Map<string, (place: string, principals: readonly string[], places: number) => void>()
	/** What is to be said of rooms, a room only as it is by the time it is said. */
	readonly #unsaid = new Map<string, LineMessage>()
	#saying: Promise<void> | null = null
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
			rules: () => this.#rules,
			...(channel === null ? {} : { told: (room, present) => this.#tellRoom(room, present) }),
		})
		this.#line = channel === null ? null : new LiveLine({
			open: channel,
			keys,
			beat: (from) => {
				this.#places.set(from, Date.now())
				this.#hub.beat(from)
			},
			receive: (message, from) => this.#heard(message, from),
			heard: () => {
				// What the others said before is in no memory here, so this one must not vouch for having told it.
				this.#knowsSince = Date.now()
				this.#log = new MemoryChangeLog(this.#knowsSince)
				this.#hears.resolve()
				if (this.#rules === null) return
				this.#hub.began(null)
				this.#say({ kind: 'began' })
			},
			lost: () => {
				this.#hears = Promise.withResolvers<void>()
				this.#hub.restart()
			},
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
				const socket = new BunSocket(ws, connection, (closed) => this.#sockets.delete(closed.connection().id))
				ws.data.socket = socket
				this.#sockets.set(connection.id, socket)
				return socket
			})
		},
		message: (ws, data) => {
			if (data === LIVE_PING) {
				ws.send(LIVE_PONG)
				if (ws.data.socket !== null) ws.data.socket.pingedAt = Date.now()
				return
			}
			const { socket } = ws.data
			// A frame that was on its way when the hub closed the connection is nobody's.
			if (socket !== null && this.#sockets.has(socket.connection().id)) this.#hub.message(socket, data)
		},
		close: (ws) => {
			const { socket } = ws.data
			// One that the hub ended is out of its sight already.
			if (socket !== null && this.#sockets.delete(socket.connection().id)) this.#hub.closed(socket.connection())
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

	async remove(ends: readonly LiveEnd[], at: number): Promise<void> {
		this.#hub.remove(ends, at)
		await this.#line?.send({ kind: 'remove', at, ends: [...ends] })
	}

	/**
	 * Rejects when the line did not take it. This process hears it there too, and only then tells its own pages: every
	 * process so hears of a change after each end that was said before it, whoever said it and however late it comes.
	 */
	async publish(change: LiveChange): Promise<void> {
		if (this.#line === null) this.#hub.publish(change)
		else await this.#line.send({ kind: 'changed', change: { ids: [...change.ids], topics: [...change.topics], at: change.at, origin: change.origin } })
	}

	present(rules: RoomRules): void {
		this.#rules = rules
	}

	/**
	 * Who looks at the application, here and in the other processes. Each answers with how many of them it knows, so this
	 * is over once that many did, or once everybody was found; else after `LOOK_ELSEWHERE_MS` with those who were.
	 */
	async visible(principals: readonly string[]): Promise<readonly string[]> {
		const found = new Set(this.#hub.visible(principals))
		const line = this.#line
		if (line === null || found.size === principals.length) return [...found]
		const call = randomId()
		const { promise: over, resolve } = Promise.withResolvers<void>()
		const timer = setTimeout(resolve, LOOK_ELSEWHERE_MS)
		const answered = new Set<string>()
		let expected = this.#known().length
		this.#looks.set(call, (place, theirs, places) => {
			answered.add(place)
			expected = Math.max(expected, places - 1)
			for (const principal of theirs) if (principals.includes(principal)) found.add(principal)
			if (answered.size >= expected || found.size === principals.length) resolve()
		})
		// A job's process does not listen before it has something to hear.
		if (this.#server === null) line.start()
		void this.#hears.promise.then(() => line.send({ kind: 'look', call, principals: [...principals] })).catch(() => resolve())
		try {
			await over
		} finally {
			clearTimeout(timer)
			this.#looks.delete(call)
		}
		return [...found]
	}

	/** How many processes there are with this one. One that began a moment ago cannot tell, and so nobody is to stop at its word. */
	#count(): number {
		return Date.now() < this.#knowsSince + PLACE_SILENT_MS ? Number.MAX_SAFE_INTEGER : this.#known().length + 1
	}

	#known(): string[] {
		for (const [place, at] of this.#places) if (at + PLACE_SILENT_MS <= Date.now()) this.#places.delete(place)
		return [...this.#places.keys()]
	}

	#tellRoom(room: string, present: readonly Present[]): void {
		this.#say({ kind: 'room', room, present: [...present] })
	}

	/** One after the other, so that nobody hears of a room as it was after they heard how it is. */
	#say(message: LineMessage): void {
		const key = message.kind === 'room' ? message.room : ''
		this.#unsaid.delete(key)
		this.#unsaid.set(key, message)
		this.#saying ??= this.#sayAll().finally(() => {
			this.#saying = null
		})
	}

	async #sayAll(): Promise<void> {
		for (let next = this.#unsaid.entries().next(); !next.done; next = this.#unsaid.entries().next()) {
			const [key, message] = next.value
			this.#unsaid.delete(key)
			try {
				await this.#line?.send(message)
			} catch {
				// A line that does not carry ends every connection here, and tells the others of everybody anew when it does.
				if (this.#stopped || this.#line?.up !== true) continue
				// One that does goes on to say that this process is there, so what the others know of it has to be right.
				if (!this.#unsaid.has(key)) this.#unsaid.set(key, message)
				await Bun.sleep(SAY_AGAIN_MS)
			}
		}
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
		// The others need not wait until they miss this process.
		if (this.#saying !== null) await Promise.race([this.#saying, Bun.sleep(LEAVE_MS)])
		await this.#line?.close()
	}

	#heard(message: LineMessage, from: string): void {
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
			case 'began':
				this.#places.set(from, Date.now())
				this.#hub.began(from)
				return
			case 'room':
				this.#hub.elsewhere(from, message.room, message.present)
				return
			case 'look':
				// Unheard, whoever asked does without.
				this.#line?.send({ kind: 'looking', call: message.call, principals: this.#hub.visible(message.principals), places: this.#count() })
					.catch(() => undefined)
				return
			case 'looking':
				this.#looks.get(message.call)?.(from, message.principals, message.places)
				return
		}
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
