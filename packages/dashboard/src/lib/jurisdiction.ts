// How the console words where the installation's data lies (ADR-0113). The provider reads and judges each store; this
// file only names the judgement and orders the rows.

import type { Lamp } from '../components/Status'
import type { DataJurisdictionResponse } from './api'

export type JurisdictionReport = NonNullable<DataJurisdictionResponse['report']>
export type PlacedResource = JurisdictionReport['resources'][number]
export type JurisdictionException = JurisdictionReport['exceptions'][number]

export type Placement = 'unreadable' | 'outside' | 'excepted' | 'held' | 'unjudged'

export const placementOf = ({ place, judgement }: PlacedResource): Placement =>
	place.state === 'unreadable' ? 'unreadable' : judgement === 'refused' ? 'outside' : judgement ?? 'unjudged'

export const PLACEMENTS: Readonly<Record<Placement, { readonly lamp: Lamp; readonly label: string }>> = {
	outside: { lamp: 'stop', label: 'Outside' },
	unreadable: { lamp: 'wait', label: 'Unknown' },
	excepted: { lamp: 'wait', label: 'Exception' },
	held: { lamp: 'ok', label: 'Inside' },
	unjudged: { lamp: 'idle', label: 'Not checked' },
}

const ORDER: readonly Placement[] = ['outside', 'unreadable', 'excepted', 'held', 'unjudged']

/** What needs a person first. */
export const orderedResources = (resources: readonly PlacedResource[]): PlacedResource[] =>
	[...resources].sort((a, b) => ORDER.indexOf(placementOf(a)) - ORDER.indexOf(placementOf(b)) || a.resource.localeCompare(b.resource))

export const exceptionWording = (
	{ state, until }: Pick<JurisdictionException, 'state' | 'until'>,
): { readonly lamp: Lamp; readonly text: string } => {
	switch (state) {
		case 'ended':
			return { lamp: 'stop', text: `Ended on ${until}` }
		case 'endsSoon':
			return { lamp: 'wait', text: `Ends on ${until}` }
		case 'inForce':
			return { lamp: 'ok', text: `Until ${until}` }
	}
}

/** The Settings tile's one line. */
export function jurisdictionSummary({ report }: DataJurisdictionResponse): { lamp: Lamp; text: string } {
	if (report === null) return { lamp: 'idle', text: 'Not reported by the provider' }
	if (report.jurisdiction === null) return { lamp: 'idle', text: 'None stated' }
	const name = report.jurisdiction.toUpperCase()
	const count = (placement: Placement) => report.resources.filter((resource) => placementOf(resource) === placement).length
	const outside = count('outside')
	const ended = report.exceptions.filter(({ state }) => state === 'ended').length
	const unknown = count('unreadable')
	if (outside > 0) return { lamp: 'stop', text: `${name} · ${outside} outside` }
	if (ended > 0) return { lamp: 'stop', text: `${name} · ${ended} ended ${ended === 1 ? 'exception' : 'exceptions'}` }
	if (unknown > 0) return { lamp: 'wait', text: `${name} · ${unknown} unknown` }
	if (report.exceptions.length > 0) {
		return { lamp: 'wait', text: `${name} · ${report.exceptions.length} ${report.exceptions.length === 1 ? 'exception' : 'exceptions'}` }
	}
	return { lamp: 'ok', text: `${name} · everything inside` }
}
