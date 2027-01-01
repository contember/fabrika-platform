// The credentials a platform installation is seeded with, and their shapes.
//
// The shapes are not free choices. Each one is what the consuming code already parses:
//
//   • `FABRIKA_IAM_SIGNING_KEYS` is a JSON array of PRIVATE JWKs, index 0 the active signer
//     (`@fabrika/iam`'s `Signer.fromPrivateJwks`). ES256 / P-256 unless RS256 is asked for, RFC 7638 thumbprint `kid`.
//   • A `px_` key is IAM's own credential spelling, and every shared secret must be at least 32
//     characters or the service refuses to boot — 32 random bytes at base64url is 43.
//   • The vault KEK is 32 RAW BYTES at base64, not base64url: `@fabrika/control` imports it as an
//     AES key, and base64url is a different alphabet.
//
// Nothing here re-reads an existing value: whether a run generates or reuses one is the provider's flow.

import { MIN_TOKEN_RSA_BITS, TOKEN_ALG, type TokenAlg } from '@fabrika/auth-core'
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto'

/**
 * A 256-bit secret in base64url, never starting with `-` or `_`.
 *
 * The re-roll is copied from `@fabrika/local-stack`'s `prepare.ts` and it is not superstition: a
 * credential beginning with `-` reads as a FLAG to anything that later takes it on a command line, no
 * matter how it is quoted. One rolled password beginning with `-` made `mc alias set` print its usage
 * and loop forever. It costs nothing and removes a bug that appears about one install in sixteen.
 */
export const randomSecret = (): string => {
	for (;;) {
		const value = randomBytes(32).toString('base64url')
		if (!value.startsWith('-') && !value.startsWith('_')) {
			return value
		}
	}
}

/** The `px_` prefix IAM's own credentials carry, so a key looks like what it is wherever it turns up. */
export const randomPxKey = (): string => `px_${randomSecret()}`

/** The control plane's vault KEK. base64, NOT base64url: the vault imports these bytes as an AES key. */
export const generateVaultKey = (): string => randomBytes(32).toString('base64')

type SigningJwk = JsonWebKey & { kid: string; alg: TokenAlg; use: string }

/** RFC 7638 thumbprint; `members` are the key type's required ones in lexicographic order. */
const thumbprint = (members: Record<string, string | undefined>): string => createHash('sha256').update(JSON.stringify(members)).digest('base64url')

/** One EC P-256 private JWK, shaped exactly as IAM's `Signer.fromPrivateJwks` loads it. */
const generateEs256Jwk = (): SigningJwk => {
	const jwk = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' })
	return { ...jwk, kid: thumbprint({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y }), alg: 'ES256', use: 'sig' }
}

/** One RSA private JWK, shaped the same way. */
const generateRs256Jwk = (): SigningJwk => {
	const jwk = generateKeyPairSync('rsa', { modulusLength: MIN_TOKEN_RSA_BITS, publicExponent: 65537 }).privateKey.export({ format: 'jwk' })
	return { ...jwk, kid: thumbprint({ e: jwk.e, kty: jwk.kty, n: jwk.n }), alg: 'RS256', use: 'sig' }
}

/**
 * IAM's token-signing material: a JSON array with one private JWK, index 0 the active signer. An installation is seeded
 * with ES256; RS256 is for a rotation, once everything that verifies tokens accepts it (docs/reference/key-rotation.md).
 */
export const generateSigningKeys = (alg: TokenAlg = TOKEN_ALG): string => JSON.stringify([alg === 'RS256' ? generateRs256Jwk() : generateEs256Jwk()])

/** Everything a container installation is seeded with. Several of these are shared by more than one service. */
export interface InstallationSecrets {
	/** IAM's token-signing material: a JSON array of ES256 private JWKs, index 0 active. */
	readonly signingKeys: string
	/** Authenticates IAM's management `/rpc/*` surface. Held by IAM, control and Operations. */
	readonly rpcKey: string
	/** Authenticates IAM's `/auth/mint/*` surface, which the proxy calls on the cold path. */
	readonly proxyKey: string
	/** The `px_` admin bearer IAM admits as a synthetic global admin. `platform init` and `admin` take it. */
	readonly provisioningKey: string
	/** The catalog credential control and Operations share. No `px_` prefix — it is not an IAM credential. */
	readonly operationsSyncKey: string
	/** The control plane's vault KEK: 32 raw bytes at base64. Its loss is unrecoverable by design. */
	readonly vaultKey: string
	/** IAM's key that seals TOTP secrets (`FABRIKA_IAM_DATA_KEY`): 32 raw bytes at base64. Its loss resets every authenticator. */
	readonly dataKey: string
}

/** Roll one installation's secrets. Pure entropy in, no I/O, nothing persisted. */
export const generateInstallationSecrets = (): InstallationSecrets => ({
	signingKeys: generateSigningKeys(),
	rpcKey: randomPxKey(),
	proxyKey: randomPxKey(),
	provisioningKey: randomPxKey(),
	operationsSyncKey: randomSecret(),
	vaultKey: generateVaultKey(),
	dataKey: generateVaultKey(),
})
