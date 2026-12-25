// What a writing site tells the hub of the live connections, after its commit. Its changes: what the triggers wrote down in
// its transaction (ADR-0106). And what it asked for by `ctx.live.close(person)` (ADR-0105), which ends what the person
// holds open, for an application that took access away and does not wait until the proxy decides their connections again:
// it is written down in the transaction as the loss of access that a trigger sees, so it is told as surely and as early.
// A page that comes back at once is decided on what the site wrote, and a rollback tells nothing.

import type { LiveBatch, Session } from '@fabrika/db/framework'
import type { LiveEnd } from '../live/hub'
import { LIVE_ENDS, LIVE_LOOK_MS, type LivePort } from '../live/port'
import type { RoomRules } from '../live/rooms'
import type { LiveTeller, Telling } from '../live/telling'
import { CapabilityRefusedError } from './capability'
import type { LiveAnswers } from './live-query'

/** What `ctx.live` of every site of one `boot` reaches. */
export interface LiveReach {
	/** Whether the vocabulary declares `realtime: true`; without it no site has `ctx.live`. */
	readonly declared: boolean
	/** The contract's. */
	readonly dimensions: ReadonlySet<string>
	/** What it says of who sees whom (ADR-0112); empty where nobody does. */
	readonly rules: RoomRules
	/** `null` where the environment runs no hub: nobody holds a connection there. */
	readonly hub: LivePort | null
	/** `null` where the contract has no `realtime`. */
	readonly teller: LiveTeller | null
	/** `null` where no page could show a grant to a hub. */
	readonly answers: LiveAnswers | null
}

/** The ends one transaction asks for. Many more are an application that shuts everybody out, which is its `caller` rule. */
export const LIVE_CLOSES_PER_TRANSACTION = LIVE_ENDS
/** Above any principal id of IAM and any connection id of the hub. */
const ID_LENGTH = 200

export interface LiveSite {
	/** What the site's context gains: `live`, or nothing in a contract without `realtime`. */
	readonly context: { readonly live?: { readonly close: (person: unknown, options?: unknown) => void } }
	/** The last statement of the site's transaction, once nothing else can write in it. */
	readonly beforeCommit: (session: Session) => Promise<void>
	/** Whether it took access from somebody: that is written down with the commit, also of a site that wrote nothing else. */
	readonly closes: () => boolean
	/**
	 * After the commit: tells of the changes, its own and what others left, and sends what was asked for; `null` when that
	 * is nothing. It never rejects: the changes a hub was not told of wait in the table, and a connection it was not told to
	 * close ends by the proxy's decision.
	 */
	readonly send: () => Telling | null
}

/** `origin` is the live connection of the page whose request the site serves, which the page names itself. */
export function liveSite(reach: LiveReach, site: string, check: () => void, origin: string | null = null): LiveSite {
	let written: LiveBatch | null = null
	let committed = false
	const asked = new Map<string, LiveEnd & { readonly principal: string }>()
	const close = (person: unknown, options?: unknown): void => {
		check()
		const principal = idOf(site, 'the person', person)
		const connection = connectionOf(site, options)
		const end = JSON.stringify([principal, connection])
		if (asked.size >= LIVE_CLOSES_PER_TRANSACTION && !asked.has(end)) {
			throw refused(site, `one transaction closes at most ${LIVE_CLOSES_PER_TRANSACTION} people's connections`)
		}
		asked.set(end, { principal, ...(connection === undefined ? {} : { connection }) })
	}
	const people = () => [...asked.values()].flatMap(({ principal, connection }) => connection === undefined ? [principal] : [])
	return {
		context: reach.declared ? { live: Object.freeze({ close }) } : {},
		closes: () => reach.teller !== null && people().length > 0,
		beforeCommit: async (session) => {
			written = await reach.teller?.written(session, people()) ?? null
			committed = true
		},
		send: () => {
			// The table does not hold the end of a single connection.
			const ends = [...asked.values()].filter((end) => end.connection !== undefined || written === null)
			const closed = reach.hub === null || ends.length === 0 ? null : endLive(reach.hub, site, ends)
			const telling = written === null ? null : reach.teller?.tell(written, origin, closed) ?? null
			if (telling !== null) return telling
			// A site that changed nothing live looks for what waits all the same.
			const rest = (committed ? reach.teller?.rest() : null) ?? null
			if (closed === null && rest === null) return null
			return { told: closed ?? Promise.resolve(), ended: closed, after: rest ?? Promise.resolve() }
		},
	}
}

/** Ends what was admitted up to now. A hub that was not told is a line in the log and nobody's failure. */
export async function endLive(hub: LivePort, site: string, ends: readonly LiveEnd[]): Promise<void> {
	try {
		// The time after the commit. The transaction's own is when it began, and a connection admitted while it ran was
		// admitted on what it took away.
		await hub.remove(ends, Date.now())
	} catch {
		console.error(`fabrika: ${site}: the hub was not told to close live connections; they end when the proxy refuses them: live_close_failed`)
	}
}

/**
 * `ctx.live.visible` of a job: who of `people` has a window of the application open that they look at now. A hub that
 * does not answer in time saw nobody, so the job goes on as if nobody looked.
 */
export async function visiblePeople(reach: LiveReach, site: string, people: unknown): Promise<readonly string[]> {
	if (reach.rules.rooms === undefined && reach.rules.online === undefined) {
		throw refused(site, 'a page says that it is looked at only where the contract declares rooms or online', 'visible')
	}
	if (!Array.isArray(people)) throw refused(site, 'it takes the ids of people', 'visible')
	const ids = [...new Set(people.map((person) => idOf(site, 'a person', person, 'visible')))]
	if (reach.hub === null || ids.length === 0) return []
	const { promise: late, resolve } = Promise.withResolvers<readonly string[]>()
	const timer = setTimeout(() => resolve([]), LIVE_LOOK_MS + 100)
	try {
		return await Promise.race([reach.hub.visible(ids), late])
	} catch {
		return []
	} finally {
		clearTimeout(timer)
	}
}

function connectionOf(site: string, options: unknown): string | undefined {
	if (options === undefined) return undefined
	if (typeof options !== 'object' || options === null || Object.keys(options).join() !== 'connection' || !('connection' in options)) {
		throw refused(site, 'it takes a person and optionally { connection: <id> }')
	}
	return idOf(site, 'the connection', options.connection)
}

function idOf(site: string, what: string, value: unknown, of = 'close'): string {
	if (typeof value !== 'string' || value === '' || value.length > ID_LENGTH) throw refused(site, `${what} is no id`, of)
	return value
}

function refused(site: string, message: string, of = 'close'): CapabilityRefusedError {
	return new CapabilityRefusedError('refused_live', `${site}: ctx.live.${of}: ${message}`)
}
