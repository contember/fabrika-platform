// `ctx.live` of a writing site (ADR-0105): `ctx.live.close(person)` ends what the person holds open, for an application
// that took access away and does not wait until the proxy decides their connections again. It records; the site sends
// it after its commit, so a page that comes back at once is decided on what the site wrote, and a rollback ends nothing.

import type { LiveEnd } from '../live/hub'
import type { LivePort } from '../live/port'
import { CapabilityRefusedError } from './capability'

/** What `ctx.live` of every site of one `boot` reaches. */
export interface LiveReach {
	/** Whether the vocabulary declares `realtime: true`; without it no site has `ctx.live`. */
	readonly declared: boolean
	/** `null` where the environment runs no hub: nobody holds a connection there. */
	readonly hub: LivePort | null
}

/** The ends one transaction asks for. Many more are an application that shuts everybody out, which is its `caller` rule. */
export const LIVE_CLOSES_PER_TRANSACTION = 100
/** Above any principal id of IAM and any connection id of the hub. */
const ID_LENGTH = 200

export interface LiveSite {
	/** What the site's context gains: `live`, or nothing in a contract without `realtime`. */
	readonly context: { readonly live?: { readonly close: (person: unknown, options?: unknown) => void } }
	/**
	 * Sends what was asked for, after the commit; `null` when that is nothing. It never rejects: what a hub was not told
	 * ends by the proxy's decision.
	 */
	readonly send: () => Promise<void> | null
}

export function liveSite(reach: LiveReach, site: string, check: () => void): LiveSite {
	const asked = new Map<string, LiveEnd>()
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
	return {
		context: reach.declared ? { live: Object.freeze({ close }) } : {},
		send: () => reach.hub === null || asked.size === 0 ? null : endLive(reach.hub, site, [...asked.values()]),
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

function connectionOf(site: string, options: unknown): string | undefined {
	if (options === undefined) return undefined
	if (typeof options !== 'object' || options === null || Object.keys(options).join() !== 'connection' || !('connection' in options)) {
		throw refused(site, 'it takes a person and optionally { connection: <id> }')
	}
	return idOf(site, 'the connection', options.connection)
}

function idOf(site: string, what: string, value: unknown): string {
	if (typeof value !== 'string' || value === '' || value.length > ID_LENGTH) throw refused(site, `${what} is no id`)
	return value
}

function refused(site: string, message: string): CapabilityRefusedError {
	return new CapabilityRefusedError('refused_live', `${site}: ctx.live.close: ${message}`)
}
