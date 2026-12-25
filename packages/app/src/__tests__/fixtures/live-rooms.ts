// Pages in the rooms of one place a hub runs in (ADR-0112): what they say, and whom their last frame showed them.

import { LIVE_LIMITS } from '../../live/protocol'
import { type Other, roomFrameSchema } from '../../live/room-protocol'
import { roomIdOf } from '../../live/rooms'
import { address, connected, keys, Page, until } from './live-pages'

export const roomOf = (value: string): string => roomIdOf('thread', 'thread', value)
/** What the application lets a person into the room by, once the hub, which has only just started, takes what is decided now. */
export const ticketOf = (principal: string, value = '1', external = false): string =>
	keys.admit({
		principal,
		external,
		startedAt: Date.now() + LIVE_LIMITS.clocksMs + 1,
		until: Date.now() + 300_000,
		room: roomOf(value),
		name: 'thread',
	})
export const join = (page: Page, principal: string, value = '1'): void =>
	page.send({ type: 'room', op: 'join', room: roomOf(value), grant: ticketOf(principal, value) })
export const say = (page: Page, state: object, value = '1'): void => page.send({ type: 'room', op: 'set', room: roomOf(value), state })

/** Whom the last frame of the room showed the page; `null` before the first. */
export function shown(page: Page, value = '1'): readonly Other[] | null {
	const last = page.texts.flatMap((text) => roomFrameSchema.safeParse(JSON.parse(text)).data ?? []).filter((frame) => frame.room === roomOf(value)).at(
		-1,
	)
	return last?.op === 'state' ? last.others : null
}
export const sees = (page: Page, people: readonly string[], ms?: number): Promise<unknown> =>
	until(() => JSON.stringify(shown(page)?.map(({ principal }) => principal) ?? []) === JSON.stringify(people), ms)

/** A page of `person` that is looked at and in the room. */
export async function present(origin: string, person: string): Promise<Page> {
	const page = await connected(() => new Page(address(origin, person)))
	page.send({ type: 'page', visible: true })
	join(page, person)
	await page.settled()
	return page
}
