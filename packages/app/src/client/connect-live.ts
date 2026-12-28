// `connectLive`: the page's live connection (ADR-0105) for an application that keeps what it read in a store of its own.
// `FabrikaProvider` starts the same connection over the cache of the hooks, so a page needs one or the other.

import { BROWSER_CONFIG_FILE, joinPath, PAGE_CALLER_FILE } from '../contract/defaults'
import { withPageConfig } from './browser-config'
import { type PageCaller, PagePerson, parsePageCaller, type WhosePage } from './caller'
import type { CallOptions } from './contract'
import { browserPorts, LiveClient, type LiveQueries, type LiveStatus } from './live'
import type { RpcFetch } from './transport'

export interface ConnectLiveOptions extends Omit<LiveQueries, 'whose' | 'another'> {
	/** The prefix of the SPA mount the page is served from: the browser config is `<spa>/__fabrika-config.json`. */
	readonly spa?: string
	/** What the browser config and the renewals are fetched with; the global `fetch` by default. */
	readonly fetch?: RpcFetch
}

/** How long the proxy may take to say whose page it is. */
const ANSWER_MS = 10_000

export interface PageConnection {
	/** Another object whenever something of it changed, and the same one until then. */
	readonly status: LiveStatus
	/** Calls `listener` after every change of `status`, until the answered function is called. */
	readonly subscribe: (listener: () => void) => () => void
	/**
	 * What a query of the typed client takes as its options when the page shows its answer under `key`, any name the store
	 * gives it: `api.letters.list(input, live.reading(key))`. The page is told when that changes, and `refresh` asks for the
	 * keys that did. Taken anew for each read of the key, right before it; with `more` for one that adds to what the key
	 * shows, as the next page of a list does.
	 */
	readonly reading: (key: string, options?: { readonly more?: boolean }) => CallOptions
	/** What a mutation takes as its options, so the page does not read once more what the store reads after it anyway. */
	readonly writing: () => CallOptions
	/** What `joinRoom` and `watchOnline` take the connection by (ADR-0112). */
	readonly line: LiveClient
	/** Ends the connection and the clock for good. What the page shows stays. */
	readonly stop: () => void
}

/** The caller document; `null` where the proxy admits nobody, `undefined` where it did not say. */
async function callerAt(url: string, send: RpcFetch): Promise<PageCaller | null | undefined> {
	try {
		const response = await send(url, { credentials: 'same-origin', signal: AbortSignal.timeout(ANSWER_MS) })
		if (response.ok) return parsePageCaller(await response.json())
		return response.status === 401 || response.status === 403 ? null : undefined
	} catch {
		return undefined
	}
}

/** Runs the page's own code; a mistake of it must not leave the page without a connection too. */
function guarded(run: () => void): void {
	try {
		run()
	} catch (error) {
		reportError(error)
	}
}

/**
 * Keeps what the page shows up to date, the way the mount's browser config says: `refresh` runs when something it was read
 * with `reading` changed, and every 15 s while the page is visible, for what nobody tells of; `wipe` once the person's
 * access ended, or once the page is another person's, after a sign-in in the same browser. A mount without `realtime`
 * serves no such way, and the status stays `off`; so it does outside a browser.
 *
 * Without `drop` one answer that ends has everything wiped. A write of the page that takes longer than a second no longer
 * holds back the reads of what it changed: such a query is read then, and once more after the write.
 */
export function connectLive(options: ConnectLiveOptions): PageConnection {
	const send: RpcFetch = options.fetch ?? ((input, init) => fetch(input, init))
	const person = new PagePerson()
	const callerUrl = joinPath(options.spa ?? '/', PAGE_CALLER_FILE)
	/** Whether the document that says for whom the page began to read did not come. */
	let unnamed = false
	const begins = async (): Promise<void> => {
		const learned = person.begins()
		unnamed = false
		const caller = await callerAt(callerUrl, send)
		learned(caller)
		unnamed = caller === undefined
	}
	const { drop } = options
	const client = new LiveClient({
		async whose(): Promise<WhosePage> {
			const learned = person.asks()
			return learned(await callerAt(callerUrl, send))
		},
		async named() {
			if (unnamed) await begins()
		},
		async refresh(again, due) {
			try {
				return await options.refresh(again, due)
			} catch {
				// Not all of it was answered: the clock asks again.
				return false
			}
		},
		wipe() {
			void begins()
			guarded(() => options.wipe())
		},
		...(drop === undefined ? {} : { drop: (key: string) => guarded(() => drop.call(options, key)) }),
	})
	const ports = typeof window === 'undefined' ? null : browserPorts(window, send)
	if (ports !== null) client.expect(ports)
	const cancel = ports === null
		? () => {}
		: withPageConfig(joinPath(options.spa ?? '/', BROWSER_CONFIG_FILE), send, (config) => {
			if (config.live !== undefined) void begins()
			return client.start(config, ports)
		})
	return {
		get status() {
			return client.status
		},
		subscribe: (listener) => client.subscribe(listener),
		reading: (key, read) => client.reading(key, read?.more),
		writing: () => client.writing(),
		line: client,
		stop() {
			cancel()
			client.stop()
		},
	}
}
