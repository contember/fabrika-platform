// A word in the log about clocks that are far apart (ADR-0105). Every rule here holds with them, but a person may be
// refused a connection, or keep one for longer than `close` promises, and nothing else would tell the operator why.

/** More than a slow machine or a slow network explains. */
const APART_MS = 30_000
const SAID_MS = 60_000

/** One of them says it at most once a minute. */
export class ClockWatch {
	#saidAt = Number.NEGATIVE_INFINITY

	/** `at` is when `who` decided something by its own clock; it arrives here at `now`. */
	compare(who: string, at: number, now: number): void {
		if (Math.abs(at - now) <= APART_MS || Math.abs(now - this.#saidAt) < SAID_MS) return
		this.#saidAt = now
		const apart = `${Math.round(Math.abs(at - now) / 1_000)} s ${at > now ? 'ahead of' : 'behind'}`
		console.error(`fabrika: the clock of ${who} is ${apart} this one, which live connections are judged by: live_clocks_apart`)
	}
}
