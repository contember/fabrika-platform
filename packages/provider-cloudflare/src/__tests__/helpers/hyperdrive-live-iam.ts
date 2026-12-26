// The live suite's stand-in for the `IAM` binding, bundled into the deployed Worker beside the generated entry: its key
// set and the workload token exchange, so a job the alarm runs gets its token and runs to its end. The ES256 key is made
// at the first call, because workerd refuses randomness at a module's top level; it signs with WebCrypto, whose ECDSA
// signature is already the JWS form (r || s). It holds no credential of anything real: the Worker and its key die with
// the run.

import { accessTokenPayload, buildAccessClaims, type ContractWorkload, type Jwks } from '@fabrika/auth-core'

/** A workload of the contract with the key the live suite wrote into its variable. */
export interface LiveWorkload extends ContractWorkload {
	readonly key: string
}

const KID = 'live'
const LIFETIME_S = 300

const base64url = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')

const encoded = (value: unknown): string => base64url(new TextEncoder().encode(JSON.stringify(value)))

export function liveIam(issuer: string, appId: string, workloads: readonly LiveWorkload[]) {
	let keys: Promise<CryptoKeyPair> | null = null
	const keyPair = (): Promise<CryptoKeyPair> => (keys ??= crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']))
	const byKey = new Map(workloads.map((workload) => [workload.key, workload]))
	return {
		async getJwks(): Promise<Jwks> {
			const exported = await crypto.subtle.exportKey('jwk', (await keyPair()).publicKey)
			return { keys: [{ kty: 'EC', crv: 'P-256', x: exported.x ?? '', y: exported.y ?? '', kid: KID, alg: 'ES256', use: 'sig' }] }
		},
		async mintFromKey(input: { readonly app: string; readonly key: string }) {
			const workload = input.app === appId ? byKey.get(input.key) : undefined
			if (workload === undefined) return { ok: false, reason: 'invalid_key' }
			const now = Math.floor(Date.now() / 1000)
			const claims = buildAccessClaims({
				iss: issuer,
				app: appId,
				subject: `${workload.kind}-${workload.name}`,
				type: workload.kind,
				workload: workload.name,
				label: `${workload.kind}:${workload.name}`,
				permissions: workload.actions.map((action) => ({ action, scope: null, source: 'grant' })),
				issuedAt: now - 10,
				expiresAt: now + LIFETIME_S,
			})
			const signing = `${encoded({ alg: 'ES256', kid: KID })}.${encoded(accessTokenPayload(claims, 'entries'))}`
			const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, (await keyPair()).privateKey, new TextEncoder().encode(signing))
			return { ok: true, token: `${signing}.${base64url(new Uint8Array(signature))}`, expiresAt: claims.exp }
		},
	}
}
