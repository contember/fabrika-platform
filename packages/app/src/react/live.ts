// `useLiveStatus`: how the page learns of changes right now, for a status bar and a "new version" prompt.

import { useSyncExternalStore } from 'react'
import type { LiveStatus } from '../client/live'
import { useFabrika } from './provider'

/** Whether the page is connected, when what it shows was last known to be current, and whether a newer version is deployed. */
export function useLiveStatus(): LiveStatus {
	const { live } = useFabrika('useLiveStatus')
	return useSyncExternalStore((listener) => live.subscribe(listener), () => live.status, () => live.status)
}
