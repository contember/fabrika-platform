// The log of a registry run, read while the run writes it: one blob in the registry's own storage, under a signed URL
// the registry hands out (`acr.ts`, `runLogUrl`). A deploy relays it into its run log.
//
// - **The URL is a credential** that reads this one blob. It is never logged, kept past the reader or put into an
//   error, and no request to it follows a redirect.
// - A page is a `Get Blob` of the bytes after the last line read, at most `RUN_LOG_PAGE_BYTES`. Only whole lines are
//   answered, so a line the run is still writing is read again; `last` takes what is left once the run ended.
// - **Reading a log never fails a deploy.** Whatever goes wrong answers a page without lines, and the next page asks for
//   the URL again: a signature expires, and a queued run may have no blob yet.
// - The build runs the application's own code, so a line may hold anything. The registry masks the values the run was
//   handed as secrets; a signature in a URL is masked here, and characters that steer a terminal are dropped.
//
// UNVERIFIED: that the blob grows while the run runs, that its URL may read a range, and that a range past its end is
// answered with a 416 follow the Blob Storage REST reference and how `az acr task logs` reads a run; none was checked
// against a registry.

import type { AcrClient } from './acr'
import { isBlobUploadUrl } from './blob-upload'

/** The most of a log one page reads. */
export const RUN_LOG_PAGE_BYTES = 256 * 1024
/** The deadline of one page, its bytes read included. */
const PAGE_TIMEOUT_MS = 10_000
const NEWLINE = 0x0a

export interface RunLogPage {
	readonly lines: readonly string[]
	/** Whether the log has `more` now, the page reached its `end` as it is now, or could not be read (`unread`). */
	readonly state: 'more' | 'end' | 'unread'
}

/** Reads one run's log from its start, a page at a time. */
export interface RunLogReader {
	/** The next page. `last` also takes a line without its end: the run writes no more. */
	next(last: boolean, signal: AbortSignal): Promise<RunLogPage>
}

export interface RunLogOptions {
	readonly fetch?: (input: string, init: RequestInit) => Promise<Response>
}

const UNREAD: RunLogPage = { lines: [], state: 'unread' }

/**
 * A line as the run log shows it. A signature is masked after any character but a letter, so also where a tool printed
 * the URL as JSON (`\u0026sig=`) and under another cloud's name (`X-Amz-Signature=`).
 */
const shown = (line: string): string =>
	line
		// oxlint-disable-next-line no-control-regex -- the escape sequences and control characters are what is taken out
		.replace(/\u001b\[[0-9;?]*[A-Za-z]|[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '')
		.replace(/((?:^|[^a-z])(?:sig|signature)=)[^&\s"'\\]+/gi, '$1…')
		.trimEnd()

/** At most `limit` bytes of `body`; the rest is not read. */
async function bounded(body: ReadableStream<Uint8Array>, limit: number): Promise<Uint8Array> {
	const reader = body.getReader()
	const bytes = new Uint8Array(limit)
	let length = 0
	try {
		for (let next = await reader.read(); !next.done && length < limit; next = await reader.read()) {
			const taken = next.value.subarray(0, limit - length)
			bytes.set(taken, length)
			length += taken.byteLength
		}
	} finally {
		await reader.cancel().catch(() => {})
	}
	return bytes.subarray(0, length)
}

export function runLogReader(acr: Pick<AcrClient, 'runLogUrl'>, runId: string, options: RunLogOptions = {}): RunLogReader {
	const send = options.fetch ?? ((input: string, init: RequestInit) => fetch(input, init))
	let url: string | null = null
	let offset = 0
	return {
		async next(last, signal) {
			try {
				const stop = AbortSignal.any([signal, AbortSignal.timeout(PAGE_TIMEOUT_MS)])
				url ??= await acr.runLogUrl(runId, stop)
				if (url === null || !isBlobUploadUrl(url)) {
					url = null
					return UNREAD
				}
				const range = `bytes=${offset}-${offset + RUN_LOG_PAGE_BYTES - 1}`
				const response = await send(url, { method: 'GET', headers: { range }, redirect: 'manual', signal: stop })
				// A whole blob in place of a range is this page only at the log's start.
				if (response.body === null || !(response.status === 206 || (response.status === 200 && offset === 0))) {
					await response.body?.cancel().catch(() => {})
					// Nothing past what was read: the URL is good. Anything else may be its signature.
					if (response.status === 416) return { lines: [], state: 'end' }
					url = null
					return UNREAD
				}
				const bytes = await bounded(response.body, RUN_LOG_PAGE_BYTES)
				const full = bytes.byteLength === RUN_LOG_PAGE_BYTES
				const lineEnd = bytes.lastIndexOf(NEWLINE) + 1
				// The log's last bytes are a line without its end only when the run writes no more. A line longer than a page
				// is cut rather than waited for.
				const whole = full ? lineEnd === 0 : last
				const taken = whole ? bytes.byteLength : lineEnd
				offset += taken
				const lines = new TextDecoder().decode(bytes.subarray(0, taken)).split('\n').map(shown).filter((line) => line !== '')
				return { lines, state: full ? 'more' : 'end' }
			} catch {
				url = null
				return UNREAD
			}
		},
	}
}
