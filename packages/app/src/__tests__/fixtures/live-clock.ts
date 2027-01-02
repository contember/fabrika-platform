// The clock of a page under test: time passes only when the test lets it.

export class Clock {
	time = 1_000_000
	/** How long the computer slept, while its timers stood still. */
	slept = 0
	#timers = new Set<{ readonly at: number; readonly run: () => void }>()
	now = (): number => this.time + this.slept
	/** How far the person's clock was set back. */
	back = 100_000
	date = (at: number): number => at - this.back

	after = (ms: number, run: () => void): () => void => {
		const timer = { at: this.time + ms, run }
		this.#timers.add(timer)
		return () => this.#timers.delete(timer)
	}

	get waiting(): number {
		return this.#timers.size
	}

	/** Lets `ms` pass, timer by timer, and the answers of the requests each started. */
	async pass(ms: number): Promise<void> {
		const end = this.time + ms
		let runs = 0
		for (;;) {
			await answered()
			// A timer that sets itself again for now would keep the test here for ever.
			if (runs++ > 10_000) throw new Error('the page never comes to rest')
			const next = [...this.#timers].filter(({ at }) => at <= end).sort((left, right) => left.at - right.at)[0]
			if (next === undefined) break
			this.#timers.delete(next)
			this.time = Math.max(this.time, next.at)
			next.run()
		}
		this.time = end
	}
}

/** Lets what waits for an answer already given go on. */
export const answered = async (): Promise<void> => {
	for (let turn = 0; turn < 10; turn++) await Promise.resolve()
}
