// The renewal of a live connection (ADR-0105): the one body the framework's own live rows read.

import { z } from 'zod/v4'
import { HttpError } from '../errors'

/** The id the hub gave the connection in its `hello`. */
const renewalSchema = z.strictObject({ connection: z.string().min(1).max(64) })

/** The connection a renewal names (400 `live_renewal` otherwise). */
export function renewedConnection(body: Uint8Array): string {
	let json: unknown
	try {
		json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body))
	} catch {
		throw new HttpError(400, 'live_renewal', 'The body is no JSON')
	}
	const parsed = renewalSchema.safeParse(json)
	if (!parsed.success) {
		throw new HttpError(400, 'live_renewal', 'The body names no connection: { connection }')
	}
	return parsed.data.connection
}
