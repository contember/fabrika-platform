// The bearer tokens of the service account a pod runs as (ADR-0101): what Control's requests to Google and a service's
// requests to Cloud Storage (`blob-google.ts`) carry. One `GET` to the GKE metadata server, which Workload Identity
// answers with a short-lived access token, so no service account key exists. The token is held until shortly before it
// expires. Nothing here logs or quotes a token. `@fabrika/provider-gcp` imports this module alone
// (`@fabrika/platform-node/google-identity`).
//
// UNVERIFIED: the server's address, the `Metadata-Flavor` header, the answer's fields, its caching of tokens and its late
// start on a new pod follow Google's reference; none of it was checked in a running cluster.

import { boundedText } from './bounded-text'

/** Where the bearer of the next request comes from. */
export interface GoogleTokenSource {
	/** A token valid now. Rejects when none can be read; the rejection names no value. */
	token(): Promise<string>
}

/**
 * The one address a token is read from, over plain `http:` because the server has no other: a link-local address the
 * node answers itself, so the request never leaves it. An address, not `metadata.google.internal`, so no DNS answer can
 * name another host. Never an option: a configurable address would be a way to feed a service another token.
 */
export const METADATA_TOKEN_URL = 'http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token'
/** How long before its expiry a token is replaced: what Google's own libraries use, against the server's cache. */
export const TOKEN_REFRESH_BEFORE_MS = 225_000
/** How long after a failed or fruitless refresh the next one waits while a token is held. */
export const TOKEN_RETRY_MS = 30_000
/** The same wait with no usable token: the server starts a few seconds after a new pod, which must not cost it longer. */
export const TOKEN_FIRST_RETRY_MS = 1_000
/** How long before its expiry a token is no longer handed out: a request sent with it must still arrive within its life. */
export const TOKEN_EXPIRY_MARGIN_MS = 10_000
/** The longest life a token is taken with. Google's live an hour, twelve at most; more means another form of `expires_in`. */
export const TOKEN_MAX_LIFETIME_MS = 12 * 60 * 60_000
const TOKEN_FETCH_TIMEOUT_MS = 5_000
const MAX_TOKEN_ANSWER_BYTES = 64 * 1024

/** An access token as Google writes one (`ya29.…`): the characters of a bearer, so it can never split a header. */
const ACCESS_TOKEN = /^[A-Za-z0-9._~+/-]{16,16384}={0,2}$/

export interface MetadataTokenOptions {
	readonly fetch?: (input: string, init: BunFetchRequestInit) => Promise<Response>
	readonly now?: () => number
}

interface HeldToken {
	readonly token: string
	/** Epoch milliseconds. */
	readonly expiresAt: number
}

/** The server's answer, strictly: a bearer `access_token` and `expires_in` in seconds, counted from `askedAt`. */
function parseToken(text: string, askedAt: number): HeldToken | null {
	let body: unknown
	try {
		body = JSON.parse(text)
	} catch {
		return null
	}
	if (typeof body !== 'object' || body === null) return null
	const token: unknown = Reflect.get(body, 'access_token')
	const type: unknown = Reflect.get(body, 'token_type')
	const seconds: unknown = Reflect.get(body, 'expires_in')
	if (typeof token !== 'string' || !ACCESS_TOKEN.test(token)) return null
	if (typeof type !== 'string' || type.toLowerCase() !== 'bearer') return null
	if (typeof seconds !== 'number' || !Number.isSafeInteger(seconds) || seconds <= 0) return null
	return { token, expiresAt: askedAt + seconds * 1000 }
}

/**
 * Tokens of the pod's service account. A request without a usable token waits for a fetch; while the held one is usable
 * (until `TOKEN_EXPIRY_MARGIN_MS` before its expiry) every request gets it at once, and within `TOKEN_REFRESH_BEFORE_MS`
 * of its expiry one refresh runs in the background. A refresh that fails, or that answers the held token again (the
 * server caches), waits `TOKEN_RETRY_MS` before the next, but never past the held token's use. Without a usable token
 * the wait after a failure is `TOKEN_FIRST_RETRY_MS`, and a request within it fails at once. A failure is logged once
 * until a refresh succeeds. The answer is a credential, so no redirect is followed.
 */
export function metadataTokens(options: MetadataTokenOptions = {}): GoogleTokenSource {
	const send = options.fetch ?? ((input: string, init: BunFetchRequestInit) => fetch(input, init))
	const now = options.now ?? Date.now
	let held: HeldToken | undefined
	let refreshing: Promise<void> | undefined
	let retryAt = 0
	let failing = false
	/** When a token stops being handed out. */
	const usableUntil = (token: HeldToken): number => token.expiresAt - TOKEN_EXPIRY_MARGIN_MS
	/** The held token, if it can still be handed out at `time`. */
	const usable = (time: number): HeldToken | undefined => (held !== undefined && time < usableUntil(held) ? held : undefined)
	/** When the next refresh may run, after one at `time` that brought nothing newer. */
	const nextTry = (time: number): number => {
		const token = usable(time)
		return token === undefined ? time + TOKEN_FIRST_RETRY_MS : Math.min(time + TOKEN_RETRY_MS, usableUntil(token))
	}
	const fetchToken = async (): Promise<HeldToken> => {
		// Before the request: the life the answer states began no later than its arrival.
		const askedAt = now()
		const response = await send(METADATA_TOKEN_URL, {
			method: 'GET',
			headers: { 'metadata-flavor': 'Google' },
			redirect: 'manual',
			// Bun sends an `http:` request through `HTTP_PROXY` or `ALL_PROXY` when the pod has one: a proxy would read the
			// token, or answer with one of its own.
			proxy: false,
			signal: AbortSignal.timeout(TOKEN_FETCH_TIMEOUT_MS),
		})
		if (!response.ok) {
			await response.body?.cancel().catch(() => {})
			throw new Error('the metadata server answered no token')
		}
		const text = await boundedText(response, MAX_TOKEN_ANSWER_BYTES)
		const parsed = text === null ? null : parseToken(text, askedAt)
		if (parsed === null) throw new Error('the metadata server answered no token')
		if (parsed.expiresAt - askedAt > TOKEN_MAX_LIFETIME_MS) throw new Error('the metadata server answered an expiry of another form')
		if (now() >= usableUntil(parsed)) throw new Error('the metadata server answered an expired token')
		return parsed
	}
	const refresh = (): Promise<void> => {
		refreshing ??= fetchToken()
			.then((fresh) => {
				failing = false
				// The expiry is computed from a whole number of seconds, so the same token may seem to live a little longer: it is
				// told by its value, and keeps the expiry it was first read with.
				if (held === undefined || (fresh.token !== held.token && fresh.expiresAt > held.expiresAt)) held = fresh
				const time = now()
				retryAt = time >= held.expiresAt - TOKEN_REFRESH_BEFORE_MS ? nextTry(time) : 0
			})
			.catch(() => {
				// The error is not forwarded: nothing of the server's answer reaches a log.
				if (!failing) console.error('fabrika: the Google access token could not be refreshed')
				failing = true
				retryAt = nextTry(now())
			})
			.finally(() => {
				refreshing = undefined
			})
		return refreshing
	}
	return {
		async token(): Promise<string> {
			const time = now()
			const current = usable(time)
			if (current !== undefined) {
				if (time >= current.expiresAt - TOKEN_REFRESH_BEFORE_MS && time >= retryAt) void refresh()
				return current.token
			}
			if (refreshing !== undefined || time >= retryAt) await refresh()
			const fresh = usable(now())
			if (fresh === undefined) throw new Error('the Google access token could not be read')
			return fresh.token
		},
	}
}
