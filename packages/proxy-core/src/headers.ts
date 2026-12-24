// The one response header policy of a contract application and the file treatment of its downloads (ADR-0022,
// "Response headers"). The proxy sets them on every answer, its own denials included; the framework sets the same
// definition in-process. Exported as `@fabrika/proxy-core/headers`, which imports nothing at runtime.

import type { CspExtensions, EndpointCache, EndpointResponse } from '@fabrika/auth-core'

/** Every powerful feature off, `camera` too unless the contract declares it. ADR-0022 lists the same names; change both together. */
export const PERMISSIONS_POLICY_FEATURES: readonly string[] = [
	'accelerometer',
	'ambient-light-sensor',
	'autoplay',
	'bluetooth',
	'browsing-topics',
	'camera',
	'clipboard-read',
	'display-capture',
	'encrypted-media',
	'fullscreen',
	'gamepad',
	'geolocation',
	'gyroscope',
	'hid',
	'identity-credentials-get',
	'idle-detection',
	'local-fonts',
	'magnetometer',
	'microphone',
	'midi',
	'otp-credentials',
	'payment',
	'picture-in-picture',
	'publickey-credentials-create',
	'publickey-credentials-get',
	'screen-wake-lock',
	'serial',
	'storage-access',
	'usb',
	'web-share',
	'window-management',
	'xr-spatial-tracking',
]

/**
 * `Permissions-Policy` with every feature off, but the camera for the document's own origin when the contract declares
 * it: `self`, never another origin, so no frame of another site gets it even with an `allow` attribute.
 */
function permissionsPolicy(camera: boolean): string {
	return PERMISSIONS_POLICY_FEATURES.map((feature) => feature === 'camera' && camera ? 'camera=(self)' : `${feature}=()`).join(', ')
}

export type HeaderPolicy = readonly (readonly [name: string, value: string])[]

/** The named origins a contract adds to seven CSP directives: exact `https://` origins, never patterns. */
export interface CspOrigins {
	readonly connectSrc: readonly string[]
	readonly imgSrc: readonly string[]
	readonly frameAncestors: readonly string[]
	readonly scriptSrc: readonly string[]
	/** `frame-src 'self' <origins>` is emitted only when it names an origin; without it frames fall back to `default-src 'self'`. */
	readonly frameSrc: readonly string[]
	readonly styleSrc: readonly string[]
	readonly fontSrc: readonly string[]
	/**
	 * `worker-src 'self' blob:` is emitted only when it holds `blob:`, its one source (a challenge widget that starts its
	 * workers from `Blob` URLs); without it workers fall back to `script-src`. Absent from every manifest without it, so a
	 * proxy that does not know the directive still parses those.
	 */
	readonly workerSrc?: readonly string[]
	/**
	 * `true` when the contract declares the camera: `Permissions-Policy` carries `camera=(self)` instead of `camera=()`.
	 * Absent otherwise, so a proxy that does not know the key still parses every other manifest.
	 */
	readonly camera?: true
	/** `true` when the contract declares WebAssembly: `script-src` carries `'wasm-unsafe-eval'`. Absent otherwise. */
	readonly wasm?: true
}

/** The one keyword a contract's `wasm` adds to `script-src`: compiling WebAssembly, never `eval` of text. */
export const WASM_UNSAFE_EVAL = "'wasm-unsafe-eval'"

/** The one source a contract's `workerSrc` holds: a worker the page's own script built from a `Blob`. */
export const WORKER_BLOB_SOURCE = 'blob:'

const HOSTNAME = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/

/**
 * An exact origin with a literal hostname: no path, no credentials and no wildcard (`new URL` accepts `*` in a
 * hostname), so it means one site and is safe inside a header value. CSP origins are `https:` only.
 */
export function isPolicyOrigin(value: string, protocols: readonly string[] = ['https:']): boolean {
	try {
		const url = new URL(value)
		return protocols.includes(url.protocol) && url.origin === value && HOSTNAME.test(url.hostname)
	} catch {
		return false
	}
}

/** The most named origins one directive may carry: the contract build and the manifest parser refuse more. */
export const MAX_CSP_ORIGINS = 16

export const NO_CSP_ORIGINS: CspOrigins = Object.freeze({
	connectSrc: [],
	imgSrc: [],
	frameAncestors: [],
	scriptSrc: [],
	frameSrc: [],
	styleSrc: [],
	fontSrc: [],
})

export function cspOrigins(csp: CspExtensions): CspOrigins {
	return {
		connectSrc: csp.connectSrc.map((source) => source.origin),
		imgSrc: csp.imgSrc.map((source) => source.origin),
		frameAncestors: csp.frameAncestors.map((source) => source.origin),
		scriptSrc: (csp.scriptSrc ?? []).map((source) => source.origin),
		frameSrc: (csp.frameSrc ?? []).map((source) => source.origin),
		styleSrc: (csp.styleSrc ?? []).map((source) => source.origin),
		fontSrc: (csp.fontSrc ?? []).map((source) => source.origin),
		...(csp.workerSrc === undefined ? {} : { workerSrc: csp.workerSrc.map((source) => source.origin) }),
		...(csp.camera === undefined ? {} : { camera: true }),
		...(csp.wasm === undefined ? {} : { wasm: true }),
	}
}

/**
 * The policy for one application: the fixed CSP, extended by the contract's named origins, its declared camera and
 * WebAssembly, and by the Operations ingest origin the browser reports errors to.
 */
export function headerPolicy(origins: CspOrigins, operationsOrigin: string | null): HeaderPolicy {
	const connect = ["'self'", ...(operationsOrigin === null ? [] : [operationsOrigin]), ...origins.connectSrc]
	const frameAncestors = origins.frameAncestors.length === 0 ? ["'none'"] : origins.frameAncestors
	const directives = [
		"default-src 'self'",
		`script-src ${["'self'", ...(origins.wasm === true ? [WASM_UNSAFE_EVAL] : []), ...origins.scriptSrc].join(' ')}`,
		`style-src ${["'self'", "'unsafe-inline'", ...origins.styleSrc].join(' ')}`,
		`img-src ${["'self'", 'data:', 'blob:', ...origins.imgSrc].join(' ')}`,
		`font-src ${["'self'", 'data:', ...origins.fontSrc].join(' ')}`,
		`connect-src ${connect.join(' ')}`,
		"form-action 'self'",
		"object-src 'none'",
		"base-uri 'none'",
		`frame-ancestors ${frameAncestors.join(' ')}`,
		// Without it frames fall back to `default-src 'self'`; a declared origin only extends that, so `'self'` stays.
		...(origins.frameSrc.length === 0 ? [] : [`frame-src ${["'self'", ...origins.frameSrc].join(' ')}`]),
		...(origins.workerSrc?.includes(WORKER_BLOB_SOURCE) === true ? [`worker-src 'self' ${WORKER_BLOB_SOURCE}`] : []),
	]
	return Object.freeze([
		['Content-Security-Policy', directives.join('; ')],
		['X-Content-Type-Options', 'nosniff'],
		['Cache-Control', 'no-store'],
		['Referrer-Policy', 'no-referrer'],
		['Cross-Origin-Opener-Policy', 'same-origin'],
		['Permissions-Policy', permissionsPolicy(origins.camera === true)],
	])
}

/** The browser-facing scheme of a manifest entry's hosts; behind a TLS-terminating balancer no header can supply it. */
export type PublicScheme = 'http' | 'https'

/** One year. No `includeSubDomains` and no `preload`: applications share parent domains. */
export const STRICT_TRANSPORT_SECURITY = 'max-age=31536000'

/**
 * What every answer of an application host carries for its transport: HSTS on an `https` host, nothing on `http` (the
 * local stack). Only the proxy knows the scheme, from the manifest, so the framework's in-process policy has none.
 */
export function transportPolicy(scheme: PublicScheme): HeaderPolicy {
	return scheme === 'https' ? [['Strict-Transport-Security', STRICT_TRANSPORT_SECURITY]] : []
}

/**
 * The transport headers the policy owns: an `https` entry's policy sets them, and every other answer loses the
 * application's own, so an `http` host never pins a browser to a scheme it does not serve.
 */
export const TRANSPORT_HEADERS: readonly string[] = ['Strict-Transport-Security']

/** The policy of a contract application's manifest entry, its transport header included. */
export function appHeaderPolicy(app: { readonly csp: CspOrigins; readonly operationsOrigin?: string; readonly scheme: PublicScheme }): HeaderPolicy {
	return Object.freeze([...headerPolicy(app.csp, app.operationsOrigin ?? null), ...transportPolicy(app.scheme)])
}

/** The policy of an answer that belongs to no contract application: no named origin, no ingest. */
export const BASE_HEADER_POLICY: HeaderPolicy = headerPolicy(NO_CSP_ORIGINS, null)

/** Raster formats a browser only ever renders as an image; every other download, SVG and HTML included, is an attachment. */
export const INLINE_FILE_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp']

/**
 * XML a machine reads (a feed, a sitemap, an import file), shown inline only on a row of an `inline: true` kind
 * (`response: 'inline-file'`). `FILE_TREATMENT`'s sandbox runs none of its script and loads nothing; XHTML and SVG
 * are not among them.
 */
export const INLINE_DOCUMENT_TYPES: readonly string[] = ['application/xml', 'text/xml', 'application/rss+xml', 'application/atom+xml']

const INLINE_FILE_AND_DOCUMENT_TYPES: readonly string[] = Object.freeze([...INLINE_FILE_TYPES, ...INLINE_DOCUMENT_TYPES])

/**
 * The types a row's answer is shown inline as: the inert images, and the XML documents only on an `inline-file` row.
 * One constant per profile, so a composition can group its rows by it.
 */
export function inlineFileTypes(response: EndpointResponse | undefined): readonly string[] {
	return response === 'inline-file' ? INLINE_FILE_AND_DOCUMENT_TYPES : INLINE_FILE_TYPES
}

/** What every answer of a download endpoint carries in place of the policy, its errors included. */
export const FILE_TREATMENT: HeaderPolicy = Object.freeze([
	['X-Content-Type-Options', 'nosniff'],
	['Content-Security-Policy', "sandbox; default-src 'none'"],
	// A revoked user must not read a cached copy.
	['Cache-Control', 'private, no-store'],
])

/** The file treatment of a manifest entry's downloads, its transport header included. */
export function appFileTreatment(app: { readonly scheme: PublicScheme }): HeaderPolicy {
	return Object.freeze([...FILE_TREATMENT, ...transportPolicy(app.scheme)])
}

/**
 * Headers an application may not send at all: each names a reporting endpoint the policy never approved, and a
 * report-only CSP reports there whatever the enforced one says (`document-uri`, `blocked-uri`).
 */
export const REMOVED_RESPONSE_HEADERS: readonly string[] = [
	'Content-Security-Policy-Report-Only',
	'Report-To',
	'Reporting-Endpoints',
	'NEL',
	// Only the proxy opens an endpoint to another origin (ADR-0022 "Cross-origin endpoints"); a handler's own never passes.
	'Access-Control-Allow-Origin',
	'Access-Control-Allow-Credentials',
	'Access-Control-Allow-Methods',
	'Access-Control-Allow-Headers',
	'Access-Control-Expose-Headers',
	'Access-Control-Max-Age',
]

/** The most origins one environment may list for its cross-origin endpoints: Control and the manifest parser refuse more. */
export const MAX_CROSS_ORIGINS = 16

/**
 * An origin an environment may list for its cross-origin endpoints: exact, a literal host, `https:` (or `http:`, which
 * only a local host is served over). `null`, an opaque origin, never matches.
 */
export function isCrossOrigin(value: string): boolean {
	return isPolicyOrigin(value, ['https:', 'http:'])
}

/** What a cross-origin page may send beside the safelisted headers: the key, and the JSON body's type. */
export const CROSS_ORIGIN_REQUEST_HEADERS = 'Authorization, Content-Type'

/** How long a browser may reuse an answered preflight, in seconds. */
export const CROSS_ORIGIN_MAX_AGE = '600'

/**
 * The headers an answer to an admitted cross-origin request carries: the admitted origin, and `Vary: Origin` unless every
 * origin is admitted. Never `Access-Control-Allow-Credentials`: a session does not cross origins.
 */
export function crossOriginHeaders(allowOrigin: string): HeaderPolicy {
	return allowOrigin === '*' ? [['Access-Control-Allow-Origin', '*']] : [['Access-Control-Allow-Origin', allowOrigin], ['Vary', 'Origin']]
}

/** A preflight's answer on top of `crossOriginHeaders`: the endpoint's one method, the two headers, the cache lifetime. */
export function preflightHeaders(allowOrigin: string, method: string): HeaderPolicy {
	return [
		...crossOriginHeaders(allowOrigin),
		['Access-Control-Allow-Methods', method],
		['Access-Control-Allow-Headers', CROSS_ORIGIN_REQUEST_HEADERS],
		['Access-Control-Max-Age', CROSS_ORIGIN_MAX_AGE],
	]
}

/** `crossOriginHeaders` over headers that already carry the answer's own policy; `Vary` is added to, never replaced. */
export function applyCrossOriginHeaders(headers: Headers, policy: HeaderPolicy): void {
	for (const [name, value] of policy) {
		if (name === 'Vary') headers.append(name, value)
		else headers.set(name, value)
	}
}

/** `null` and anything but one allowlisted value is an attachment; `Headers` joins repeated fields with `, `, so two never match. */
export function fileDisposition(contentType: string | null, inline: readonly string[] = INLINE_FILE_TYPES): 'inline' | 'attachment' {
	return contentType !== null && inline.includes(contentType) ? 'inline' : 'attachment'
}

/** Whatever the handler or an asset server set for these names is replaced; the removed and transport headers are dropped first. */
export function applyHeaderPolicy(headers: Headers, policy: HeaderPolicy): void {
	for (const name of [...REMOVED_RESPONSE_HEADERS, ...TRANSPORT_HEADERS]) {
		headers.delete(name)
	}
	for (const [name, value] of policy) {
		headers.set(name, value)
	}
}

/**
 * The file treatment over headers a download already carries: the disposition type follows the `Content-Type`
 * exactly, and the parameters after it (the file name) are kept. The proxy passes `appFileTreatment` of its entry, and
 * `inlineFileTypes` of the row.
 */
export function applyFileTreatment(headers: Headers, treatment: HeaderPolicy = FILE_TREATMENT, inline: readonly string[] = INLINE_FILE_TYPES): void {
	applyHeaderPolicy(headers, treatment)
	const parameters = headers.get('Content-Disposition')?.replace(/^[^;]*/, '') ?? ''
	headers.set('Content-Disposition', `${fileDisposition(headers.get('Content-Type'), inline)}${parameters}`)
}

/**
 * A cacheable row's successful answer (`http.cache`): its `Cache-Control` replaces the `no-store` of the policy or the
 * file treatment. Every other answer, an error or a redirect included, keeps `no-store`.
 */
export function applyAnswerCache(headers: Headers, row: { readonly cache?: EndpointCache }, status: number): void {
	if (row.cache !== undefined && status === 200) {
		headers.set('Cache-Control', cacheControlOf(row.cache))
	}
}

/** The `Cache-Control` of a cacheable row's successful answer: `immutable` is reused for a year. */
export function cacheControlOf(cache: EndpointCache): string {
	return cache === 'immutable' ? 'public, max-age=31536000, immutable' : `public, max-age=${cache.maxAgeSeconds}`
}

/** The answer that accepts a WebSocket in workerd: the socket travels beside the status, not in the body. */
interface WebSocketResponseInit extends ResponseInit {
	readonly webSocket: unknown
}

/**
 * A copy of `response` whose headers `apply` rewrote; status and body are unchanged. A Worker's `101` keeps its socket:
 * a copy without it is no valid response, so the handshake would end as an error (ADR-0105).
 */
export function withResponseHeaders(response: Response, apply: (headers: Headers) => void): Response {
	const headers = new Headers(response.headers)
	apply(headers)
	const webSocket: unknown = 'webSocket' in response ? response.webSocket : null
	if (webSocket !== null && webSocket !== undefined) {
		const init: WebSocketResponseInit = { status: 101, headers, webSocket }
		return new Response(null, init)
	}
	return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}
