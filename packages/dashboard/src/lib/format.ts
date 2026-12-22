// Tiny formatting helpers shared across pages. Mirrors the predecessor IAM admin UI's lib/format.ts.

/** What a cell or a fact shows for a value that is not there. */
export const NONE = 'none'

/**
 * Format an epoch-**seconds** timestamp as a short local date-time: `Dec 27, 01:05`, with the year only when it is not
 * this year's. The control plane stores and returns every timestamp in seconds (SQLite `unixepoch()`), so we scale to
 * millis for `Date`. The seconds and the time zone are in `fmtStamp`, which `When` shows as the tooltip.
 */
export function fmtDate(seconds: number | null | undefined, missing = NONE, nowMs: number = Date.now()): string {
	if (seconds === null || seconds === undefined) return missing
	const date = new Date(seconds * 1000)
	return date.toLocaleString(undefined, {
		year: date.getFullYear() === new Date(nowMs).getFullYear() ? undefined : 'numeric',
		month: 'short',
		day: 'numeric',
		hour: '2-digit',
		minute: '2-digit',
	})
}

/** The full stamp of an epoch-**seconds** timestamp, to the second and with its time zone: a tooltip's text. */
export function fmtStamp(seconds: number | null | undefined, missing = NONE): string {
	if (seconds === null || seconds === undefined) return missing
	return new Date(seconds * 1000).toLocaleString(undefined, {
		year: 'numeric',
		month: 'short',
		day: 'numeric',
		hour: '2-digit',
		minute: '2-digit',
		second: '2-digit',
		timeZoneName: 'short',
	})
}

const WEEK_SECONDS = 604_800
const RELATIVE_UNITS: readonly [Intl.RelativeTimeFormatUnit, number][] = [['day', 86_400], ['hour', 3600], ['minute', 60]]
// English, as the words around it are, whatever the browser's language. `always`, so a span of 24 to 47 hours reads
// "1 day ago" (an elapsed time) and never "yesterday" (a calendar day it may not have been).
const RELATIVE = new Intl.RelativeTimeFormat('en', { numeric: 'always' })

/**
 * An epoch-**seconds** timestamp within a week of now, past or future, in words (`3 hours ago`, `in 2 days`); further
 * away, the short date of `fmtDate`. The one rule every date on a page follows; `When` renders it with the full stamp.
 */
export function fmtWhen(seconds: number, nowMs: number = Date.now()): string {
	const delta = seconds - Math.floor(nowMs / 1000)
	const distance = Math.abs(delta)
	if (distance >= WEEK_SECONDS) return fmtDate(seconds, NONE, nowMs)
	if (distance < 45) return delta < 0 ? 'just now' : 'in a moment'
	for (const [unit, size] of RELATIVE_UNITS) {
		if (distance >= size) return RELATIVE.format(Math.trunc(delta / size), unit)
	}
	return RELATIVE.format(Math.sign(delta), 'minute')
}

/** Format an epoch-**milliseconds** timestamp (log lines carry `ts` in ms) as a local time. */
export function fmtTimeMs(ms: number): string {
	return new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

/** Human duration between two epoch-seconds stamps (e.g. `1m 12s`); `none` when either is missing. */
export function fmtDuration(startSeconds: number | null | undefined, endSeconds: number | null | undefined): string {
	if (startSeconds === null || startSeconds === undefined || endSeconds === null || endSeconds === undefined) return NONE
	const total = Math.max(0, endSeconds - startSeconds)
	const minutes = Math.floor(total / 60)
	const seconds = total % 60
	return minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`
}

/**
 * Compact "how long ago" for an epoch-**seconds** stamp, for feeds where the exact clock time is
 * noise (`4m`, `3h`, `6d`). Falls back to a date past a week, with the year only when it is not this year's, and to
 * `none` when absent.
 */
export function fmtAgo(seconds: number | null | undefined, nowMs: number = Date.now()): string {
	if (seconds === null || seconds === undefined) return NONE
	const elapsed = Math.max(0, Math.floor(nowMs / 1000) - seconds)
	if (elapsed < 45) return 'just now'
	if (elapsed < 3600) return `${Math.max(1, Math.floor(elapsed / 60))}m ago`
	if (elapsed < 86_400) return `${Math.floor(elapsed / 3600)}h ago`
	if (elapsed < 604_800) return `${Math.floor(elapsed / 86_400)}d ago`
	const date = new Date(seconds * 1000)
	const year = date.getFullYear() === new Date(nowMs).getFullYear() ? undefined : 'numeric'
	return date.toLocaleDateString(undefined, { year, month: 'short', day: 'numeric' })
}

/** Shorten a commit sha to its first 7 chars; `none` when absent. */
export function shortSha(sha: string | null | undefined): string {
	if (sha === null || sha === undefined || sha === '') return NONE
	return sha.slice(0, 7)
}

/** Drop the `refs/heads/` / `refs/tags/` prefix from a git ref for compact display. */
export function shortRef(ref: string): string {
	return ref.replace(/^refs\/(heads|tags)\//, '')
}

/** Shorten a trigger branch only when saving it still names the same ref; `refs/` is parsed as a full ref. */
export function editableTriggerRef(ref: string): string {
	return ref.replace(/^refs\/heads\/(?!refs\/)/, '')
}

/** A byte count in binary units, one decimal from KiB up. */
export function fmtBytes(bytes: number): string {
	const units = ['KiB', 'MiB', 'GiB', 'TiB']
	if (bytes < 1024) return `${bytes} B`
	let value = bytes / 1024
	let unit = 0
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024
		unit++
	}
	return `${value.toFixed(1)} ${units[unit]}`
}
