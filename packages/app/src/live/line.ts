// What the processes of one environment tell each other about its live connections (ADR-0105): a connection lives in one
// of them, and a change or a renewal arrives at any. The medium is a channel of the application's database, which other
// applications on it can read and write, so every message is sealed with the environment's key. The line proves that it
// carries: each process hears itself, and one that does not says so, because a page must not wait for news that cannot come.
// Every message may come late or twice and do no harm: an end carries when it was decided, a renewal too, a change its ids.

import { z } from 'zod/v4'
import type { LiveKeys } from './grant'
import type { LiveEnd } from './hub'
import { randomId } from './log'
import { callerSchema, changeSchema, endsSchema, LIVE_TELL_MS } from './port'

/** One client of the medium, which comes back by itself after a connection of its was lost. */
export interface Channel {
	/**
	 * Hears the medium from now on. `listening` is called when it does, at first and after every gap: what was sent in
	 * between is lost. Rejects when it cannot begin to, and may then be called again. Neither callback throws.
	 */
	listen(receive: (payload: string) => void, listening: () => void): Promise<void>
	/** Sends every payload together, in this order. */
	send(payloads: readonly string[]): Promise<void>
	/** Settles once it holds no connection any more and refused what was under way; rejects when that is not certain. */
	close(): Promise<void>
}

export type OpenChannel = () => Channel

const messageSchema = z.discriminatedUnion('kind', [
	/** The sender hears itself. `asks`: it heard nobody until now, so whoever is there says so. */
	z.object({ kind: z.literal('beat'), beat: z.string(), asks: z.boolean() }),
	z.object({ kind: z.literal('here') }),
	z.object({ kind: z.literal('changed'), change: changeSchema }),
	z.object({ kind: z.literal('remove'), call: z.string(), at: z.number(), ends: endsSchema }),
	/** The sender holds no connection any more that the removal `call` ends. */
	z.object({ kind: z.literal('removed'), call: z.string() }),
	z.object({ kind: z.literal('renew'), call: z.string(), connection: z.string(), caller: callerSchema }),
	/** The renewal `call` found its connection. */
	z.object({ kind: z.literal('renewed'), call: z.string() }),
	/** The sender leaves the line, and holds no connection any more. */
	z.object({ kind: z.literal('gone') }),
])
export type LineMessage = z.output<typeof messageSchema>

const envelopeSchema = z.object({ from: z.string(), message: z.unknown() })

/** Postgres refuses a payload of 8 000 bytes and more. */
const PAYLOAD_BYTES = 7_500
/** 3 MB: above any change a hub remembers. */
const MAX_PARTS = 400
const BEAT_MS = 15_000
/** How long the client gets to come back by itself. It tries ever less often, and never notices a server that fell silent. */
const SILENT_MS = 60_000
/** Between two tries to begin listening, while the medium refuses. */
const RETRY_MS = { first: 1_000, most: 30_000 }
/** How long a client may take to end before that is reported. */
const CLOSE_MS = 5_000
/** How long a removal waits for the others to say that they did it. */
const REMOVED_MS = 2_000
/** How long a process that stops takes at most to say so. */
const GONE_MS = 1_000
/** A process that does not hear itself for two beats sends its pages away, so one that was not heard for longer has none. */
const BEATS_HEARD = 3
/** How long the others get to say that they are there, once a process hears them. */
const HERE_MS = 1_000

export interface LineOptions {
	readonly open: OpenChannel
	readonly keys: LiveKeys
	/** A message of another process, or a change that this one told: both come in the one order in which all hear them. */
	receive(message: LineMessage): void
	/** Every message of others is received from now on. */
	heard(): void
	/** Messages of others may have been missed from now on, until `heard` again. */
	lost(): void
	readonly beatMs?: number
	readonly silentMs?: number
	readonly retryMs?: number
	readonly tellMs?: number
	readonly closeMs?: number
	readonly removedMs?: number
}

/** A removal under way: who has yet to say that it is done, which is known once this process heard its own. */
interface Removal {
	readonly done: Set<string>
	waiting: ReadonlySet<string> | null
	readonly settle: (everybody: true) => void
}

/**
 * The line of one process. It has one client for as long as the process runs, because the database has no connections to
 * spare for a second one. Only a client that fell silent is replaced, and the next one opens once the old one is known to
 * hold nothing; until then the line stands still and says so.
 */
export class LiveLine {
	readonly #options: LineOptions
	readonly #id = randomId()
	#channel: Channel | null = null
	/** The end of the client before; `null` once nothing is left of it. */
	#ending: Promise<void> | null = null
	#listens = false
	#up = false
	#reported = false
	#closed = false
	/** The beat this process waits to hear, and when it last heard one of its own, or began to wait. */
	#awaited: string | null = null
	#heardAt = 0
	#timer: ReturnType<typeof setTimeout> | undefined
	/** The other processes that may hold a connection, by when each was heard. One beats before it takes its first. */
	readonly #others = new Map<string, number>()
	/** Settles once whoever was there before this process had the time to say so; `null` from then on. */
	#asking: Promise<void> | null = null
	readonly #removals = new Map<string, Removal>()
	/** The parts of a message as they come; one arrives whole before the next, because it was sent in one transaction. */
	#parts: { readonly id: string; readonly count: number; text: string; next: number } | null = null

	constructor(options: LineOptions) {
		this.#options = options
	}

	/** Whether what others say is heard here. */
	get up(): boolean {
		return this.#up
	}

	/** Hears the others from now on. A process that serves no page, a job's, only sends, and holds nothing in between. */
	start(): void {
		this.#listens = true
		this.#listen()
	}

	/** Rejects when the medium did not take it in time. It may take it later all the same. */
	async send(message: LineMessage): Promise<void> {
		const channel = this.#open()
		if (await settled(this.#say(channel, message), this.#options.tellMs ?? LIVE_TELL_MS)) return
		this.#replace(channel)
		throw new Error('the live line did not take the message in time')
	}

	/**
	 * Has the others end connections, and answers whether every process that may hold one said that it did. All hear the
	 * messages of the line in one order, so whatever is told on it from here on finds those connections ended, in every
	 * process. The wait is for what was told right before, and may still be on its way to a page. Once this process hears its
	 * own message, it has heard the beat of everybody who took a connection before it. One that only sends, a job's, hears
	 * nobody and does not wait.
	 */
	async remove(ends: readonly LiveEnd[], at: number): Promise<boolean> {
		const call = randomId()
		const message: LineMessage = { kind: 'remove', call, at, ends: [...ends] }
		if (!this.#listens) {
			await this.send(message)
			return true
		}
		const { promise, resolve } = Promise.withResolvers<boolean>()
		this.#removals.set(call, { done: new Set(), waiting: null, settle: resolve })
		const late = setTimeout(() => resolve(false), this.#options.removedMs ?? REMOVED_MS)
		try {
			await this.send(message)
			return await promise
		} finally {
			clearTimeout(late)
			this.#removals.delete(call)
		}
	}

	/** The first message after a lost connection may be the one that finds out; said twice, it says the same. */
	#say(channel: Channel, message: LineMessage): Promise<void> {
		const payloads = this.#sealed(message)
		return channel.send(payloads).catch(() => channel.send(payloads))
	}

	async close(): Promise<void> {
		this.#closed = true
		const channel = this.#channel
		if (channel !== null) {
			// Unsaid, the others wait for this one until they no longer count on it.
			if (this.#up) await settled(this.#say(channel, { kind: 'gone' }), GONE_MS).catch(() => undefined)
			this.#replace(channel)
		}
		await settled(this.#ending ?? Promise.resolve(), this.#closeMs).catch(() => undefined)
	}

	get #closeMs(): number {
		return this.#options.closeMs ?? CLOSE_MS
	}

	#open(): Channel {
		if (this.#closed || this.#ending !== null) throw new Error('the live line has no client')
		return this.#channel ??= this.#options.open()
	}

	#listen(): void {
		if (this.#closed) return
		const channel = this.#open()
		const mine = () => channel === this.#channel
		const begin = (retryMs: number): void => {
			// Set before the database is asked anything: one that never answers must not be waited for without an end.
			this.#schedule(this.#silentMs, () => this.#replace(channel))
			channel.listen((payload) => {
				if (mine()) this.#receive(payload)
			}, () => {
				if (!mine()) return
				// After a gap too: whatever was sent meanwhile is lost.
				this.#down()
				this.#heardAt = Date.now()
				this.#beat()
			}).catch(() => {
				if (!mine()) return
				this.#lost()
				this.#schedule(retryMs, () => begin(Math.min(retryMs * 2, RETRY_MS.most)))
			})
		}
		begin(this.#options.retryMs ?? RETRY_MS.first)
	}

	get #beatMs(): number {
		return this.#options.beatMs ?? BEAT_MS
	}

	get #silentMs(): number {
		return this.#options.silentMs ?? SILENT_MS
	}

	/** Sends a beat, and expects it back by the time of the next one, whether the sending ended or not. */
	#beat(): void {
		const channel = this.#channel
		if (channel === null) return
		if (this.#awaited !== null && Date.now() - this.#heardAt >= this.#silentMs) {
			this.#replace(channel)
			return
		}
		const beat = randomId()
		this.#awaited = beat
		this.#schedule(this.#beatMs, () => {
			if (this.#awaited !== null) this.#lost()
			this.#beat()
		})
		this.#say(channel, { kind: 'beat', beat, asks: !this.#up }).catch(() => {
			if (channel === this.#channel) this.#lost()
		})
	}

	/** Ends the client, and opens the next one once nothing is left of it. */
	#replace(channel: Channel): void {
		if (channel !== this.#channel) return
		clearTimeout(this.#timer)
		this.#channel = null
		this.#lost()
		const ending = channel.close()
		this.#ending = ending
		const stuck = () => console.error('fabrika: the client of the live line does not end, so this process opens no other: live_line_stuck')
		const late = setTimeout(stuck, this.#closeMs)
		late.unref?.()
		ending.then(() => {
			this.#ending = null
			if (this.#listens) this.#listen()
		}, stuck).finally(() => clearTimeout(late))
	}

	#schedule(ms: number, run: () => void): void {
		clearTimeout(this.#timer)
		if (this.#closed) return
		this.#timer = setTimeout(run, ms)
		this.#timer.unref?.()
	}

	/** Down for longer than it takes a client to come back at once, which the log says one time until it is up again. */
	#lost(): void {
		this.#down()
		if (this.#closed || this.#reported || !this.#listens) return
		this.#reported = true
		console.error('fabrika: this process does not hear its siblings, so it serves no live connection until it does: live_line_down')
	}

	#down(): void {
		this.#parts = null
		this.#others.clear()
		if (!this.#up) return
		this.#up = false
		this.#options.lost()
	}

	#sealed(message: LineMessage): string[] {
		const sealed = this.#options.keys.seal(JSON.stringify({ from: this.#id, message }))
		const count = Math.ceil(sealed.length / PAYLOAD_BYTES)
		if (count > MAX_PARTS) throw new Error('the message is too large for the live line')
		const id = randomId()
		return Array.from({ length: count }, (_, part) => `${id}:${part}:${count}:${sealed.slice(part * PAYLOAD_BYTES, (part + 1) * PAYLOAD_BYTES)}`)
	}

	#receive(payload: string): void {
		const text = this.#assembled(payload)
		const opened = text === null ? null : this.#options.keys.unseal(text)
		if (opened === null) return
		const envelope = envelopeSchema.safeParse(JSON.parse(opened))
		// A kind of another release is none of ours to act on.
		const message = envelope.success ? messageSchema.safeParse(envelope.data.message) : null
		if (!envelope.success || message === null || !message.success) return
		if (envelope.data.from !== this.#id) {
			this.#heard(envelope.data.from, message.data)
			return
		}
		if (message.data.kind === 'changed') {
			this.#options.receive(message.data)
			return
		}
		if (message.data.kind === 'remove') {
			const removal = this.#removals.get(message.data.call)
			if (removal === undefined) return
			if (this.#asking === null) this.#count(removal)
			else this.#asking.then(() => this.#count(removal))
			return
		}
		if (message.data.kind === 'beat' && message.data.beat === this.#awaited) {
			this.#awaited = null
			this.#heardAt = Date.now()
			this.#reported = false
			if (this.#up) return
			this.#up = true
			const { promise: asking, resolve } = Promise.withResolvers<void>()
			this.#asking = asking
			setTimeout(() => {
				resolve()
				if (this.#asking === asking) this.#asking = null
			}, HERE_MS).unref?.()
			this.#options.heard()
		}
	}

	#heard(from: string, message: LineMessage): void {
		switch (message.kind) {
			case 'beat':
				this.#others.set(from, Date.now())
				// Unheard, it learns of this process by the next beat.
				if (message.asks) this.send({ kind: 'here' }).catch(() => undefined)
				return
			case 'here':
				this.#others.set(from, Date.now())
				return
			case 'gone':
				this.#others.delete(from)
				for (const removal of this.#removals.values()) this.#done(removal, from)
				return
			case 'removed': {
				const removal = this.#removals.get(message.call)
				if (removal !== undefined) this.#done(removal, from)
				return
			}
			case 'remove':
				this.#options.receive(message)
				// Unheard, whoever asked waits for as long as it would for a process that is gone.
				this.send({ kind: 'removed', call: message.call }).catch(() => undefined)
				return
			default:
				this.#options.receive(message)
		}
	}

	/** Waits for everybody who may hold a connection that was opened before `removal`. */
	#count(removal: Removal): void {
		const since = Date.now() - BEATS_HEARD * this.#beatMs
		for (const [other, heardAt] of this.#others) if (heardAt < since) this.#others.delete(other)
		removal.waiting = new Set(this.#others.keys())
		this.#settle(removal)
	}

	#done(removal: Removal, other: string): void {
		removal.done.add(other)
		this.#settle(removal)
	}

	#settle({ done, waiting, settle }: Removal): void {
		if (waiting !== null && [...waiting].every((other) => done.has(other))) settle(true)
	}

	/** The whole sealed text once its last part came. Anybody may send here, so a part out of place only drops what it is part of. */
	#assembled(payload: string): string | null {
		const [id = '', part = '', count = '', text = ''] = payload.split(':')
		const parts = Number(count)
		if (!Number.isSafeInteger(parts) || parts < 1 || parts > MAX_PARTS) return null
		if (part === '0') this.#parts = { id, count: parts, text: '', next: 0 }
		const current = this.#parts
		if (current === null || current.id !== id || current.count !== parts || String(current.next) !== part) {
			this.#parts = null
			return null
		}
		current.text += text
		current.next++
		if (current.next < current.count) return null
		this.#parts = null
		return current.text
	}
}

/** Whether `work` was done within `ms`; its own failure is the caller's. */
async function settled(work: Promise<void>, ms: number): Promise<boolean> {
	const late = Promise.withResolvers<boolean>()
	const timer = setTimeout(() => late.resolve(false), ms)
	try {
		return await Promise.race([work.then(() => true), late.promise])
	} finally {
		clearTimeout(timer)
	}
}
