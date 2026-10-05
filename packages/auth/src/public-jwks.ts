import type { Jwks, PublicJwk } from '@fabrika/auth-core'
import { prop, stringField } from './json'
import type { FetchLike } from './rpc-http'

const MAX_RESPONSE_BYTES = 65_536

export interface PublicJwksReaderOptions {
	origin: string
	fetch?: FetchLike
	timeoutMs?: number
}

/** Verification-only transport. TokenVerifier owns caching and key-rotation refreshes. */
export class PublicJwksReader {
	readonly issuer: string
	private readonly fetcher: FetchLike
	private readonly timeoutMs: number

	constructor(options: PublicJwksReaderOptions) {
		let url: URL
		try {
			url = new URL(options.origin)
		} catch {
			throw new Error('IAM issuer must be an HTTP(S) origin')
		}
		if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
			throw new Error('IAM issuer must be an HTTP(S) origin')
		}
		this.issuer = url.origin
		this.fetcher = options.fetch ?? fetch
		this.timeoutMs = options.timeoutMs ?? 5_000
		if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > 30_000) {
			throw new Error('JWKS timeout must be between 1 and 30000 milliseconds')
		}
	}

	async getJwks(): Promise<Jwks> {
		try {
			const response = await this.fetcher(`${this.issuer}/.well-known/jwks.json`, {
				method: 'GET',
				redirect: 'error',
				credentials: 'omit',
				headers: { accept: 'application/json' },
				signal: AbortSignal.timeout(this.timeoutMs),
			})
			if (response.status !== 200 || !response.body) {
				await response.body?.cancel()
				throw new Error('JWKS response unavailable')
			}
			const reader = response.body.getReader()
			const decoder = new TextDecoder('utf-8', { fatal: true })
			let bytes = 0
			let text = ''
			try {
				while (true) {
					const chunk = await reader.read()
					if (chunk.done) break
					bytes += chunk.value.byteLength
					if (bytes > MAX_RESPONSE_BYTES) throw new Error('JWKS response too large')
					text += decoder.decode(chunk.value, { stream: true })
				}
				text += decoder.decode()
			} finally {
				await reader.cancel()
				reader.releaseLock()
			}
			const body: unknown = JSON.parse(text)
			const rawKeys = prop(body, 'keys')
			if (!Array.isArray(rawKeys)) throw new Error('Invalid JWKS')
			const keys: PublicJwk[] = []
			for (const raw of rawKeys) {
				const kty = stringField(raw, 'kty')
				if (!kty) throw new Error('Invalid JWK')
				const key: PublicJwk = { kty }
				const fields: (keyof Omit<PublicJwk, 'kty'>)[] = ['crv', 'x', 'y', 'kid', 'alg', 'use']
				for (const field of fields) {
					const value = prop(raw, field)
					if (value !== undefined) {
						if (typeof value !== 'string') throw new Error('Invalid JWK field')
						key[field] = value
					}
				}
				keys.push(key)
			}
			return { keys }
		} catch {
			// Transport errors can contain URLs; the verifier maps this sanitized failure to unavailable.
			throw new Error('IAM public key set unavailable')
		}
	}
}
