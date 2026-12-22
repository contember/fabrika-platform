// A relay's external token issuers (ADR-0100 "Issuers"): `ctx.verify.<name>(token, { audience })` checks a token one of
// them signed, against its JSON Web Key Set, which the framework fetches as a platform call (outside the relay's
// egress) and keeps per isolate. Only key sets already received are kept, never a fetch under way: on Cloudflare one
// request cannot complete another's I/O, so concurrent requests may each fetch. Nothing here logs a token or a claim.

import type { RelayIssuerAlgorithm, RelayIssuerArtifact } from '@fabrika/auth-core'
import type { JsonValue } from '@fabrika/db'
import { base64url, compactVerify, decodeProtectedHeader, errors as joseErrors, importJWK, type KeyLike } from 'jose'
import { z } from 'zod/v4'
import type { RelayTokenRefusal, RelayTokenVerdict } from '../contract/context'
import { RELAY_ISSUER_LIMITS } from '../contract/defaults'
import { deadline, readBoundedBytes } from './bounded'
import { platformCall } from './egress'

/** What a verification tolerates of the clocks, and the longest token it reads. */
export const ISSUER_TOKEN_LIMITS = {
	/** Allowed between the issuer's clock and this one, for `exp`, `nbf` and a future `iat`; the maximum age has none. */
	clockSkewMs: 30_000,
	maxTokenLength: 16 * 1024,
	/** The latest `exp`, `iat` or `nbf` read, 9999-12-31T23:59:59Z in seconds: past it a time is malformed. */
	maxTimeSeconds: 253_402_300_799,
} as const

/** The bounds of an issuer's key set: one fetch, how often it is fetched again, and how long it is trusted. */
export const JWKS_LIMITS = {
	maxBytes: 64 * 1024,
	timeoutMs: 3_000,
	/** The shortest time between two fetches an unknown key or a set past its age starts. */
	refetchIntervalMs: 60_000,
	/** A set older than this is fetched again before it verifies, so a key the issuer withdrew stops verifying. */
	maxAgeMs: 3_600_000,
	/**
	 * How long past `maxAgeMs` a set whose refreshes keep failing still verifies; then every token is `unavailable`. An
	 * issuer that declares `keysUnavailable: 'refuse'` has none.
	 */
	staleGraceMs: 86_400_000,
	maxKeys: 32,
	/** The shortest RSA modulus kept; jose refuses to verify with a shorter one. */
	minRsaBits: 2048,
} as const

/** How the key set is fetched: the global `fetch` in production, a stand-in in the test kit (`jwksFetch`). */
export type JwksFetch = (url: string, init: RequestInit) => Promise<Response>

/** One verifying key of a set, for the one algorithm its type signs with. */
interface HeldKey {
	readonly kid: string | null
	readonly algorithm: RelayIssuerAlgorithm
	readonly key: KeyLike
}

interface HeldSet {
	readonly keys: readonly HeldKey[]
	readonly fetchedAt: number
	/** The number of the fetch that received it: a slower, older fetch never replaces a newer set. */
	readonly fetch: number
}

interface SourceState {
	set: HeldSet | null
	lastAttemptAt: number
	/** When a fetch last failed for a reason other than its own request's end: with no set held, none starts for an interval. */
	lastFailureAt: number
	fetches: number
}

/** Where the key sets live: one per JWKS URL and algorithm list, with the fetch and the clock they use. */
export interface JwksRegistry {
	readonly fetch: JwksFetch
	readonly now: () => number
	readonly sources: Map<string, SourceState>
}

export function jwksRegistry(fetch: JwksFetch, now: () => number = Date.now): JwksRegistry {
	return { fetch, now, sources: new Map() }
}

let isolate: JwksRegistry | null = null

/** The isolate's registry, which every relay of the process shares: the global `fetch`, resolved at each call. */
export function isolateJwks(): JwksRegistry {
	isolate ??= jwksRegistry((url, init) => fetch(url, init))
	return isolate
}

/** The key set could not be had; no value of the answer is kept. */
class JwksUnavailable extends Error {
	/** The fetch ended because the request that started it was cancelled, not because of the issuer's answer. */
	readonly cancelled: boolean
	constructor(cancelled = false) {
		super('the key set is unavailable')
		this.name = 'JwksUnavailable'
		this.cancelled = cancelled
	}
}

/** `ctx.verify.<name>` of one issuer, before the relay request's signal is bound. */
export interface IssuerVerifier {
	verify(token: unknown, audience: string, signal: AbortSignal): Promise<RelayTokenVerdict>
}

/** The verifiers of a relay's approved issuers, by name; `null` for a relay that declares none. */
export function issuerVerifiers(
	issuers: Readonly<Record<string, RelayIssuerArtifact>> | undefined,
	registry: JwksRegistry,
): Readonly<Record<string, IssuerVerifier>> | null {
	if (issuers === undefined) {
		return null
	}
	return Object.fromEntries(
		Object.entries(issuers).map((
			[name, issuer],
		) => [name, { verify: (token, audience, signal) => verifyToken(registry, issuer, token, audience, signal) }]),
	)
}

/**
 * Whether a relay's declared issuers, with the defaults the build fills in, are exactly the approved ones, field by
 * field: the evaluated declaration must not trust another `iss`, key set, algorithm or age than the approval showed.
 */
export function declaredIssuersApproved(approved: Readonly<Record<string, RelayIssuerArtifact>> | undefined, declared: unknown): boolean {
	const approvedIssuers = approved ?? {}
	const entries = declared === undefined ? [] : typeof declared === 'object' && declared !== null ? Object.entries(declared) : null
	if (entries === null || entries.length !== Object.keys(approvedIssuers).length) {
		return false
	}
	return entries.every(([name, value]) => {
		const expected = Object.hasOwn(approvedIssuers, name) ? approvedIssuers[name] : undefined
		if (expected === undefined || typeof value !== 'object' || value === null) {
			return false
		}
		const issuer: unknown = Reflect.get(value, 'issuer')
		const jwks: unknown = Reflect.get(value, 'jwks')
		const algorithms: unknown = Reflect.get(value, 'algorithms') ?? RELAY_ISSUER_LIMITS.defaultAlgorithms
		const maxAgeMs: unknown = Reflect.get(value, 'maxAgeMs') ?? RELAY_ISSUER_LIMITS.defaultMaxAgeMs
		const keysUnavailable: unknown = Reflect.get(value, 'keysUnavailable')
		return issuer === expected.issuer && jwks === expected.jwks && maxAgeMs === expected.maxAgeMs
			&& keysUnavailable === expected.keysUnavailable && sameAlgorithms(algorithms, expected.algorithms)
	})
}

/** The same algorithms in any order, each once, as the build's sorted list holds them. */
function sameAlgorithms(declared: unknown, approved: readonly RelayIssuerAlgorithm[]): boolean {
	if (!Array.isArray(declared)) {
		return false
	}
	const listed: readonly unknown[] = declared
	return listed.length === approved.length && new Set(listed).size === listed.length
		&& listed.every((algorithm) => approved.some((known) => known === algorithm))
}

/**
 * The relay's `ctx.verify`, bound to the request's signal: `ctx.verify.<name>(token, { audience })`. A missing or empty
 * audience is the handler's mistake, not the token's, and throws.
 */
export function boundVerify(verifiers: Readonly<Record<string, IssuerVerifier>>, signal: AbortSignal): object {
	return Object.freeze(Object.fromEntries(
		Object.entries(verifiers).map(([name, verifier]) => [name, (token: unknown, options: unknown) => {
			const audience = typeof options === 'object' && options !== null ? Reflect.get(options, 'audience') : undefined
			if (typeof audience !== 'string' || audience === '') {
				return Promise.reject(new TypeError(`ctx.verify.${name}(token, { audience }) needs the audience the tokens name, a non-empty string`))
			}
			return verifier.verify(token, audience, signal)
		}]),
	))
}

const refused = (reason: RelayTokenRefusal): RelayTokenVerdict => ({ ok: false, reason })

/**
 * Verifies `token` for `audience`: the signature by a key of the issuer's set and one of its declared algorithms, `iss`
 * exactly, `aud` exactly (a string, never a list), `exp` required, `nbf` when present, `iat` required, those three
 * within the clock skew, and `iat` not older than `maxAgeMs`, a strict cutoff. Never throws for a token fault.
 */
export async function verifyToken(
	registry: JwksRegistry,
	issuer: RelayIssuerArtifact,
	token: unknown,
	audience: string,
	signal?: AbortSignal,
): Promise<RelayTokenVerdict> {
	if (typeof token !== 'string' || token.length === 0 || token.length > ISSUER_TOKEN_LIMITS.maxTokenLength || token.split('.').length !== 3) {
		return refused('malformed')
	}
	let header: ReturnType<typeof decodeProtectedHeader>
	try {
		header = decodeProtectedHeader(token)
	} catch {
		return refused('malformed')
	}
	// An unencoded payload (RFC 7797) is no JWT.
	if (header.b64 === false) {
		return refused('malformed')
	}
	const algorithm = issuer.algorithms.find((declared) => declared === header.alg)
	if (algorithm === undefined) {
		return refused('algorithm')
	}
	if (header.kid !== undefined && typeof header.kid !== 'string') {
		return refused('malformed')
	}
	const kid = header.kid ?? null
	const state = stateOf(registry, issuer)
	let candidates: readonly HeldKey[]
	try {
		candidates = matching(await currentSet(registry, state, issuer, signal), algorithm, kid)
		if (candidates.length === 0 && signal?.aborted !== true && registry.now() - state.lastAttemptAt >= JWKS_LIMITS.refetchIntervalMs) {
			// A key the set does not hold may have been rotated in: fetch once, at most once an interval.
			candidates = matching(await refresh(registry, state, issuer, signal), algorithm, kid)
		}
	} catch (error) {
		if (error instanceof JwksUnavailable) return refused('unavailable')
		throw error
	}
	let payload: Uint8Array | null = null
	let failure: RelayTokenRefusal = 'signature'
	for (const candidate of candidates) {
		try {
			payload = (await compactVerify(token, candidate.key, { algorithms: [algorithm] })).payload
			break
		} catch (error) {
			failure = verifyFailure(error)
			if (failure !== 'signature') break
		}
	}
	if (payload === null) {
		return refused(failure)
	}
	const claims = claimsOf(payload)
	if (claims === null) {
		return refused('malformed')
	}
	return checkClaims(claims, issuer, audience, registry.now())
}

/** Why jose refused a token with a key: a token it cannot read is malformed, any other failure is the signature's. */
function verifyFailure(error: unknown): RelayTokenRefusal {
	if (error instanceof joseErrors.JOSEAlgNotAllowed) return 'algorithm'
	if (error instanceof joseErrors.JWSInvalid || error instanceof joseErrors.JOSENotSupported) return 'malformed'
	return 'signature'
}

function checkClaims(
	claims: Readonly<Record<string, JsonValue>>,
	issuer: RelayIssuerArtifact,
	audience: string,
	now: number,
): RelayTokenVerdict {
	const { clockSkewMs } = ISSUER_TOKEN_LIMITS
	if (claims['iss'] !== issuer.issuer) return refused('issuer')
	// A list of audiences is refused even when it holds this one: the token was minted for more than this relay.
	if (claims['aud'] !== audience) return refused('audience')
	const exp = timeMs(claims['exp'])
	const iat = timeMs(claims['iat'])
	const nbf = claims['nbf'] === undefined ? null : timeMs(claims['nbf'])
	if (exp === null || iat === null || (claims['nbf'] !== undefined && nbf === null)) return refused('malformed')
	const acceptedUntil = exp + clockSkewMs
	if (now >= acceptedUntil) return refused('expired')
	if ((nbf !== null && nbf > now + clockSkewMs) || iat > now + clockSkewMs) return refused('not_yet_valid')
	// The age is a strict cutoff, with no skew: `maxAgeMs` is the approved bound itself.
	if (now - iat > issuer.maxAgeMs) return refused('too_old')
	return { ok: true, claims, acceptedUntil }
}

/** A NumericDate in ms, a safe integer; `null` for one that is no number, negative or past `maxTimeSeconds`. */
function timeMs(value: JsonValue | undefined): number | null {
	if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > ISSUER_TOKEN_LIMITS.maxTimeSeconds) {
		return null
	}
	return Math.floor(value * 1000)
}

function matching(set: HeldSet, algorithm: RelayIssuerAlgorithm, kid: string | null): readonly HeldKey[] {
	return set.keys.filter((key) => key.algorithm === algorithm && (kid === null || key.kid === kid))
}

function stateOf(registry: JwksRegistry, issuer: RelayIssuerArtifact): SourceState {
	// The kept keys depend on the declared algorithms, so two issuers that share a URL but not those keep apart. The
	// stale grace is no part of the key: it is applied when the set is read, so issuers of either policy share a set.
	const key = `${issuer.algorithms.join(',')} ${issuer.jwks}`
	let state = registry.sources.get(key)
	if (state === undefined) {
		state = { set: null, lastAttemptAt: Number.NEGATIVE_INFINITY, lastFailureAt: Number.NEGATIVE_INFINITY, fetches: 0 }
		registry.sources.set(key, state)
	}
	return state
}

/**
 * The set to verify with: fetched when none was received, unless a fetch failed within the interval; refreshed when
 * past its age (at most once an interval), and kept when the refresh fails, until it is `staleGraceMs` past its age,
 * or not at all for an issuer that declares `keysUnavailable: 'refuse'`.
 */
async function currentSet(
	registry: JwksRegistry,
	state: SourceState,
	issuer: RelayIssuerArtifact,
	signal: AbortSignal | undefined,
): Promise<HeldSet> {
	if (state.set === null && registry.now() - state.lastFailureAt < JWKS_LIMITS.refetchIntervalMs) {
		throw new JwksUnavailable()
	}
	let set = state.set ?? await refresh(registry, state, issuer, signal)
	if (registry.now() - set.fetchedAt > JWKS_LIMITS.maxAgeMs && registry.now() - state.lastAttemptAt >= JWKS_LIMITS.refetchIntervalMs) {
		try {
			set = await refresh(registry, state, issuer, signal)
		} catch (error) {
			if (!(error instanceof JwksUnavailable)) throw error
		}
	}
	const staleGraceMs = issuer.keysUnavailable === 'refuse' ? 0 : JWKS_LIMITS.staleGraceMs
	if (registry.now() - set.fetchedAt > JWKS_LIMITS.maxAgeMs + staleGraceMs) {
		throw new JwksUnavailable()
	}
	return set
}

/**
 * Fetches the set: only the declared URL, no redirect followed, a 200 within the byte bound and the deadline, holding at
 * least one usable key of a declared algorithm. Anything else throws before the held set changes, so it never replaces a
 * good one, and records the failure unless the request that started it ended. Answers the newest set held, which a
 * later fetch that finished first may have put there.
 */
async function refresh(registry: JwksRegistry, state: SourceState, issuer: RelayIssuerArtifact, signal: AbortSignal | undefined): Promise<HeldSet> {
	const previousAttemptAt = state.lastAttemptAt
	const started = state.fetches + 1
	try {
		return await fetchSet(registry, state, issuer, signal)
	} catch (error) {
		if (error instanceof JwksUnavailable && error.cancelled) {
			// A fetch its own request cancelled was no attempt: the next request may fetch at once.
			if (state.fetches === started) state.lastAttemptAt = previousAttemptAt
		} else if (error instanceof JwksUnavailable) {
			state.lastFailureAt = registry.now()
		}
		throw error
	}
}

/** The combined signal keeps the reason of whichever aborted first: the caller's, or the deadline's. */
function endedByCaller(combined: AbortSignal, caller: AbortSignal | undefined): boolean {
	return caller !== undefined && caller.aborted && combined.aborted && combined.reason === caller.reason
}

async function fetchSet(registry: JwksRegistry, state: SourceState, issuer: RelayIssuerArtifact, signal: AbortSignal | undefined): Promise<HeldSet> {
	const started = ++state.fetches
	state.lastAttemptAt = registry.now()
	const budget = deadline(JWKS_LIMITS.timeoutMs, signal)
	let body: Uint8Array | null
	try {
		const response = await platformCall(() =>
			registry.fetch(issuer.jwks, { method: 'GET', redirect: 'manual', headers: { accept: 'application/json' }, signal: budget.signal })
		)
		if (response.status !== 200) {
			await response.body?.cancel().catch(() => {})
			throw new JwksUnavailable()
		}
		body = await readBoundedBytes(response.body, {
			maxBytes: JWKS_LIMITS.maxBytes,
			declaredLength: response.headers.get('content-length'),
			signal: budget.signal,
		})
	} catch (error) {
		// The issuer's own answer (a status) stays a failure whoever cancels afterwards.
		if (error instanceof JwksUnavailable) throw error
		// Never keep the cause: it may name the URL's answer, and nothing about it changes the outcome.
		throw new JwksUnavailable(endedByCaller(budget.signal, signal))
	} finally {
		budget.clear()
	}
	if (body === null) {
		throw new JwksUnavailable()
	}
	const keys = await signingKeys(body, issuer.algorithms)
	if (keys.length === 0) {
		throw new JwksUnavailable()
	}
	if (state.set === null || state.set.fetch < started) {
		state.set = { keys, fetchedAt: registry.now(), fetch: started }
	}
	return state.set
}

const jwk = z.looseObject({
	kty: z.string(),
	kid: z.string().min(1).max(256).optional(),
	use: z.string().optional(),
	key_ops: z.array(z.string()).optional(),
	alg: z.string().optional(),
	n: z.string().max(4096).optional(),
	e: z.string().max(16).optional(),
	crv: z.string().optional(),
	x: z.string().max(64).optional(),
	y: z.string().max(64).optional(),
})
const jwkSet = z.looseObject({ keys: z.array(z.unknown()).max(JWKS_LIMITS.maxKeys) })

/**
 * The verifying keys of a set, each rebuilt from its public fields alone and imported for the one algorithm its type
 * signs with, when declared: an RSA key of at least `minRsaBits` for RS256, a point on P-256 for ES256. A key that does
 * not parse, import or meet that is left out, so a set of only such keys is no set.
 */
async function signingKeys(body: Uint8Array, algorithms: readonly RelayIssuerAlgorithm[]): Promise<HeldKey[]> {
	let json: unknown
	try {
		json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body))
	} catch {
		throw new JwksUnavailable()
	}
	const set = jwkSet.safeParse(json)
	if (!set.success) {
		throw new JwksUnavailable()
	}
	const keys: HeldKey[] = []
	for (const entry of set.data.keys) {
		const parsed = jwk.safeParse(entry)
		if (!parsed.success) continue
		const key = parsed.data
		if ((key.use !== undefined && key.use !== 'sig') || (key.key_ops !== undefined && !key.key_ops.includes('verify'))) continue
		const held = await importKey(key, algorithms)
		if (held !== null) keys.push(held)
	}
	return keys
}

async function importKey(key: z.infer<typeof jwk>, algorithms: readonly RelayIssuerAlgorithm[]): Promise<HeldKey | null> {
	const algorithm: RelayIssuerAlgorithm | null = key.kty === 'RSA' ? 'RS256' : key.kty === 'EC' && key.crv === 'P-256' ? 'ES256' : null
	if (algorithm === null || !algorithms.includes(algorithm) || (key.alg !== undefined && key.alg !== algorithm)) {
		return null
	}
	const fields = algorithm === 'RS256'
		? key.n === undefined || key.e === undefined || !longEnoughModulus(key.n) ? null : { kty: 'RSA', n: key.n, e: key.e }
		: key.x === undefined || key.y === undefined || !onP256(key.x, key.y)
		? null
		: { kty: 'EC', crv: 'P-256', x: key.x, y: key.y }
	if (fields === null) {
		return null
	}
	try {
		const imported = await importJWK(fields, algorithm)
		return imported instanceof Uint8Array ? null : { kid: key.kid ?? null, algorithm, key: imported }
	} catch {
		return null
	}
}

/** The bytes of a base64url field; `null` when it is none. */
function bytesOf(field: string): Uint8Array | null {
	try {
		return base64url.decode(field)
	} catch {
		return null
	}
}

function longEnoughModulus(n: string): boolean {
	const bytes = bytesOf(n)
	if (bytes === null) {
		return false
	}
	const start = bytes.findIndex((byte) => byte !== 0)
	const first = start === -1 ? undefined : bytes[start]
	if (first === undefined) {
		return false
	}
	return (bytes.length - start - 1) * 8 + (32 - Math.clz32(first)) >= JWKS_LIMITS.minRsaBits
}

const P256_PRIME = BigInt('0xffffffff00000001000000000000000000000000ffffffffffffffffffffffff')
const P256_B = BigInt('0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604b')

/** Whether `(x, y)` is a point of P-256 (y² = x³ − 3x + b mod p), each coordinate 32 bytes below p. */
function onP256(xField: string, yField: string): boolean {
	const x = coordinate(xField)
	const y = coordinate(yField)
	if (x === null || y === null) {
		return false
	}
	const p = P256_PRIME
	const mod = (value: bigint) => ((value % p) + p) % p
	return mod(y * y) === mod(x * x * x - BigInt(3) * x + P256_B)
}

function coordinate(field: string): bigint | null {
	const bytes = bytesOf(field)
	if (bytes === null || bytes.length !== 32) {
		return null
	}
	const value = BigInt(`0x${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`)
	return value < P256_PRIME ? value : null
}

/** The payload as a JSON object, deep-frozen; `null` when it is not one. */
function claimsOf(payload: Uint8Array): Readonly<Record<string, JsonValue>> | null {
	let value: unknown
	try {
		value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload))
	} catch {
		return null
	}
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		return null
	}
	return Object.freeze(Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, jsonOf(entry)])))
}

/** What `JSON.parse` answered, rebuilt as a frozen JSON value. */
function jsonOf(value: unknown): JsonValue {
	if (Array.isArray(value)) {
		return Object.freeze(value.map(jsonOf))
	}
	if (typeof value === 'object' && value !== null) {
		const entries: [string, JsonValue][] = Object.entries(value).map(([key, entry]) => [key, jsonOf(entry)])
		return Object.freeze(Object.fromEntries(entries))
	}
	if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
		return value
	}
	return null
}
