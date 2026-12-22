// The credentials of an ECS task's role, from the container credentials endpoint (N5 in docs/ideas/cloud-providers.md):
// what a task signs with when it holds no long-lived key. `@fabrika/platform-node`'s object stores, the AWS provider's
// clients and the SES email adapter read them here. Runtime-neutral: one `fetch` to ECS's link-local origin.

import type { SigningCredentials } from './sigv4'

/** A set of credentials a request is signed with; `expiresAt` (epoch ms) only for short-lived ones. */
export interface AwsCredentials extends SigningCredentials {
	readonly expiresAt?: number
}

/** Where the credentials of the next request come from. */
export interface AwsCredentialSource {
	current(): Promise<AwsCredentials>
}

export interface ContainerCredentialOptions {
	/** The endpoint's origin; ECS serves it at this link-local address. Tests point it elsewhere. */
	readonly origin?: string
	/** `proxy` is Bun's option, which other runtimes ignore; it is declared here because this package assumes no runtime. */
	readonly fetch?: (input: string, init: RequestInit & { readonly proxy?: false }) => Promise<Response>
	readonly now?: () => number
}

/** ECS's container credentials endpoint. */
export const CONTAINER_CREDENTIALS_ORIGIN = 'http://169.254.170.2'
/** The variable in which ECS names the endpoint's path for the task's role. */
export const CONTAINER_CREDENTIALS_VARIABLE = 'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'
/** How long before their expiry a set of credentials is replaced; ECS rotates them well before. */
export const CREDENTIAL_REFRESH_BEFORE_MS = 5 * 60_000
/** How long after a failed or fruitless refresh the next one waits. */
export const CREDENTIAL_RETRY_MS = 30_000
const CREDENTIAL_FETCH_TIMEOUT_MS = 5_000
const MAX_CREDENTIAL_BYTES = 16 * 1024
/** The path ECS writes: an absolute path, nothing that could name another host or climb out of it. */
const RELATIVE_URI = /^\/[A-Za-z0-9._~/-]{1,512}$/

/** Whether `value` is a path the container credentials endpoint serves, the only form appended to its origin. */
export function isContainerCredentialsPath(value: string): boolean {
	return RELATIVE_URI.test(value) && !value.includes('..') && !value.startsWith('//')
}

/**
 * Short-lived credentials from the ECS container credentials endpoint. The first request waits for the first set; while
 * the held set is valid every request gets it at once, and within `CREDENTIAL_REFRESH_BEFORE_MS` of its expiry one
 * refresh runs in the background. A refresh that fails, or answers a set that expires no later than the held one, waits
 * `CREDENTIAL_RETRY_MS` before the next; an answer already expired is a failure. Only a request without a valid set
 * waits for a fetch, and within the retry wait it fails at once instead. A failure is logged once until a refresh
 * succeeds. The answer decides what a request is signed with, so no redirect is followed. Nothing logs a key, the token
 * or the endpoint's path.
 */
export function containerCredentials(relativeUri: string, options: ContainerCredentialOptions = {}): AwsCredentialSource {
	const fetcher = options.fetch ?? ((input, init) => fetch(input, init))
	const now = options.now ?? Date.now
	const url = `${options.origin ?? CONTAINER_CREDENTIALS_ORIGIN}${relativeUri}`
	let held: AwsCredentials | undefined
	let refreshing: Promise<void> | undefined
	let retryAt = 0
	let failing = false
	const valid = (set: AwsCredentials | undefined, time: number): set is AwsCredentials =>
		set !== undefined && (set.expiresAt === undefined || time < set.expiresAt)
	const fetchSet = async (): Promise<AwsCredentials> => {
		// A deadline cleared once the answer is read, not `AbortSignal.timeout`: on workerd an uncleared timer keeps a
		// Durable Object awake until it fires, and this module reaches a Cloudflare application's bundle through
		// `@fabrika/email`.
		const deadline = new AbortController()
		const timer = setTimeout(() => deadline.abort(), CREDENTIAL_FETCH_TIMEOUT_MS)
		try {
			// No proxy: Bun sends an `http:` request through `HTTP_PROXY` or `ALL_PROXY` when the task has one, and a proxy
			// would read the credentials, or answer with its own.
			const response = await fetcher(url, { redirect: 'manual', proxy: false, signal: deadline.signal })
			if (!response.ok) {
				await response.body?.cancel()
				throw new Error(`the container credentials endpoint answered ${response.status}`)
			}
			const text = await boundedText(response)
			const parsed = text === null ? null : parseContainerCredentials(text)
			if (parsed === null) {
				throw new Error('the container credentials endpoint answered no credentials')
			}
			return parsed
		} finally {
			clearTimeout(timer)
		}
	}
	const refresh = (): Promise<void> => {
		refreshing ??= fetchSet()
			.then((fresh) => {
				const time = now()
				if (!valid(fresh, time)) throw new Error('the container credentials endpoint answered an expired set')
				if (held?.expiresAt !== undefined && fresh.expiresAt !== undefined && fresh.expiresAt <= held.expiresAt) {
					// No longer than the held set: keep it, and do not ask again at once.
					retryAt = time + CREDENTIAL_RETRY_MS
					return
				}
				held = fresh
				failing = false
				// A set that is already near its end is used, and the next refresh still waits.
				retryAt = fresh.expiresAt !== undefined && time >= fresh.expiresAt - CREDENTIAL_REFRESH_BEFORE_MS ? time + CREDENTIAL_RETRY_MS : 0
			})
			.catch(() => {
				// A driver or parse error is not forwarded: nothing of the endpoint's answer reaches a log.
				if (!failing) console.error('fabrika: the container credentials could not be refreshed')
				failing = true
				retryAt = now() + CREDENTIAL_RETRY_MS
			})
			.finally(() => {
				refreshing = undefined
			})
		return refreshing
	}
	return {
		async current(): Promise<AwsCredentials> {
			const time = now()
			if (valid(held, time)) {
				if (held.expiresAt !== undefined && time >= held.expiresAt - CREDENTIAL_REFRESH_BEFORE_MS && time >= retryAt) void refresh()
				return held
			}
			if (refreshing === undefined && time < retryAt) {
				throw new Error('the container credentials could not be read')
			}
			await refresh()
			if (valid(held, now())) return held
			throw new Error('the container credentials could not be read')
		},
	}
}

/** The answer's text, read until `MAX_CREDENTIAL_BYTES` and no further: `null` past it. */
async function boundedText(response: Response): Promise<string | null> {
	const declared = Number(response.headers.get('Content-Length') ?? '0')
	if (declared > MAX_CREDENTIAL_BYTES || response.body === null) {
		await response.body?.cancel()
		return response.body === null ? '' : null
	}
	const reader = response.body.getReader()
	const chunks: Uint8Array[] = []
	let size = 0
	for (;;) {
		const { done, value } = await reader.read()
		if (done) break
		size += value.byteLength
		if (size > MAX_CREDENTIAL_BYTES) {
			await reader.cancel()
			return null
		}
		chunks.push(value)
	}
	const bytes = new Uint8Array(size)
	let offset = 0
	for (const chunk of chunks) {
		bytes.set(chunk, offset)
		offset += chunk.byteLength
	}
	return new TextDecoder().decode(bytes)
}

/** The endpoint's answer, strictly: `AccessKeyId`, `SecretAccessKey`, `Token` and an ISO `Expiration`. */
function parseContainerCredentials(text: string): AwsCredentials | null {
	let body: unknown
	try {
		body = JSON.parse(text)
	} catch {
		return null
	}
	if (typeof body !== 'object' || body === null) return null
	const field = (key: string): unknown => Reflect.get(body, key)
	const accessKeyId = field('AccessKeyId')
	const secretAccessKey = field('SecretAccessKey')
	const token = field('Token')
	const expiration = field('Expiration')
	if (typeof accessKeyId !== 'string' || accessKeyId === '' || typeof secretAccessKey !== 'string' || secretAccessKey === '') return null
	if (typeof token !== 'string' || token === '' || typeof expiration !== 'string') return null
	const expiresAt = Date.parse(expiration)
	if (!Number.isFinite(expiresAt)) return null
	return { accessKeyId, secretAccessKey, sessionToken: token, expiresAt }
}
