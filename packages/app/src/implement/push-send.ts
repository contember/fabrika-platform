// The push sender (ADR-0088 §5, §8): the framework job `fabrika-push`, which no contract can name (the `-`), runs every
// minute and pushes each due subscription once: an empty POST to its push service, authorized by a VAPID token signed
// (ES256, WebCrypto, Bun and workerd alike) with the pair the subscription was made with. Nothing the application wrote
// leaves with it: the worker reads the text from the inbox under the person's session. Runtime-neutral.
//
// Not built yet: the kick after the commit that wrote a notification (until then a notification waits for the next
// minute), and fencing the job's writes with its lease.

import type { FrameworkTables, Session } from '@fabrika/db/framework'
import { isPushServiceEndpoint, type VapidKeyPair } from './push-subscription'

/** The framework job's reserved name and schedule: a `-` no `c.cron` name may hold, every minute. */
export const PUSH_SENDER_JOB = 'fabrika-push'
export const PUSH_SENDER_SCHEDULE = '* * * * *'

export const PUSH_SEND_LIMITS = Object.freeze({
	/** One run's time, inside the minute until the next. */
	jobTimeoutMs: 50_000,
	/** One POST's time. */
	requestTimeoutMs: 10_000,
	/** Subscriptions one run reads. */
	batch: 200,
	/** Pushes one person gets an hour across their devices; the rest wait, and the next inbox read shows them. */
	perPersonHour: 30,
	/** How long a push service keeps an undelivered push: a day; the inbox holds the text for seven. */
	ttlSeconds: 86_400,
	/** How long a VAPID token lives: 12 hours (RFC 8292 allows 24). */
	tokenSeconds: 12 * 60 * 60,
	/** The bounds of a `Retry-After` the sender honours. */
	minRetryMs: 60_000,
	maxRetryMs: 60 * 60_000,
	/** How long a subscription waits after any other refusal. */
	failedRetryMs: 15 * 60_000,
})

export type PushOutcome =
	| { readonly kind: 'sent' }
	| { readonly kind: 'gone' }
	| { readonly kind: 'retry'; readonly afterMs: number }
	| { readonly kind: 'failed'; readonly status: number | null }

const encoder = new TextEncoder()

function base64Url(bytes: Uint8Array): string {
	let text = ''
	for (const byte of bytes) text += String.fromCharCode(byte)
	return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
	const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'))
	const bytes = new Uint8Array(binary.length)
	for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index)
	return bytes
}

/** The VAPID token (RFC 8292) for `audience`, the push service's origin: an ES256 JWT over `{ aud, exp, sub }`. */
export async function vapidToken(pair: VapidKeyPair, audience: string, subject: string, nowSeconds: number): Promise<string> {
	const point = fromBase64Url(pair.publicKey)
	const jwk: JsonWebKey = {
		kty: 'EC',
		crv: 'P-256',
		x: base64Url(point.subarray(1, 33)),
		y: base64Url(point.subarray(33, 65)),
		d: pair.privateKey,
	}
	const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign'])
	const header = base64Url(encoder.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })))
	const claims = base64Url(encoder.encode(JSON.stringify({ aud: audience, exp: nowSeconds + PUSH_SEND_LIMITS.tokenSeconds, sub: subject })))
	const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, encoder.encode(`${header}.${claims}`))
	return `${header}.${claims}.${base64Url(new Uint8Array(signature))}`
}

/** One `Topic` per subscription, so a push service holding several undelivered pushes delivers the last one (§5). */
async function topicOf(subscriptionId: string): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(subscriptionId)))
	return base64Url(digest).slice(0, 32)
}

function retryAfterMs(header: string | null): number {
	const seconds = header === null ? Number.NaN : Number(header)
	const asked = Number.isFinite(seconds) ? seconds * 1_000 : Number.NaN
	const fromDate = Number.isNaN(asked) && header !== null ? Date.parse(header) - Date.now() : asked
	const wait = Number.isFinite(fromDate) ? fromDate : PUSH_SEND_LIMITS.minRetryMs
	return Math.min(PUSH_SEND_LIMITS.maxRetryMs, Math.max(PUSH_SEND_LIMITS.minRetryMs, wait))
}

/**
 * Sends one empty push. The request carries a credential (the VAPID token), so it never follows a redirect: a 3xx is a
 * failure. Only an endpoint of the fixed push services is sent to, whatever the row holds.
 */
export async function sendPush(
	fetcher: (request: Request) => Promise<Response>,
	push: { readonly id: string; readonly endpoint: string },
	pair: VapidKeyPair,
	subject: string,
	signal: AbortSignal,
): Promise<PushOutcome> {
	if (!isPushServiceEndpoint(push.endpoint)) {
		return { kind: 'gone' }
	}
	const audience = new URL(push.endpoint).origin
	const token = await vapidToken(pair, audience, subject, Math.floor(Date.now() / 1_000))
	const request = new Request(push.endpoint, {
		method: 'POST',
		redirect: 'manual',
		signal: AbortSignal.any([signal, AbortSignal.timeout(PUSH_SEND_LIMITS.requestTimeoutMs)]),
		headers: {
			Authorization: `vapid t=${token}, k=${pair.publicKey}`,
			TTL: String(PUSH_SEND_LIMITS.ttlSeconds),
			Urgency: 'normal',
			Topic: await topicOf(push.id),
			'Content-Length': '0',
		},
	})
	let response: Response
	try {
		response = await fetcher(request)
	} catch {
		return { kind: 'retry', afterMs: PUSH_SEND_LIMITS.minRetryMs }
	}
	await response.body?.cancel().catch(() => undefined)
	if (response.status >= 200 && response.status < 300) return { kind: 'sent' }
	if (response.status === 404 || response.status === 410) return { kind: 'gone' }
	if (response.status === 429 || response.status >= 500) return { kind: 'retry', afterMs: retryAfterMs(response.headers.get('Retry-After')) }
	return { kind: 'failed', status: response.status }
}

export interface PushSenderDeps {
	readonly tables: FrameworkTables
	readonly session: () => Session
	/** `FABRIKA_PUSH_KEYS`, the current pair first. */
	readonly keys: readonly VapidKeyPair[]
	/** The VAPID `sub`: the environment's public origin, `null` where it has none (and then nothing is sent). */
	readonly subject: string | null
	readonly fetch: (request: Request) => Promise<Response>
	/** One fixed line per outcome that is no success; never an endpoint, a key or a response body. */
	readonly log: (line: string) => void
}

/** One run of the sender: every due subscription, once, within `signal`. */
export async function runPushSender(deps: PushSenderDeps, signal: AbortSignal): Promise<void> {
	if (deps.keys.length === 0 || deps.subject === null) {
		deps.log(`fabrika: ${PUSH_SENDER_JOB}: no_keys_or_origin`)
		return
	}
	const session = deps.session()
	const sender = deps.tables.pushSender
	const due = await sender.due(session, Date.now(), PUSH_SEND_LIMITS.batch)
	for (const push of due) {
		if (signal.aborted) return
		const pair = deps.keys.find((key) => key.publicKey === push.vapidKey)
		if (pair === undefined) {
			// Made with a key the environment no longer hands (§9): the browser subscribes again through the control.
			await sender.drop(session, push.id)
			continue
		}
		if ((await sender.sentThisHour(session, push.principal, Date.now())) >= PUSH_SEND_LIMITS.perPersonHour) continue
		const outcome = await sendPush(deps.fetch, push, pair, deps.subject, signal)
		const now = Date.now()
		switch (outcome.kind) {
			case 'sent':
				await sender.sent(session, push, now)
				break
			case 'gone':
				await deps.tables.push.retire(session, push.endpoint, now)
				break
			case 'retry':
				await sender.defer(session, push.id, now + outcome.afterMs)
				break
			case 'failed':
				deps.log(`fabrika: ${PUSH_SENDER_JOB}: refused ${outcome.status ?? 'unknown'}`)
				await sender.defer(session, push.id, now + PUSH_SEND_LIMITS.failedRetryMs)
				break
		}
	}
}
