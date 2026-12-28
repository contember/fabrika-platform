import { ServerFault } from '../implement/faults'
import type { LiveEnd } from '../live/hub'
import type { LivePort } from '../live/port'

/** One `ctx.live.close` of the application: the person whose connections end, and the one connection when it named one. */
export interface TestLiveEnd {
	readonly person: string
	readonly connection?: string
}

/** The kit's stand-in for the hub of live connections (ADR-0105): a test opens no page, so it only records what the application ends. */
export class RecordingLive implements LivePort {
	readonly closed: TestLiveEnd[] = []

	open(): Promise<Response> {
		return Promise.reject(new ServerFault('live_unavailable', 'the test kit serves no live connection; `fabrika app dev` does', 503))
	}

	async renew(): Promise<boolean> {
		return false
	}

	async remove(ends: readonly LiveEnd[]): Promise<void> {
		for (const { principal: person, connection } of ends) {
			// Everybody's end is a deploy's, not the application's.
			if (person === null) continue
			this.closed.push(Object.freeze({ person, ...(connection === undefined ? {} : { connection }) }))
		}
	}

	async publish(): Promise<void> {}
}
