// How the console words where the installation's data lies (ADR-0113). The provider reads and judges each store; this
// file only names the judgement and orders the rows.

import type { Lamp } from '../components/Status'
import type { DataJurisdictionResponse, DataJurisdictionSettingResponse } from './api'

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
	{ state, until, endOnlyWarns }: Pick<JurisdictionException, 'state' | 'until' | 'endOnlyWarns'>,
): { readonly lamp: Lamp; readonly text: string } => {
	switch (state) {
		case 'ended':
			return endOnlyWarns === true
				? { lamp: 'wait', text: `Ended on ${until}, deploys only warn` }
				: { lamp: 'stop', text: `Ended on ${until}` }
		case 'endsSoon':
			return { lamp: 'wait', text: `Ends on ${until}` }
		case 'inForce':
			return { lamp: 'ok', text: `Until ${until}` }
	}
}

/** The Settings tile's one line: the setting alone, since where the data lies takes a request per store. */
export function jurisdictionSummary({ setting }: DataJurisdictionSettingResponse): { lamp: Lamp; text: string } {
	if (setting === null) return { lamp: 'idle', text: 'Not reported by the provider' }
	if (setting.jurisdiction === null) return { lamp: 'idle', text: 'None stated' }
	const name = setting.jurisdiction.toUpperCase()
	const counted = (count: number) => `${count} ${count === 1 ? 'exception' : 'exceptions'}`
	const past = setting.exceptions.filter(({ state }) => state === 'ended')
	const refusing = past.filter(({ endOnlyWarns }) => endOnlyWarns !== true).length
	const ending = setting.exceptions.filter(({ state }) => state === 'endsSoon').length
	if (past.length > 0) return { lamp: refusing > 0 ? 'stop' : 'wait', text: `${name} · ${counted(past.length)} ended` }
	if (ending > 0) return { lamp: 'wait', text: `${name} · ${counted(ending)} ending soon` }
	return { lamp: 'ok', text: setting.exceptions.length === 0 ? `${name} · no exceptions` : `${name} · ${counted(setting.exceptions.length)}` }
}
