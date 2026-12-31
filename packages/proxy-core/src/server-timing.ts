// Where the time of a signed-in person's request went, for their own browser's developer tools (`Server-Timing`). Every
// name is fixed here and every value is a whole number of milliseconds: nothing of the request, the person or the
// application is ever part of it.

export const SERVER_TIMING_HEADER = 'Server-Timing'

/**
 * `auth`: the whole decision, IAM's answer included. `db`: IAM's reads of the database within it, absent when a cached
 * token served the request. `app`: the wait for the upstream's response headers.
 */
export type ServerTimingMetric = 'auth' | 'db' | 'app'

/** One metric of the header, or null for a duration that is no usable number: another service's answer named it. */
export function serverTiming(metric: ServerTimingMetric, milliseconds: number | null): string | null {
	return typeof milliseconds === 'number' && Number.isFinite(milliseconds) && milliseconds >= 0
		? `fabrika-${metric};dur=${Math.round(milliseconds)}`
		: null
}
