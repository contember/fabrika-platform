// The bodies the framework's own live rows read: the renewal of a live connection (ADR-0105), and the way into a room
// (ADR-0112).

import { z } from 'zod/v4'
import { HttpError } from '../errors'

/** The id the hub gave the connection in its `hello`. */
const renewalSchema = z.strictObject({ connection: z.string().min(1).max(64) })

const joinSchema = z.union([
	z.strictObject({ room: z.string().max(200), key: z.record(z.string(), z.string().min(1).max(500)) }),
	z.strictObject({ online: z.literal(true) }),
])
/** A room of the contract with the key of its object, `{ noteId: '…' }`, or who is online. */
export type AskedRoom = z.output<typeof joinSchema>

/** The connection a renewal names (400 `live_renewal` otherwise). */
export function renewedConnection(body: Uint8Array): string {
	const parsed = renewalSchema.safeParse(jsonOf(body, 'live_renewal'))
	if (!parsed.success) {
		throw new HttpError(400, 'live_renewal', 'The body names no connection: { connection }')
	}
	return parsed.data.connection
}

/** The room a page asks to be let into (400 `live_join` otherwise). */
export function askedRoom(body: Uint8Array): AskedRoom {
	const parsed = joinSchema.safeParse(jsonOf(body, 'live_join'))
	if (!parsed.success) throw new HttpError(400, 'live_join', 'The body names no room: { room, key } or { online: true }')
	return parsed.data
}

function jsonOf(body: Uint8Array, code: string): unknown {
	try {
		return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body))
	} catch {
		throw new HttpError(400, code, 'The body is no JSON')
	}
}
