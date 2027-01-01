/**
 * Token signing key custody for IAM-issued tokens. The Worker is now an ISSUER: it signs
 * per-app permission tokens (and capability tokens) with its own key, EC P-256 (ES256) or RSA (RS256), and
 * publishes the public half so the SDK verifies locally — no per-request round-trip.
 *
 * Keys come from the `FABRIKA_IAM_SIGNING_KEYS` secret (a JSON array of private JWKs). Index 0 is the
 * ACTIVE signer; every key is published in the JWKS, so a freshly-added rotation key can be verified
 * (it's in the public set) before it's promoted to index 0 to sign. Locally, with no keys
 * configured, an EPHEMERAL key is generated per isolate — fine for dev (sessions reset on restart),
 * refused on stage/prod (a real deploy must provision durable keys).
 *
 * IAM's own cookies (the OIDC flight, the second-factor challenge, the known-device cookie) are HS256 under a key
 * derived from each signing key, never signed with it: only IAM reads them back.
 *
 * One Signer per isolate, memoised like the `JwtValidator` (jose imports the key once).
 */

import {
	type AccessTokenClaims,
	type AccessTokenPayload,
	type Jwks,
	MIN_TOKEN_RSA_BITS,
	parseAccessClaims,
	type PublicJwk,
	RESOURCE_ACCESS_TOKEN_TYP,
	TOKEN_ALG,
	TOKEN_ALGS,
	type TokenAlg,
	tokenKeyAlg,
} from '@fabrika/auth-core'
import {
	base64url,
	calculateJwkThumbprint,
	CompactSign,
	createLocalJWKSet,
	exportJWK,
	generateKeyPair,
	importJWK,
	type JWK,
	type JWTPayload,
	jwtVerify,
	type JWTVerifyGetKey,
	type KeyLike,
	SignJWT,
} from 'jose'
import { z } from 'zod'
import type { Env } from './env'

/** A key jose can sign with (a CryptoKey-like `KeyLike` or a raw secret). */
type SignKey = KeyLike | Uint8Array

interface LoadedKey {
	kid: string
	/** The one algorithm this key signs with (`tokenKeyAlg`). */
	alg: TokenAlg
	/** Private key material, for signing. */
	key: SignKey
	/** Public half, for the JWKS. */
	publicJwk: PublicJwk
	/** The HMAC key of IAM's internal cookies, derived from this key's private scalar (`deriveHmacKey`). */
	internalKey: CryptoKey
	/** The HMAC key of the codes of sign-in mails (ADR-0102), derived the same way for that purpose alone. */
	emailCodeKey: CryptoKey
}

/** IAM's internal cookies are HMAC: IAM alone signs and reads them, and an ML-DSA signature would not fit a 4 kB cookie. */
const INTERNAL_ALG = 'HS256'

/**
 * Until this instant `verifyInternal` still accepts an internal cookie signed ES256 by a release before HMAC. Such a
 * cookie was issued before its installation upgraded and expires on its own within 90 days of that, so each upgrade keeps
 * its 90 days; this backstop is 90 days past 2027-03-10T00:00Z, so an upgrade before then keeps all of them. Remove the branch after it.
 */
export const ES256_INTERNAL_ACCEPTED_UNTIL = Date.parse('2027-06-08T00:00:00Z')

const INTERNAL_KEY_INFO = 'fabrika:iam:internal-cookie:hs256'
const EMAIL_CODE_KEY_INFO = 'fabrika:iam:email-code'

/**
 * HKDF-SHA-256 over the signing key's private scalar, one key per `info`, so no installation needs a new secret and a
 * derived key rotates with the signing key it came from. HKDF output reveals nothing of its input, so the signing key stays as strong.
 */
async function deriveHmacKey(d: string | undefined, info: string): Promise<CryptoKey> {
	if (d === undefined) throw new Error('A signing key has no private scalar')
	const ikm = await crypto.subtle.importKey('raw', new Uint8Array(base64url.decode(d)), 'HKDF', false, ['deriveKey'])
	return crypto.subtle.deriveKey(
		{ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: new TextEncoder().encode(info) },
		ikm,
		{ name: 'HMAC', hash: 'SHA-256', length: 256 },
		false,
		['sign', 'verify'],
	)
}

/** Whether the key can sign: the import takes an RSA key whose members do not match, and only its first signature fails. */
async function signs(key: SignKey, alg: TokenAlg): Promise<boolean> {
	return new CompactSign(new Uint8Array(1)).setProtectedHeader({ alg }).sign(key).then(() => true, () => false)
}

/**
 * Whether `d` inverts `e` modulo `p - 1` and `q - 1`. Neither the import nor a signature checks it, and the derived HMAC
 * keys come from it: a truncated one would make them guessable.
 */
function isRsaPrivateExponent({ d, e, p, q }: JWK): boolean {
	if (d === undefined || e === undefined || p === undefined || q === undefined) return false
	const product = base64urlUInt(d) * base64urlUInt(e)
	return product % (base64urlUInt(p) - 1n) === 1n && product % (base64urlUInt(q) - 1n) === 1n
}

function base64urlUInt(value: string): bigint {
	return base64url.decode(value).reduce((sum, byte) => (sum << 8n) | BigInt(byte), 0n)
}

async function derivedKeys(d: string | undefined): Promise<Pick<LoadedKey, 'internalKey' | 'emailCodeKey'>> {
	return { internalKey: await deriveHmacKey(d, INTERNAL_KEY_INFO), emailCodeKey: await deriveHmacKey(d, EMAIL_CODE_KEY_INFO) }
}

export class Signer {
	private constructor(private readonly keys: LoadedKey[]) {}

	/**
	 * Sign an access token payload (`accessTokenPayload`) with the ACTIVE key. The `kid` goes in the protected header so
	 * the SDK picks the matching public JWK. The claims already carry `iss`/`aud`/`exp` (built in core).
	 */
	sign(payload: AccessTokenPayload): Promise<string> {
		const active = this.keys[0]
		if (!active) {
			throw new Error('Signer has no keys')
		}
		return new SignJWT({ ...payload })
			.setProtectedHeader({ alg: active.alg, kid: active.kid })
			.sign(active.key)
	}

	/**
	 * Sign an OAuth resource access token (`buildResourceAccessClaims`). `typ: at+jwt` (RFC 9068) is what
	 * keeps it from passing as a native app token, whose header carries no `typ`.
	 */
	signResourceToken(claims: Record<string, unknown>): Promise<string> {
		const active = this.keys[0]
		if (!active) {
			throw new Error('Signer has no keys')
		}
		return new SignJWT(claims)
			.setProtectedHeader({ alg: active.alg, kid: active.kid, typ: RESOURCE_ACCESS_TOKEN_TYP })
			.sign(active.key)
	}

	/**
	 * Sign an INTERNAL payload — state IAM hands to a browser and expects back unaltered: the OIDC flight, the
	 * second-factor challenge and the known-device cookie. Not an access token: HMAC, no `iss`, no `perms`, and an `aud`
	 * that is never an app id, so the two can never be mistaken for each other in either direction.
	 */
	signInternal(payload: JWTPayload, audience: string, ttlSeconds: number): Promise<string> {
		const active = this.keys[0]
		if (!active) {
			throw new Error('Signer has no keys')
		}
		return new SignJWT(payload)
			.setProtectedHeader({ alg: INTERNAL_ALG, kid: active.kid })
			.setAudience(audience)
			.setIssuedAt()
			.setExpirationTime(`${ttlSeconds}s`)
			.sign(active.internalKey)
	}

	/** The HMAC key derived from the signing key `kid` names; a verification of an unknown `kid` fails. */
	internalKey(kid: string | undefined): CryptoKey {
		const found = this.keys.find((key) => key.kid === kid)
		if (!found) throw new Error('Unknown internal key')
		return found.internalKey
	}

	/**
	 * The eight digits of the attempt `attemptId` (ADR-0102). IAM stores them nowhere: a hash of eight digits is found at
	 * once, and this is computed again to compare. Under the ACTIVE key, so a rotation ends the codes already sent. 48 bits
	 * modulo a hundred million favour no code by more than one part in a million.
	 */
	async emailCode(attemptId: string): Promise<string> {
		const active = this.keys[0]
		if (!active) {
			throw new Error('Signer has no keys')
		}
		const mac = new DataView(await crypto.subtle.sign('HMAC', active.emailCodeKey, new TextEncoder().encode(attemptId)))
		return String((mac.getUint32(0) * 0x1_0000 + mac.getUint16(4)) % 100_000_000).padStart(8, '0')
	}

	/** The public key set — active key first, then any rotation keys. */
	jwks(): Jwks {
		return { keys: this.keys.map((k) => k.publicJwk) }
	}

	/** Import the configured private JWKs (index 0 = active signer). */
	static async fromPrivateJwks(jwks: JWK[]): Promise<Signer> {
		const keys: LoadedKey[] = []
		for (const jwk of jwks) {
			const alg = tokenKeyAlg(jwk)
			if (alg === null) {
				throw new Error('A signing key is of a type, size or algorithm tokens are not signed with')
			}
			const key = await importJWK(jwk, alg)
			if (alg === 'RS256' && !(isRsaPrivateExponent(jwk) && await signs(key, alg))) {
				throw new Error('The members of an RSA signing key do not belong together')
			}
			const kid = jwk.kid ?? (await calculateJwkThumbprint(jwk))
			keys.push({ kid, alg, key, publicJwk: toPublicJwk(jwk, kid, alg), ...await derivedKeys(jwk.d) })
		}
		if (keys.length === 0) {
			throw new Error('No signing keys configured')
		}
		return new Signer(keys)
	}

	/** Generate an ephemeral signer — LOCAL DEV ONLY (rotates on isolate restart; sessions reset). */
	static async ephemeral(): Promise<Signer> {
		const { publicKey, privateKey } = await generateKeyPair(TOKEN_ALG, { extractable: true })
		const publicJwk = await exportJWK(publicKey)
		const kid = await calculateJwkThumbprint(publicJwk)
		const derived = await derivedKeys((await exportJWK(privateKey)).d)
		return new Signer([{ kid, alg: TOKEN_ALG, key: privateKey, publicJwk: toPublicJwk(publicJwk, kid, TOKEN_ALG), ...derived }])
	}
}

/**
 * Verify an IAM-issued NATIVE access token (`px_token`) against THIS signer's own public keys and
 * narrow it to access claims; null on any failure. The server-side mirror of the SDK's local verify
 * (`session.ts`) — IAM issued the token, so it trusts the `perms`/`ptype`/`aud` it signed. The
 * signer already holds the current + rotation public keys, so there is no JWKS fetch or kid-miss retry.
 *
 * An OAuth resource token is REFUSED here: it was minted for an MCP client and one resource, and must
 * never act as a native credential for IAM itself (`verifyResourceAccessToken` is its only reader).
 */
export async function verifyAccessToken(
	signer: Signer,
	token: string,
	opts: VerifyOptions & { audience?: string },
): Promise<AccessTokenClaims | null> {
	const verified = await verifySigned(signer, token, opts)
	if (verified === null || verified.typ !== undefined || verified.claims.oauth !== undefined) return null
	return verified.claims
}

/** Verify an OAuth resource token (`typ: at+jwt`, OAuth claims present); null for anything else. */
export async function verifyResourceAccessToken(signer: Signer, token: string, opts: VerifyOptions): Promise<AccessTokenClaims | null> {
	const verified = await verifySigned(signer, token, opts)
	if (verified === null || verified.typ !== RESOURCE_ACCESS_TOKEN_TYP || verified.claims.oauth === undefined) return null
	return verified.claims
}

interface VerifyOptions {
	issuer: string
	/** Accept a token this many seconds past its `exp`. Only a caller that records, never authorizes, may pass it. */
	expiryGraceSeconds?: number
}

async function verifySigned(
	signer: Signer,
	token: string,
	opts: VerifyOptions & { audience?: string },
): Promise<{ claims: AccessTokenClaims; typ: string | undefined } | null> {
	try {
		const { payload, protectedHeader } = await jwtVerify(token, createLocalJWKSet(signer.jwks()), {
			algorithms: [...TOKEN_ALGS],
			issuer: opts.issuer,
			...(opts.audience === undefined ? {} : { audience: opts.audience }),
			...(opts.expiryGraceSeconds === undefined ? {} : { clockTolerance: opts.expiryGraceSeconds }),
		})
		const claims = parseAccessClaims(payload)
		return claims === null ? null : { claims, typ: protectedHeader.typ }
	} catch {
		return null
	}
}

/**
 * Verify a payload `signInternal` produced, against this signer's own keys; null on any failure
 * (bad signature, wrong audience, expired). The counterpart of `verifyAccessToken`, and deliberately
 * separate: it demands the internal audience, so an access token never verifies here. Until
 * `ES256_INTERNAL_ACCEPTED_UNTIL` it also accepts the ES256 form an earlier release signed.
 */
export async function verifyInternal(signer: Signer, token: string, audience: string): Promise<JWTPayload | null> {
	const legacy = Date.now() < ES256_INTERNAL_ACCEPTED_UNTIL
	const publicKeys = createLocalJWKSet(signer.jwks())
	// jose refuses an `alg` outside `algorithms` before it asks for a key, and a key of the wrong type for the `alg`.
	const key: JWTVerifyGetKey = (header, token) => header.alg === INTERNAL_ALG ? signer.internalKey(header.kid) : publicKeys(header, token)
	try {
		const { payload } = await jwtVerify(token, key, { audience, algorithms: legacy ? [INTERNAL_ALG, 'ES256'] : [INTERNAL_ALG] })
		return payload
	} catch {
		return null
	}
}

/** Name the public members of a JWK one by one, so no private one is published; stamp our alg/use/kid. */
function toPublicJwk(jwk: JWK, kid: string, alg: TokenAlg): PublicJwk {
	return alg === 'RS256'
		? { kty: 'RSA', n: jwk.n, e: jwk.e, kid, alg, use: 'sig' }
		: { kty: 'EC', crv: jwk.crv, x: jwk.x, y: jwk.y, kid, alg, use: 'sig' }
}

/** Parse `FABRIKA_IAM_SIGNING_KEYS` into private JWKs. Throws loudly on malformed config (fail the deploy). */
export function parseSigningKeys(raw: string): JWK[] {
	if (raw.trim() === '') {
		return []
	}
	let parsed: unknown
	try {
		parsed = JSON.parse(raw)
	} catch {
		throw new Error('FABRIKA_IAM_SIGNING_KEYS is not valid JSON')
	}
	const keys = signingKeysSchema.safeParse(parsed)
	if (!keys.success) {
		const index = keys.error.issues[0]?.path[0]
		if (typeof index !== 'number') throw new Error('FABRIKA_IAM_SIGNING_KEYS must be a JSON array of private JWKs')
		throw new Error(
			`FABRIKA_IAM_SIGNING_KEYS[${index}] must be an EC P-256 private JWK (kty=EC, crv=P-256, x, y, d) or an RSA private JWK (kty=RSA, n of at least ${MIN_TOKEN_RSA_BITS} bits, e=AQAB, d, p, q, dp, dq, qi; alg, when present, RS256)`,
		)
	}
	return keys.data
}

const ecPrivateJwkSchema = z.object({
	kty: z.literal('EC'),
	crv: z.literal('P-256'),
	x: z.string(),
	y: z.string(),
	d: z.string(),
	kid: z.string().optional().catch(undefined),
})

const rsaPrivateJwkSchema = z.object({
	kty: z.literal('RSA'),
	n: z.string(),
	e: z.string(),
	d: z.string(),
	p: z.string(),
	q: z.string(),
	dp: z.string(),
	dq: z.string(),
	qi: z.string(),
	alg: z.literal('RS256').optional(),
	use: z.literal('sig').optional(),
	kid: z.string().optional().catch(undefined),
})

/**
 * Build a typed private JWK from an untrusted object (no `as`), its `alg` the one its type signs with; reject anything else.
 * An EC key's own `alg` and `use` are ignored, as they always were, so an upgrade never stops an IAM over a label.
 */
const privateJwkSchema = z.discriminatedUnion('kty', [ecPrivateJwkSchema, rsaPrivateJwkSchema]).transform(({ kid, ...key }, ctx) => {
	const alg = tokenKeyAlg(key)
	if (alg === null) {
		ctx.addIssue({ code: 'custom', message: 'Not a key tokens are signed with' })
		return z.NEVER
	}
	return { ...key, alg, use: 'sig', ...(kid === undefined ? {} : { kid }) }
})

const signingKeysSchema = z.array(privateJwkSchema)

// ── Per-isolate memoisation ────────────────────────────────────────────────────

let cached: { key: string; signer: Promise<Signer> } | undefined

/** The isolate-cached Signer for this env. Returns a promise (key import is async). */
export function getSigner(env: Pick<Env, 'FABRIKA_IAM_SIGNING_KEYS' | 'ENVIRONMENT'>): Promise<Signer> {
	const raw = env.FABRIKA_IAM_SIGNING_KEYS ?? ''
	const cacheKey = `${env.ENVIRONMENT}::${raw}`
	if (cached && cached.key === cacheKey) {
		return cached.signer
	}
	const signer = buildSigner(env.ENVIRONMENT, raw).catch((err: unknown) => {
		// Don't cache a rejected promise — a fixed config should be retried, not poisoned.
		if (cached?.key === cacheKey) {
			cached = undefined
		}
		throw err
	})
	cached = { key: cacheKey, signer }
	return signer
}

async function buildSigner(environment: string, raw: string): Promise<Signer> {
	const jwks = parseSigningKeys(raw)
	if (jwks.length > 0) {
		return Signer.fromPrivateJwks(jwks)
	}
	if (environment === 'local') {
		return Signer.ephemeral()
	}
	throw new Error('FABRIKA_IAM_SIGNING_KEYS is empty — provide a private JWK array for stage/prod.')
}
