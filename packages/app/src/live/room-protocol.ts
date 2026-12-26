// What the hub says of who else is there (ADR-0112). It is apart from `protocol.ts`, so a page that shows nobody carries
// none of it: such a page takes these frames for ones of another release, and leaves them alone.

import { z } from 'zod/v4'

export const ROOM_WIRE = Object.freeze({
	stateBytes: 512,
	roomsPerConnection: 8,
	/**
	 * How long a grant of a room holds at most; the page then asks again, and is decided again. It is how long somebody stays
	 * whose right ended by what no row says of them, and a page asks as often as it renews its connection.
	 */
	grantMs: 60_000,
	/** A page says no more than one change of its state in this time. */
	changeMs: 1_000,
	/** How often a page that is looked at pings while it is in a room, and how long after its last ping it counts as gone. */
	pingMs: 5_000,
	silentMs: 15_000,
	/** How long somebody who closed the application still counts as online: about as long as it takes to come back. */
	onlineMs: 60_000,
})

/** The room everybody of the organisation is in who has the application open. No other has an id like this. */
export const ONLINE_ROOM = 'online'

/** A room's id: a hash of its name and the object it is about. */
export const ROOM_ID = /^(?:online|[A-Za-z0-9_-]{22})$/

const other = z.object({ principal: z.string(), state: z.record(z.string(), z.unknown()), since: z.number() })
/** Somebody in a room, as a page is shown them. */
export type Other = z.output<typeof other>

/** `state`: who is there now, all of them. `left`: the page is not in the room, whatever it was granted: it may ask again. */
export const roomFrameSchema = z.discriminatedUnion('op', [
	z.object({ type: z.literal('room'), op: z.literal('state'), room: z.string(), others: z.array(other) }),
	z.object({ type: z.literal('room'), op: z.literal('left'), room: z.string() }),
])
export type RoomFrame = z.output<typeof roomFrameSchema>

/** What `LIVE_JOIN_PATH` answers. */
export const roomTicketSchema = z.object({
	room: z.string(),
	grant: z.string(),
	/** How long the grant holds from now, in milliseconds: the page's clock may say anything. */
	for: z.number(),
	/** The room's fields that turn off by themselves, and after how many seconds. */
	expires: z.record(z.string(), z.number()).optional(),
})
export type RoomTicket = z.output<typeof roomTicketSchema>

/** What a page says. `join` again with a newer grant goes on being in the room. */
export type RoomClientFrame =
	| { readonly type: 'room'; readonly op: 'join'; readonly room: string; readonly grant: string; readonly hidden?: true }
	| { readonly type: 'room'; readonly op: 'leave'; readonly room: string }
	| { readonly type: 'room'; readonly op: 'set'; readonly room: string; readonly state: Readonly<Record<string, unknown>> }
