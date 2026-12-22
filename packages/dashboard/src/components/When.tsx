import { fmtStamp, fmtWhen, NONE } from '../lib/format'

/**
 * A point in time the way every page shows one: in words within a week of now (`3 hours ago`, `in 2 days`), the short
 * date further away, and the full stamp, to the second and with its time zone, as the tooltip. `at` is epoch seconds.
 */
export function When({ at, missing = NONE }: { at: number | null | undefined; missing?: string }) {
	if (at === null || at === undefined) return <>{missing}</>
	return (
		<time dateTime={new Date(at * 1000).toISOString()} title={fmtStamp(at)}>
			{fmtWhen(at)}
		</time>
	)
}

/** An expiry inside a sentence: `never expires`, `expires in 3 days`, `expired yesterday`. `at` is epoch seconds, null for never. */
export function Expires({ at, nowMs = Date.now() }: { at: number | null | undefined; nowMs?: number }) {
	if (at === null || at === undefined) return <>never expires</>
	return (
		<>
			{at * 1000 <= nowMs ? 'expired' : 'expires'} <When at={at} />
		</>
	)
}
