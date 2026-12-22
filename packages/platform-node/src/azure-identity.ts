// The bearer tokens of the managed identity a container runs as (ADR-0096): what Control's requests to Azure Resource
// Manager and a service's requests to Blob Storage (`blob-azure.ts`) carry, so no client secret or key exists. One `GET`
// to the endpoint the platform names in `IDENTITY_ENDPOINT`, with the header value it names in `IDENTITY_HEADER`, for one
// resource; the token is held until shortly before it expires. Nothing here logs or quotes a token, the header value or
// the endpoint. `@fabrika/provider-azure` imports this module alone (`@fabrika/platform-node/azure-identity`), so it
// imports nothing.
//
// UNVERIFIED: the endpoint's protocol (the two variables, `api-version=2019-08-01`, the `X-IDENTITY-HEADER` header, the
// answer's `access_token` and `expires_on` in epoch seconds) follows Microsoft's reference for Container Apps and App
// Service; none of it was checked in a running container app.

/** Where the bearer of the next request comes from. */
export interface AzureTokenSource {
	/** A token valid now. Rejects when none can be read; the rejection names no value. */
	token(): Promise<string>
}

/** The resource Azure Resource Manager's tokens are issued for. */
export const ARM_TOKEN_RESOURCE = 'https://management.azure.com/'
/** The variables in which the platform names the endpoint and the header value a request to it must carry. */
export const IDENTITY_ENDPOINT_VARIABLE = 'IDENTITY_ENDPOINT'
export const IDENTITY_HEADER_VARIABLE = 'IDENTITY_HEADER'
/** The endpoint's protocol version. */
export const IDENTITY_API_VERSION = '2019-08-01'
/** How long before its expiry a token is replaced. */
export const TOKEN_REFRESH_BEFORE_MS = 5 * 60_000
/** How long after a failed or fruitless refresh the next one waits. */
export const TOKEN_RETRY_MS = 30_000
/**
 * How long before its expiry a token is no longer handed out: a request sent with it must still arrive within its
 * life, by the other side's clock.
 */
export const TOKEN_EXPIRY_MARGIN_MS = 10_000
/**
 * The longest life a token is taken with. A managed identity's token lives a day; an expiry further ahead means
 * `expires_on` has another form than this reads (milliseconds, say), and holding such a token would never refresh it.
 */
export const TOKEN_MAX_LIFETIME_MS = 3 * 24 * 60 * 60_000
const TOKEN_FETCH_TIMEOUT_MS = 5_000
const MAX_TOKEN_ANSWER_BYTES = 64 * 1024

/** A token's resource: an `https:` URL of a host and a path, as Entra names an audience. */
const RESOURCE = /^https:\/\/[a-z0-9.-]{1,253}\/[A-Za-z0-9._~/-]{0,128}$/
/** A user-assigned identity's client id: a UUID. */
const CLIENT_ID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/
/** The header value the platform hands the container: printable, without a space, so it can never split a header. */
const HEADER_VALUE = /^[\x21-\x7e]{1,512}$/
/** A bearer as Entra writes one: a JWT's characters. */
const ACCESS_TOKEN = /^[A-Za-z0-9._~+/-]{16,16384}={0,2}$/

export interface ManagedIdentityOptions {
	/** The resource the tokens are for; `ARM_TOKEN_RESOURCE` for Resource Manager. */
	readonly resource: string
	/** The client id of a user-assigned identity; absent, the container's system-assigned one answers. */
	readonly clientId?: string
	/** The container's own environment, which names the endpoint and its header; the process's by default. */
	readonly environment?: Readonly<Record<string, string | undefined>>
	readonly fetch?: (input: string, init: RequestInit & { readonly proxy?: false }) => Promise<Response>
	readonly now?: () => number
}

interface HeldToken {
	readonly token: string
	/** Epoch milliseconds. */
	readonly expiresAt: number
}

/**
 * Whether `endpoint` is one the identity header may be sent to: the container's own token endpoint. The platform serves
 * it over plain `http:` on the loopback (Container Apps) or a link-local address (App Service), so `http:` is taken for
 * those hosts only, and no endpoint with credentials, a query or a fragment is.
 */
export function isIdentityEndpoint(endpoint: string): boolean {
	if (!/^https?:\/\/[^/]/.test(endpoint) || endpoint.includes('?') || endpoint.includes('#')) return false
	let url: URL
	try {
		url = new URL(endpoint)
	} catch {
		return false
	}
	if (url.username !== '' || url.password !== '') return false
	if (url.protocol === 'https:') return true
	const host = url.hostname
	return host === 'localhost' || host === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(host) || /^169\.254(?:\.\d{1,3}){2}$/.test(host)
}

/** The answer's text, read until `MAX_TOKEN_ANSWER_BYTES` and no further: `null` past it. */
async function boundedText(response: Response): Promise<string | null> {
	if (response.body === null) return ''
	const reader = response.body.getReader()
	const chunks: Uint8Array[] = []
	let size = 0
	for (;;) {
		const { done, value } = await reader.read()
		if (done) break
		size += value.byteLength
		if (size > MAX_TOKEN_ANSWER_BYTES) {
			await reader.cancel().catch(() => {})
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

/** The endpoint's answer, strictly: a bearer `access_token` and `expires_on` in epoch seconds, a number or its digits. */
function parseToken(text: string): HeldToken | null {
	let body: unknown
	try {
		body = JSON.parse(text)
	} catch {
		return null
	}
	if (typeof body !== 'object' || body === null) return null
	const token: unknown = Reflect.get(body, 'access_token')
	const type: unknown = Reflect.get(body, 'token_type')
	const expires: unknown = Reflect.get(body, 'expires_on')
	if (typeof token !== 'string' || !ACCESS_TOKEN.test(token)) return null
	if (type !== undefined && (typeof type !== 'string' || type.toLowerCase() !== 'bearer')) return null
	const seconds = typeof expires === 'number' ? expires : typeof expires === 'string' && /^\d{9,11}$/.test(expires) ? Number(expires) : Number.NaN
	if (!Number.isSafeInteger(seconds) || seconds <= 0) return null
	return { token, expiresAt: seconds * 1000 }
}

/**
 * Tokens of the container's managed identity for one resource. The first request waits for the first token; while the
 * held one is usable (until `TOKEN_EXPIRY_MARGIN_MS` before its expiry) every request gets it at once, and within
 * `TOKEN_REFRESH_BEFORE_MS` of its expiry one refresh runs in the background. A refresh that fails waits
 * `TOKEN_RETRY_MS` before the next. One that answers a token that expires no later than the held one (the endpoint
 * caches) waits as long, but never past the held token's use: once that ends the next request asks again. An answer
 * already expired, or one that expires further ahead than `TOKEN_MAX_LIFETIME_MS`, is a failure. Only a request
 * without a usable token waits for a fetch, and within the wait after a failure it fails at once instead. A failure is
 * logged once until a refresh succeeds. The endpoint and its header are read from the environment at each fetch, because the platform may
 * rotate the header. The answer is a credential, so no redirect is followed.
 */
export function managedIdentityTokens(options: ManagedIdentityOptions): AzureTokenSource {
	if (!RESOURCE.test(options.resource)) throw new Error('managedIdentityTokens: `resource` is an https URL of a host and a path')
	if (options.clientId !== undefined && !CLIENT_ID.test(options.clientId)) throw new Error('managedIdentityTokens: `clientId` is a UUID')
	const fetcher = options.fetch ?? ((input: string, init: RequestInit & { readonly proxy?: false }) => fetch(input, init))
	const now = options.now ?? Date.now
	const query = new URLSearchParams({ 'api-version': IDENTITY_API_VERSION, resource: options.resource })
	if (options.clientId !== undefined) query.set('client_id', options.clientId)
	let held: HeldToken | undefined
	let refreshing: Promise<void> | undefined
	let retryAt = 0
	let failing = false
	/** When a token stops being handed out. */
	const usableUntil = (token: HeldToken): number => token.expiresAt - TOKEN_EXPIRY_MARGIN_MS
	const valid = (token: HeldToken | undefined, time: number): token is HeldToken => token !== undefined && time < usableUntil(token)
	/** The wait after a refresh that brought nothing newer: `TOKEN_RETRY_MS`, but never past the use of the token held. */
	const waitWith = (token: HeldToken, time: number): number => Math.min(time + TOKEN_RETRY_MS, usableUntil(token))
	const fetchToken = async (): Promise<HeldToken> => {
		const environment = options.environment ?? process.env
		const endpoint = environment[IDENTITY_ENDPOINT_VARIABLE]?.trim() ?? ''
		const header = environment[IDENTITY_HEADER_VARIABLE] ?? ''
		if (!isIdentityEndpoint(endpoint)) throw new Error(`${IDENTITY_ENDPOINT_VARIABLE} names no managed identity endpoint`)
		if (!HEADER_VALUE.test(header)) throw new Error(`${IDENTITY_HEADER_VARIABLE} is not set`)
		const deadline = new AbortController()
		const timer = setTimeout(() => deadline.abort(), TOKEN_FETCH_TIMEOUT_MS)
		try {
			const response = await fetcher(`${endpoint}?${query.toString()}`, {
				method: 'GET',
				headers: { 'x-identity-header': header },
				redirect: 'manual',
				// Bun sends an `http:` request through `HTTP_PROXY` or `ALL_PROXY` when the container has one: a proxy would read
				// the header and the token, or answer with a token of its own.
				proxy: false,
				signal: deadline.signal,
			})
			if (!response.ok) {
				await response.body?.cancel().catch(() => {})
				throw new Error(`the managed identity endpoint answered ${response.status}`)
			}
			const text = await boundedText(response)
			const parsed = text === null ? null : parseToken(text)
			if (parsed === null) throw new Error('the managed identity endpoint answered no token')
			return parsed
		} finally {
			clearTimeout(timer)
		}
	}
	const refresh = (): Promise<void> => {
		refreshing ??= fetchToken()
			.then((fresh) => {
				const time = now()
				if (!valid(fresh, time)) throw new Error('the managed identity endpoint answered an expired token')
				if (fresh.expiresAt - time > TOKEN_MAX_LIFETIME_MS) throw new Error('the managed identity endpoint answered an expiry of another form')
				if (held !== undefined && fresh.expiresAt <= held.expiresAt) {
					// No longer than the held one: keep it, and do not ask again at once, but ask again once it is of no use.
					retryAt = waitWith(held, time)
					return
				}
				held = fresh
				failing = false
				// A token that is already near its end is used, and the next refresh still waits, as above.
				retryAt = time >= fresh.expiresAt - TOKEN_REFRESH_BEFORE_MS ? waitWith(fresh, time) : 0
			})
			.catch(() => {
				// A driver or parse error is not forwarded: nothing of the endpoint's answer reaches a log.
				if (!failing) console.error('fabrika: the managed identity token could not be refreshed')
				failing = true
				retryAt = now() + TOKEN_RETRY_MS
			})
			.finally(() => {
				refreshing = undefined
			})
		return refreshing
	}
	const current = (): HeldToken | undefined => held
	return {
		async token(): Promise<string> {
			const time = now()
			if (valid(held, time)) {
				if (time >= held.expiresAt - TOKEN_REFRESH_BEFORE_MS && time >= retryAt) void refresh()
				return held.token
			}
			if (refreshing === undefined && time < retryAt) throw new Error('the managed identity token could not be read')
			await refresh()
			// Read again through a function: the refresh assigned `held`, which the check above had narrowed away.
			const fresh = current()
			if (valid(fresh, now())) return fresh.token
			throw new Error('the managed identity token could not be read')
		},
	}
}
