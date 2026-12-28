// The live connection's wire (ADR-0105): the frames between a page and the hub, the codes a connection ends with and
// its limits. A frame of an unknown type is ignored by both sides, so a later release may add one; a change that an
// open page would misread raises `LIVE_PROTOCOL`. The browser client and the hub read this module, so it stays free of both.

import { z } from 'zod/v4'

export const LIVE_PROTOCOL = 1
/** The socket URL's query parameter that names the protocol the page speaks. */
export const LIVE_PROTOCOL_PARAM = 'v'
/** The text a page sends to keep the connection open, and its answer; neither is a frame, and neither wakes the hub. */
export const LIVE_PING = 'ping'
export const LIVE_PONG = 'pong'

export const LIVE_CLOSE = Object.freeze({
	/** The page broke the protocol or its limits. */
	protocol: 1008,
	/** The hub lost track of the changes, or of who may hear of them, as when a deploy migrated; the page connects again and catches up. */
	restart: 1012,
	/** The application ended it, as for a person it no longer admits: drop what is shown, then ask again. */
	removed: 4403,
	/** It was not renewed in time: renew, and what the proxy answers says whether to connect again. */
	expired: 4408,
	/** The person opened more connections than one may hold; this was the one the proxy admitted first. */
	superseded: 4409,
	/** The hub does not speak the page's protocol; a newer page does. */
	version: 4426,
})

export const LIVE_LIMITS = Object.freeze({
	frameBytes: 64 * 1024,
	framesPerSecond: 20,
	connectionsPerPerson: 20,
	topicsPerConnection: 1_000,
	/** The most one answer may be told of: a page then has room for a few of them, and the answer grows by some 7 KB at most. */
	topicsPerGrant: 500,
	/** How long an answer is told of at most; the page then asks again, and is decided again. */
	grantMs: 5 * 60_000,
	/** The most in one frame, and the most a connection holds. Topics that start and end together count as one. */
	grantsPerConnection: 100,
	/** How many changes the hub keeps for a page that comes back, how many topics in them, and for how long. */
	changes: 10_000,
	changedTopics: 100_000,
	changesMs: 10 * 60_000,
	/**
	 * How long a connection lives on one admission. With the proxy's revocation feed (30 s) that makes 70 s at most from
	 * the end of a session to the end of its connections.
	 */
	admittedMs: 40_000,
	/**
	 * How long before its end the hub asks a connection to renew: long enough to get past a proxy that does not answer for
	 * a while, and at a random moment between these two, so the pages a deploy brought back together part again.
	 */
	renewBeforeMs: Object.freeze({ least: 15_000, most: 20_000 }),
	/** How soon it asks again while no renewal comes. The page keeps no clock of its own, which a hidden one runs slowly. */
	renewAgainMs: 5_000,
	/**
	 * How far the clocks of two machines may be apart. What is compared across them errs by this much to the safe side: a
	 * connection is ended rather than kept, and a change told once more rather than not at all.
	 */
	clocksMs: 5_000,
})

/** A topic as it travels: 8 bytes of an HMAC over its name, base64url. The name never leaves the application. */
export const LIVE_TOPIC = /^[A-Za-z0-9_-]{11}$/

const TOPIC_LENGTH = 11

/** Topics as one string, as a grant holds them: each has the same length. */
export function unpackTopics(packed: string): string[] {
	const topics: string[] = []
	for (let at = 0; at + TOPIC_LENGTH <= packed.length; at += TOPIC_LENGTH) topics.push(packed.slice(at, at + TOPIC_LENGTH))
	return topics
}

/** A connection's id, as `randomId` makes them. */
export const LIVE_CONNECTION = /^[A-Za-z0-9_-]{22}$/

/**
 * Names the page's own connection with each of its requests, so the page knows the changes it made itself. The page says
 * it, so it is not among the `X-Fabrika-` headers, which every proxy deletes from what a client sends.
 */
export const LIVE_CONNECTION_HEADER = 'Fabrika-Connection'

const topics = z.array(z.string().regex(LIVE_TOPIC))
const grants = z.array(z.string())
/** Grants as a page sends them: a frame has no more than a connection holds, and each is short enough to be named back in one. */
const presented = z.array(z.string().max(LIVE_LIMITS.frameBytes / 2).regex(/^[A-Za-z0-9_.-]*$/)).max(LIVE_LIMITS.grantsPerConnection)

/**
 * What a query's answer says of its own freshness, beside its `result` (ADR-0106): only to a page that named its
 * connection, or `-` before it has one. `grant` goes into a `sub` or a `resume` as it is.
 */
export const liveTicketSchema = z.object({
	grant: z.string().optional(),
	/** How long the grant holds from now, in milliseconds: the page's clock may say anything. Ask again a little sooner. */
	for: z.number().optional(),
	/** What the answer shows is the person's until then only: drop it, and then ask again. */
	ends: z.literal(true).optional(),
	/** Not every change of it is told: ask by the clock as well. */
	poll: z.literal(true).optional(),
})
export type LiveTicket = z.output<typeof liveTicketSchema>

/** `LIVE_CONNECTION_HEADER` of a page that waits for changes and has no connection yet. */
export const LIVE_NO_CONNECTION = '-'

const clientFrameSchema = z.discriminatedUnion('type', [
	/**
	 * Tell me about what these grants cover; a grant is what a query's answer carried. What changed since that query was
	 * read comes at once, unless a grant this connection holds told of it already. A query whose topic changes while it is
	 * being read is read again.
	 */
	z.object({ type: z.literal('sub'), grants: presented }),
	z.object({ type: z.literal('unsub'), topics }),
	/**
	 * I am back: what did I miss after `cursor` of `epoch`? Its grants are those the lost connection had taken, which a
	 * `pong` that came after their `sub` proves. Any other goes into a `sub`: nobody was telling of its topics.
	 */
	z.object({ type: z.literal('resume'), epoch: z.string(), cursor: z.string(), grants: presented }),
])
export type ClientFrame = z.output<typeof clientFrameSchema>

const cursor = z.string().optional()

const serverFrameSchema = z.discriminatedUnion('type', [
	/** `cursor` looks new in every frame, moved or not. An external person gets none: their page reads anew when it comes back. */
	z.object({ type: z.literal('hello'), v: z.number(), epoch: z.string(), connection: z.string(), version: z.string().nullable(), cursor }),
	/** These topics changed. `origin` names the connection whose own request changed them, only to that connection. */
	z.object({ type: z.literal('changed'), topics, cursor, origin: z.string().optional() }),
	/** Everything up to `cursor` was sent. */
	z.object({ type: z.literal('cursor'), cursor: z.string() }),
	/** Renew through the proxy, now; asked again until it is done. */
	z.object({ type: z.literal('renew') }),
	/** A grant that covered these ended; nothing more comes for it. */
	z.object({ type: z.literal('expired'), topics }),
	/** These grants cover nothing (another person's, ended, or older than the hub remembers): read their queries again. */
	z.object({ type: z.literal('stale'), grants }),
	/** These grants do not fit on this connection: refresh their queries by the clock. */
	z.object({ type: z.literal('full'), grants }),
	/** The person lost access to something: drop everything and read it again. */
	z.object({ type: z.literal('access') }),
	/** The hub cannot tell what the page missed: read the visible queries again. */
	z.object({ type: z.literal('reset'), cursor: z.string() }),
])
export type ServerFrame = z.output<typeof serverFrameSchema>

const typed = z.looseObject({ type: z.string() })

export type Parsed<Frame> = { readonly kind: 'frame'; readonly frame: Frame } | { readonly kind: 'unknown' } | { readonly kind: 'malformed' }

export const parseClientFrame = (text: string): Parsed<ClientFrame> => parse(clientFrameSchema, text)
export const parseServerFrame = (text: string): Parsed<ServerFrame> => parse(serverFrameSchema, text)

function parse<Frame>(
	schema: z.ZodDiscriminatedUnion<readonly z.ZodObject<{ type: z.ZodLiteral<string> }>[]> & z.ZodType<Frame>,
	text: string,
): Parsed<Frame> {
	let value: unknown
	try {
		value = JSON.parse(text)
	} catch {
		return { kind: 'malformed' }
	}
	const known = schema.safeParse(value)
	if (known.success) return { kind: 'frame', frame: known.data }
	const other = typed.safeParse(value)
	return other.success && !schema.options.some((option) => option.shape.type.safeParse(other.data.type).success)
		? { kind: 'unknown' }
		: { kind: 'malformed' }
}
