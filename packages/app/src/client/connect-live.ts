// `connectLive`: the page's live connection (ADR-0105) for an application that keeps what it read in a store of its own.
// `FabrikaProvider` starts the same connection over the cache of the hooks, so a page needs one or the other.

import { BROWSER_CONFIG_FILE, joinPath } from '../contract/defaults'
import { withPageConfig } from './browser-config'
import { browserPorts, LiveClient, type LiveQueries, type LiveStatus } from './live'
import type { RpcFetch } from './transport'

export interface ConnectLiveOptions extends LiveQueries {
	/** The prefix of the SPA mount the page is served from: the browser config is `<spa>/__fabrika-config.json`. */
	readonly spa?: string
	/** What the browser config and the renewals are fetched with; the global `fetch` by default. */
	readonly fetch?: RpcFetch
}

export interface PageConnection {
	/** Another object whenever something of it changed, and the same one until then. */
	readonly status: LiveStatus
	/** Calls `listener` after every change of `status`, until the answered function is called. */
	readonly subscribe: (listener: () => void) => () => void
	/** Ends the connection and the clock for good. What the page shows stays. */
	readonly stop: () => void
}

/**
 * Keeps what the page shows up to date, the way the mount's browser config says: `refresh` runs every 15 s while the page
 * is visible, also while one that takes longer than a minute still runs, and `wipe` once the person's access ended. A
 * mount without `realtime` serves no such way, and the status stays `off`; so it does outside a browser.
 */
export function connectLive(options: ConnectLiveOptions): PageConnection {
	const client = new LiveClient({
		async refresh(again) {
			try {
				return await options.refresh(again)
			} catch {
				// Not all of it was answered: the clock asks again.
				return false
			}
		},
		wipe() {
			try {
				options.wipe()
			} catch (error) {
				// The page's own mistake, which must not leave it without a connection too.
				reportError(error)
			}
		},
	})
	const send: RpcFetch = options.fetch ?? ((input, init) => fetch(input, init))
	const stop = typeof window === 'undefined'
		? () => {}
		: withPageConfig(joinPath(options.spa ?? '/', BROWSER_CONFIG_FILE), send, (config) => client.start(config, browserPorts(window, send)))
	return {
		get status() {
			return client.status
		},
		subscribe: (listener) => client.subscribe(listener),
		stop,
	}
}
