import { type FleetData, type FleetFlag, fleetFlag } from './fleet'

export interface FleetFilter {
	flag: FleetFlag | null
	query: string
}

/** The filter the page's address names. */
export function filterOf(params: { flag?: string; q?: string }): FleetFilter {
	return { flag: fleetFlag(params.flag), query: params.q ?? '' }
}

const addressOf = ({ flag, query }: FleetFilter): string => JSON.stringify([flag, query])

/**
 * Which loads of the Fleet page read the planes. The router runs the loader for every change of the address, a filter's
 * included, and IAM audits each read, so an address the open page itself chose is answered by the last read, also one
 * still running. Any other load reads: opening the page, a refresh, a link to another filter.
 */
export class FleetLoads {
	#read: () => Promise<FleetData>
	#last: { address: string; fleet: Promise<FleetData> } | null = null
	#answered: Promise<FleetData> | null = null
	#open = false
	#chosen = new Set<string>()
	#view = 0

	constructor(read: () => Promise<FleetData>) {
		this.#read = read
	}

	/** `view` changes when the address was chosen outside the page, whose filter then starts over from it. */
	async load(filter: FleetFilter): Promise<{ fleet: FleetData; view: number }> {
		const address = addressOf(filter)
		const chosen = this.#chosen.delete(address)
		if (this.#last !== null && this.#open && chosen) {
			this.#last.address = address
		} else {
			if (this.#last?.address !== address) this.#view++
			const last = { address, fleet: this.#read() }
			this.#last = last
			// The open page keeps its data when a refresh fails, so its filters keep answering from that data too. A
			// filter's load succeeds, so the notice goes; the time of the snapshot beside the refresh button still tells its age.
			last.fleet.then(() => {
				this.#answered = last.fleet
			}, () => {
				if (this.#last === last && this.#answered !== null) this.#last = { address: last.address, fleet: this.#answered }
			})
		}
		const view = this.#view
		const answered = this.#answered
		const { fleet } = this.#last
		// The filter waited for a refresh that then failed. Its load must not fail with it: the router would drop the page.
		return { fleet: await (chosen && answered !== null ? fleet.catch(() => answered) : fleet), view }
	}

	/** The page is about to navigate to this filter. */
	choose(filter: FleetFilter): void {
		this.#chosen.add(addressOf(filter))
	}

	/** The page is on screen until the returned function is called; what it chose does not outlive it. */
	open(): () => void {
		this.#open = true
		return () => {
			this.#open = false
			this.#chosen.clear()
		}
	}
}
