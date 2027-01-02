// `usePresence` and `useOnline`: who else is there, over the provider's live connection (ADR-0112).

import { useCallback, useEffect, useRef, useState } from 'react'
import { NOBODY, ofRoom, type Online, placeOf, type PresenceOptions, type Present, type Room } from '../client/presence'
import type { Other } from '../live/room-protocol'
import { useFabrika } from './provider'

export interface PresenceState<S> {
	/** The others who have the same open, each person once. Nobody while the page has no live connection. */
	readonly others: readonly Present<S>[]
	/**
	 * Says what this person's state is now, whole; the same function in every render. It is sent once a second at most, the
	 * last one always. A field that expires lasts from the last time it was said, so an input says it at every key.
	 */
	readonly set: (state: S) => void
	/** Whether the others are not told that this person is there. */
	readonly hidden: boolean
}

type Asked = Parameters<typeof placeOf>[1]

/**
 * Who else has the same object open: `usePresence(thread, { threadId })`, where `thread` is `roomOf<typeof contract>()('thread')`.
 * The person is there while the component is mounted; `null` for the key is nowhere yet. Somebody who may not be there is
 * shown nobody.
 */
export function usePresence<K extends Readonly<Record<string, string>>, S extends Readonly<Record<string, unknown>>>(
	room: Room<K, S>,
	key: K | null,
	{ hidden = false }: PresenceOptions = {},
): PresenceState<S> {
	const { others, set } = usePlace('usePresence', key === null ? null : { room: room.room, key }, hidden)
	return { others: ofRoom<S>(others) ? others : [], set, hidden }
}

/**
 * Whoever has the application open, or had it a minute ago, for a person who holds the action that the contract's
 * `online` names; nobody for anybody else. This person is among them, unless `hidden`.
 */
export function useOnline({ hidden = false }: PresenceOptions = {}): readonly Online[] {
	return usePlace('useOnline', { online: true }, hidden).others
}

function usePlace(hook: string, asked: Asked | null, hidden: boolean) {
	const { live } = useFabrika(hook)
	const [shown, setShown] = useState<{ readonly of: string; readonly others: readonly Other[] }>({ of: '', others: NOBODY })
	const place = useRef<ReturnType<typeof placeOf> | null>(null)
	const text = JSON.stringify(asked)
	// The object is another one in each render, and `text` says whether it means another place.
	const latest = useRef(asked)
	latest.current = asked
	useEffect(() => {
		if (latest.current === null) return
		const own = placeOf(live, latest.current)
		const show = () => setShown({ of: text, others: own.others })
		const leave = own.enter(hidden, show)
		place.current = own
		show()
		return () => {
			place.current = null
			setShown({ of: '', others: NOBODY })
			leave()
		}
	}, [live, text, hidden])
	const set = useCallback((state: Readonly<Record<string, unknown>>) => place.current?.set(state), [])
	// The first render for another place comes before its effect, and those of the last one are not in it.
	return { others: shown.of === text ? shown.others : NOBODY, set }
}
