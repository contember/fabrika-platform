// What an SPA mount tells its page at `<prefix>/__fabrika-config.json`, as the page reads it: where its errors go, the
// release it was loaded from, and how it learns of changes (ADR-0105).

import { z } from 'zod/v4'
import type { RpcFetch } from './transport'

const PageConfigSchema = z.object({
	dsn: z.string().nullable(),
	release: z.string().nullable(),
	environment: z.string().nullable(),
	// A way this page does not know counts as none.
	live: z.enum(['socket', 'poll']).optional().catch(undefined),
	looks: z.boolean().optional().catch(undefined),
})
export type PageConfig = z.output<typeof PageConfigSchema>

const FIRST_WAIT_MS = 15_000
const LAST_WAIT_MS = 5 * 60_000

/** The browser config in `value`, or `null` when it is none. */
export function pageConfigOf(value: unknown): PageConfig | null {
	const parsed = PageConfigSchema.safeParse(value)
	return parsed.success ? parsed.data : null
}

/**
 * Reads the browser config at `url` and hands it to `use`, whose answer is called once the page leaves. A mount that
 * serves none, as in a test, uses nothing. A read that got no answer (no network, a server in trouble) is tried again.
 */
export function withPageConfig(url: string, fetch: RpcFetch, use: (config: PageConfig) => () => void): () => void {
	let stopped = false
	let stop = (): void => {}
	const read = async (wait: number): Promise<void> => {
		let config: PageConfig | null = null
		let answered = false
		try {
			const response = await fetch(url, { credentials: 'same-origin' })
			answered = response.status < 500
			config = response.ok ? pageConfigOf(await response.json()) : null
		} catch {
			// Unanswered, or no JSON.
		}
		if (stopped) return
		if (config !== null) stop = use(config)
		else if (!answered) {
			const timer = setTimeout(() => void read(Math.min(wait * 2, LAST_WAIT_MS)), wait)
			stop = () => clearTimeout(timer)
		}
	}
	void read(FIRST_WAIT_MS)
	return () => {
		stopped = true
		stop()
	}
}
