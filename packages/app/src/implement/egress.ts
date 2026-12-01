// `egress`: while a site's handler runs, the global `fetch` reaches only the HTTPS origins the site declares, exactly or
// by a one-label pattern (`egressAdmits` of `@fabrika/auth-core`), or, for a cron job that declares `egress: 'public'`,
// only public hosts (ADR-0075). The guard follows every redirect itself, each hop checked again, so a partner's redirect
// reaches no origin the site does not. It stops a mistake and makes a bypass conspicuous; it is not a sandbox (ADR-0012
// §8): code that kept the `fetch` it found before boot, or opens its own sockets, escapes it. The framework's own
// facilities (mail, connectors, IAM, the object store) run outside the site's scope, under their own declarations.

import {
	CLIENT_CERTIFICATE_FIELDS,
	type ClientCertificateVariables,
	type DeclaredEgress,
	egressAdmits,
	type EgressEntry,
	FABRIKA_EGRESS_REFUSED_HOSTS,
	isPublicAddress,
	normalizedHost,
	parseEgressEntry,
	PUBLIC_EGRESS,
	publicEgressRefusal,
} from '@fabrika/auth-core'
import { AsyncLocalStorage } from 'node:async_hooks'
import { CapabilityRefusedError } from './capability'

/** The addresses a host name resolves to, where the runtime exposes resolution: Bun's `node:dns`, never a Worker. */
export type HostResolver = (hostname: string) => Promise<readonly string[]>

/** What public egress refuses beyond what a URL alone shows (`publicEgressRefusal`). */
export interface PublicEgressRules {
	/** The installation's own hosts, normalized: every host a framework variable names, and `FABRIKA_EGRESS_REFUSED_HOSTS`. */
	readonly refusedHosts: ReadonlySet<string>
	/** Resolves each hop's host once, before it is sent to an address checked here; `null` on Cloudflare. */
	readonly resolve: HostResolver | null
}

/**
 * One client certificate (ADR-0093), read at boot from the application variables its declaration names: the PEM
 * certificate and key, the key's passphrase, and the CA the origin's certificate must chain to.
 */
export interface ClientCertificate {
	readonly cert: string
	readonly key: string
	readonly passphrase?: string
	readonly ca?: string
}

/** A site's declared origins, and the client certificate it presents to some of them, keyed by the exact origin. */
export interface DeclaredOrigins {
	readonly origins: readonly string[]
	readonly certificates: ReadonlyMap<string, ClientCertificate>
}

/** What one site's `fetch` reaches: its declared origins, with or without client certificates, or the rules of public egress. */
export type SiteEgress = readonly string[] | DeclaredOrigins | PublicEgressRules

/** The values of the application variables the contract's client certificates name, which `boot` read and checked. */
export type CertificateVariables = Readonly<Record<string, string>>

/** What `siteEgress` reads of a site's approved declaration. */
export interface DeclaredSiteEgress {
	readonly egress: DeclaredEgress
	readonly clientCertificates: Readonly<Record<string, ClientCertificateVariables>>
}

/**
 * The bounds of one request under public egress, the redirects it follows included. The handler's own signal still
 * aborts it sooner (`ctx.signal`, an `AbortSignal.timeout` of its own).
 */
export const PUBLIC_EGRESS_LIMITS = {
	/** One request, its redirects and the reading of its body included: the abort also stops a body still streaming. */
	timeoutMs: 60_000,
	/** One response's body as the handler reads it; a larger one is refused, by its `Content-Length` or while it streams. */
	maxResponseBytes: 16 * 1024 * 1024,
	/** The redirects one request follows when its `redirect` mode is `follow`, each hop checked again. */
	maxRedirects: 10,
} as const

interface EgressScope {
	/** The site, as a refusal names it. */
	readonly site: string
	readonly entries: readonly EgressEntry[]
	/** The client certificate each declared origin gets, by the origin; empty under public egress. */
	readonly certificates: ReadonlyMap<string, ClientCertificate>
	/** Public egress: `null` for a site that declares origins, or none. */
	readonly open: PublicEgressRules | null
}

const scope = new AsyncLocalStorage<EgressScope>()
const guards = new WeakSet<object>()
const parsed = new WeakMap<readonly string[], readonly EgressEntry[]>()
const NO_CERTIFICATES: ReadonlyMap<string, ClientCertificate> = new Map()

/** Runs a site's handler: every `fetch` it starts reaches only `egress`. */
export function runAsSite<T>(site: string, egress: SiteEgress, work: () => Promise<T>): Promise<T> {
	if (isOrigins(egress)) {
		return scope.run({ site, entries: entriesOf(egress), certificates: NO_CERTIFICATES, open: null }, work)
	}
	if ('origins' in egress) {
		return scope.run({ site, entries: entriesOf(egress.origins), certificates: egress.certificates, open: null }, work)
	}
	return scope.run({ site, entries: [], certificates: NO_CERTIFICATES, open: egress }, work)
}

/**
 * The approved declaration's entries, parsed once per list. The build and the artifact parser refused every other
 * value, so one that does not parse here admits nothing.
 */
function entriesOf(egress: readonly string[]): readonly EgressEntry[] {
	const known = parsed.get(egress)
	if (known !== undefined) return known
	const entries = egress.flatMap((value) => {
		const entry = parseEgressEntry(value)
		return entry.ok ? [entry.entry] : []
	})
	parsed.set(egress, entries)
	return entries
}

/**
 * The egress a site runs with: its declared origins with the client certificates it presents to them, or `rules` for
 * `'public'`. Only a cron job's runner holds rules; a site run without them reaches nothing, though the build lets no
 * other site declare `'public'`. A certificate whose variables `boot` did not read is left out, and its origin then
 * gets the request without one; `boot` refuses to start without them, so that happens only to a test.
 */
export function siteEgress(declared: DeclaredSiteEgress, rules: PublicEgressRules | null, variables: CertificateVariables): SiteEgress {
	if (declared.egress === PUBLIC_EGRESS) {
		return rules ?? []
	}
	const certificates = new Map<string, ClientCertificate>()
	for (const [origin, names] of Object.entries(declared.clientCertificates)) {
		const certificate = clientCertificateOf(names, variables)
		if (certificate !== null && declared.egress.includes(origin)) {
			certificates.set(origin, certificate)
		}
	}
	return certificates.size === 0 ? declared.egress : { origins: declared.egress, certificates }
}

/** The certificate `names` describes, from `variables`; `null` when its certificate or key is not there. */
function clientCertificateOf(names: ClientCertificateVariables, variables: CertificateVariables): ClientCertificate | null {
	const value = (name: string | undefined): string | undefined => name === undefined || !Object.hasOwn(variables, name) ? undefined : variables[name]
	const cert = value(names.cert)
	const key = value(names.key)
	const passphrase = value(names.passphrase)
	const ca = value(names.ca)
	if (cert === undefined || key === undefined) {
		return null
	}
	return Object.freeze({ cert, key, ...(passphrase === undefined ? {} : { passphrase }), ...(ca === undefined ? {} : { ca }) })
}

/** What the boot of a runtime adapter says about client certificates: whether its `fetch` presents one. */
export interface CertificateSupport {
	/** Bun's `fetch` presents one (its `tls`); a Worker's does not, and an application that declares one does not boot there. */
	readonly presentsClientCertificates: boolean
}

/**
 * The values of every application variable the contract's client certificates name (ADR-0093), read once at boot from
 * the application's environment. A variable that is not set, a certificate, key or CA that is not PEM, or a runtime
 * whose `fetch` presents no client certificate is a problem that keeps the application from booting; a problem names
 * the variable, never its value.
 */
export function readCertificateVariables(
	declared: Readonly<Record<string, DeclaredSiteEgress>>,
	application: Readonly<Record<string, unknown>>,
	support: CertificateSupport,
	problems: string[],
): CertificateVariables {
	const values: Record<string, string> = {}
	for (const [site, declaration] of Object.entries(declared)) {
		for (const [origin, names] of Object.entries(declaration.clientCertificates)) {
			const where = `site '${site}' presents a client certificate to ${origin}`
			if (!support.presentsClientCertificates) {
				problems.push(`${where}, and this runtime's fetch presents none (a client certificate needs the Bun runtime, not a Worker)`)
				continue
			}
			for (const field of CLIENT_CERTIFICATE_FIELDS) {
				const name = names[field]
				if (name === undefined) continue
				const value = Object.hasOwn(application, name) ? application[name] : undefined
				if (typeof value !== 'string' || value.trim() === '') {
					problems.push(`${where}, with its ${field} in the application variable ${name}, which is not set`)
					continue
				}
				if (field !== 'passphrase' && !value.includes(PEM_BEGIN)) {
					problems.push(`${where}, with its ${field} in the application variable ${name}, which holds no PEM block (${PEM_BEGIN}…)`)
					continue
				}
				Object.defineProperty(values, name, { value, enumerable: true })
			}
		}
	}
	return Object.freeze(values)
}

const PEM_BEGIN = '-----BEGIN '

function isOrigins(egress: SiteEgress): egress is readonly string[] {
	return Array.isArray(egress)
}

/**
 * The rules of public egress in one environment: the hosts its framework variables name (IAM, Operations, its own
 * origin, the platform's receivers, the object store), the installation hosts Control hands it, and the resolver the
 * runtime adapter supplies.
 */
export function publicEgressRules(framework: Readonly<Record<string, string>>, resolve: HostResolver | null): PublicEgressRules {
	const hosts = new Set<string>()
	for (const [name, value] of Object.entries(framework)) {
		if (name === FABRIKA_EGRESS_REFUSED_HOSTS) {
			for (const host of value.split(',')) {
				const normalized = normalizedHost(host.trim())
				if (normalized !== '') hosts.add(normalized)
			}
			continue
		}
		const host = urlHost(value)
		if (host !== null) hosts.add(host)
	}
	return { refusedHosts: hosts, resolve }
}

/** The host of a framework variable's value when it is an http(s) URL, such as an origin or a DSN; `null` otherwise. */
function urlHost(value: string): string | null {
	const text = value.trim()
	if (!/^https?:\/\//i.test(text)) return null
	try {
		return normalizedHost(new URL(text).hostname)
	} catch {
		return null
	}
}

/**
 * `facility` with each of its methods run outside any site's scope: a framework facility a handler calls, whose own
 * requests are the platform's, not the site's. Only property reads reach the facility: `in`, `instanceof` and key
 * listings see a copy of its own fields.
 */
export function platformFacility<T extends object>(facility: T): T {
	// The target is an unfrozen copy: a Proxy must answer a frozen property with its own value, never with a wrapper.
	return new Proxy({ ...facility }, {
		get(_copy, property) {
			const value: unknown = Reflect.get(facility, property, facility)
			if (typeof value !== 'function') {
				return value
			}
			return (...args: unknown[]): unknown => scope.exit(() => Reflect.apply(value, facility, args))
		},
	})
}

/** `work`, outside any site's scope: a framework call that happens to run inside a handler. */
export function platformCall<T>(work: () => T): T {
	return scope.exit(work)
}

/**
 * The TLS options a hop carries, all set by the guard, never by the handler: the checked name for a pinned public hop, or
 * a declared client certificate, always with the server's certificate checked (`rejectUnauthorized: true`, which also
 * overrides `NODE_TLS_REJECT_UNAUTHORIZED`).
 */
interface HopTls {
	readonly serverName?: string
	readonly rejectUnauthorized?: true
	readonly cert?: string
	readonly key?: string
	readonly passphrase?: string
	readonly ca?: string
}

/** A hop's `init`: the standard fields, and Bun's `decompress` and `tls`, which another runtime ignores. */
type HopInit = RequestInit & { readonly decompress?: boolean; readonly tls?: HopTls }

/**
 * The fields of a runtime's own `init` that would send a request elsewhere than its URL, or trust another server
 * there: Bun's `tls` (`rejectUnauthorized`, `checkServerIdentity`, `serverName`), `proxy` and `unix`. A site's handler
 * never passes one: the guard refuses it rather than drop it, so a request is never sent with less than its author
 * asked for. A client certificate is declared instead (`clientCertificates`, ADR-0093).
 */
const TRANSPORT_FIELDS = ['tls', 'proxy', 'unix'] as const

function transportFieldOf(init: RequestInit | undefined): string | null {
	if (init === undefined || init === null) return null
	return TRANSPORT_FIELDS.find((field) => Reflect.get(init, field) !== undefined) ?? null
}

function transportRefusal(site: string, field: string): CapabilityRefusedError {
	return new CapabilityRefusedError(
		'refused_transport',
		field === 'tls'
			? `${site} passes fetch its own tls, which the egress guard never sends: a client certificate is declared beside egress (clientCertificates: { '<origin>': { cert, key } }), and the server's certificate is always checked`
			: `${site} passes fetch its own ${field}, which would send the request elsewhere than the origin it names; the egress guard never sends one`,
	)
}

type Fetch = (input: string, init: HopInit) => Promise<Response>

/**
 * Wraps the global `fetch` in the guard, once: a `fetch` that is already a guard stays. A test that replaces `fetch`
 * after boot replaces the guard with it.
 */
export function installEgressGuard(): void {
	const current = globalThis.fetch
	if (guards.has(current)) {
		return
	}
	const send: Fetch = (input, init) => current(input, init)
	const guarded = Object.assign(
		(input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			const running = scope.getStore()
			if (running === undefined) {
				return current(input, init)
			}
			const transport = transportFieldOf(init)
			if (transport !== null) {
				return Promise.reject(transportRefusal(running.site, transport))
			}
			if (running.open !== null) {
				return publicFetch(send, running.site, running.open, input, init)
			}
			const url = urlOf(input)
			if (url !== null && egressAdmits(running.entries, url)) {
				// Only the standard fields: the guard sets a hop's runtime fields itself (a declared client certificate).
				return declaredFetch(send, running, input, standardInit(init))
			}
			return Promise.reject(
				new CapabilityRefusedError(
					'undeclared_egress',
					url === null
						? `${running.site} called fetch with a URL that is not absolute`
						: `${running.site} calls ${url.origin}, which it does not declare (egress: ['${url.origin}'])`,
				),
			)
		},
		{
			// Inside a site's scope a preconnect reaches only a declared origin; public egress, which cannot check a hop
			// before it connects, refuses every one.
			preconnect: (...args: Parameters<typeof current.preconnect>): void => {
				const running = scope.getStore()
				if (running !== undefined) {
					const url = urlOf(args[0])
					if (running.open !== null || url === null || !egressAdmits(running.entries, url)) {
						throw new CapabilityRefusedError(
							running.open === null ? 'undeclared_egress' : 'refused_egress',
							`${running.site} preconnects to ${url?.origin ?? 'a URL that is not absolute'}, which its egress does not reach`,
						)
					}
				}
				if (typeof current.preconnect === 'function') current.preconnect(...args)
			},
		},
	)
	guards.add(guarded)
	globalThis.fetch = guarded
}

/** `init` with the fields of the Fetch standard only. */
function standardInit(init: RequestInit | undefined): RequestInit | undefined {
	if (init === undefined) return undefined
	return {
		...(init.method === undefined ? {} : { method: init.method }),
		...(init.headers === undefined ? {} : { headers: init.headers }),
		...(init.body === undefined ? {} : { body: init.body }),
		...(init.redirect === undefined ? {} : { redirect: init.redirect }),
		...(init.signal === undefined ? {} : { signal: init.signal }),
		...(init.keepalive === undefined ? {} : { keepalive: init.keepalive }),
		...(init.integrity === undefined ? {} : { integrity: init.integrity }),
		...(init.referrer === undefined ? {} : { referrer: init.referrer }),
		...(init.referrerPolicy === undefined ? {} : { referrerPolicy: init.referrerPolicy }),
		...(init.cache === undefined ? {} : { cache: init.cache }),
		...(init.credentials === undefined ? {} : { credentials: init.credentials }),
		...(init.mode === undefined ? {} : { mode: init.mode }),
	}
}

function urlOf(input: string | URL | Request): URL | null {
	try {
		return new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
	} catch {
		return null
	}
}

const REDIRECTS: ReadonlySet<number> = new Set([301, 302, 303, 307, 308])
/** The headers a redirect that turns a request into a `GET` drops with its body (Fetch, "HTTP-redirect fetch"). */
const BODY_HEADERS = ['content-type', 'content-length', 'content-encoding', 'content-language', 'content-location']
/**
 * The request headers public egress never sends, on any hop: the Fetch standard's forbidden request headers (`Host`
 * among them, which would route a request for a public name to another site at the same address), the forwarding
 * headers a proxy trusts, and the platform's own `X-Fabrika-*`.
 */
const FORBIDDEN_HEADERS = [
	'accept-charset',
	'accept-encoding',
	'access-control-request-headers',
	'access-control-request-method',
	'connection',
	'content-length',
	'cookie2',
	'date',
	'dnt',
	'expect',
	'forwarded',
	'host',
	'keep-alive',
	'origin',
	'referer',
	'set-cookie',
	'te',
	'trailer',
	'transfer-encoding',
	'upgrade',
	'via',
	'x-http-method',
	'x-http-method-override',
	'x-method-override',
	'x-real-ip',
]
const FORBIDDEN_HEADER_PREFIXES = ['proxy-', 'sec-', 'x-forwarded-', 'x-fabrika-']

function withoutForbiddenHeaders(headers: Headers): Headers {
	for (const name of [...headers.keys()]) {
		if (FORBIDDEN_HEADERS.includes(name) || FORBIDDEN_HEADER_PREFIXES.some((prefix) => name.startsWith(prefix))) {
			headers.delete(name)
		}
	}
	return headers
}

/** The credentials a redirect to another origin drops. */
const CREDENTIAL_HEADERS = ['authorization', 'proxy-authorization', 'cookie']

/** The redirects a declared call follows when its `redirect` mode is `follow`: the Fetch standard's limit. */
const DECLARED_MAX_REDIRECTS = 20

/**
 * One request to a declared origin. Every hop is sent with `redirect: 'manual'`: the caller's `follow` is done here, and
 * each hop must be a declared origin too, so a partner's redirect carries neither the body nor a header elsewhere. A hop
 * to an origin the site declares a client certificate for presents it, and only that hop: a redirect to another origin
 * goes without it.
 */
async function declaredFetch(send: Fetch, running: EgressScope, input: string | URL | Request, init: RequestInit | undefined): Promise<Response> {
	const { site, entries, certificates } = running
	const request = new Request(input, init)
	// Read once, so that a 307 or a 308 sends it again.
	const body = request.body === null ? null : await request.arrayBuffer()
	return await follow(site, request, new Headers(request.headers), body, request.signal, DECLARED_MAX_REDIRECTS, {
		send: async (hop) => {
			if (!egressAdmits(entries, hop.url)) {
				throw new CapabilityRefusedError(
					'undeclared_egress',
					`${site} is redirected to ${hop.url.origin}, which it does not declare (egress: ['${hop.url.origin}'])`,
				)
			}
			const certificate = certificates.get(exactOrigin(hop.url))
			// The caller's other standard fields stay; the hop's own replace the request's.
			return await send(hop.url.href, {
				...init,
				method: hop.method,
				headers: certificate === undefined ? hop.headers : withoutHost(hop.headers),
				body: hop.body,
				redirect: 'manual',
				signal: hop.signal,
				...(certificate === undefined ? {} : clientCertificateInit(certificate, hop.url)),
			})
		},
		answer: (response, hop) => Promise.resolve(withRequestUrl(response, hop.url, hop.redirected)),
	})
}

/** `url`'s origin as an `egress` entry spells it: lower case, no default port, no trailing dot. */
function exactOrigin(url: URL): string {
	return `https://${normalizedHost(url.hostname)}${url.port === '' ? '' : `:${url.port}`}`
}

/** An IP literal, which TLS sends no server name for. */
const IP_LITERAL = /^(?:\[.*\]|[0-9.]+)$/

/**
 * The `init` fields of a hop that presents `certificate`: Bun's `tls` with the server's certificate checked against the
 * origin's own name (and the declared CA, when there is one), and no pooled connection, so a connection made with the
 * certificate never serves a request without it, nor one made without it a request that should present it.
 */
function clientCertificateInit(certificate: ClientCertificate, url: URL): Pick<HopInit, 'tls' | 'keepalive'> {
	const host = normalizedHost(url.hostname)
	return {
		keepalive: false,
		tls: {
			cert: certificate.cert,
			key: certificate.key,
			...(certificate.passphrase === undefined ? {} : { passphrase: certificate.passphrase }),
			...(certificate.ca === undefined ? {} : { ca: certificate.ca }),
			rejectUnauthorized: true,
			...(IP_LITERAL.test(host) ? {} : { serverName: host }),
		},
	}
}

/** `headers` without a `Host`: a hop that presents a client certificate names its origin, and no other virtual host there. */
function withoutHost(headers: Headers): Headers {
	const copy = new Headers(headers)
	copy.delete('host')
	return copy
}

/**
 * One request under public egress. Every hop is sent with `redirect: 'manual'`, so the runtime follows no redirect the
 * guard has not checked: the caller's `follow` is done here, at most `maxRedirects` hops, each host checked again;
 * `manual` hands the caller the redirect, whose next `fetch` passes the guard again; `error` refuses one. The request
 * is bounded in time and its answer's body in size.
 */
async function publicFetch(
	send: Fetch,
	site: string,
	rules: PublicEgressRules,
	input: string | URL | Request,
	init?: RequestInit,
): Promise<Response> {
	const request = new Request(input, init)
	// A timer the guard clears once the body is read, not `AbortSignal.timeout`: on workerd an uncleared timer keeps the
	// Durable Object awake until it fires.
	const deadline = new AbortController()
	const timer = setTimeout(() => deadline.abort(new DOMException('public egress request timed out', 'TimeoutError')), PUBLIC_EGRESS_LIMITS.timeoutMs)
	try {
		const signal = AbortSignal.any([request.signal, deadline.signal])
		// Read once, so that a 307 or a 308 sends it again.
		const body = request.body === null ? null : await untilAborted(signal, request.arrayBuffer())
		const headers = withoutForbiddenHeaders(new Headers(request.headers))
		return await follow(site, request, headers, body, signal, PUBLIC_EGRESS_LIMITS.maxRedirects, {
			send: async (hop) => {
				const address = await admit(site, rules, hop.url, signal)
				return await send(address === null ? hop.url.href : pinnedUrl(hop.url, address), {
					method: hop.method,
					headers: hopHeaders(hop.headers, hop.url, address),
					body: hop.body,
					redirect: 'manual',
					signal: hop.signal,
					// Bun decompresses natively and unbounded: the guard asks for `identity` and reads the bytes as they came.
					decompress: false,
					// Bun checks the certificate against `serverName`, not `Host`, and pools connections by address and port: a
					// pooled one was checked against another name's certificate.
					...(address === null ? {} : { keepalive: false, tls: { serverName: normalizedHost(hop.url.hostname) } }),
				})
			},
			answer: (response, hop, drop) =>
				bounded(site, response, hop.url, hop.redirected, signal).catch((error: unknown) => {
					drop(error)
					throw error
				}),
		})
	} finally {
		clearTimeout(timer)
	}
}

/** One hop of a request: where it goes and what it carries. */
interface Hop {
	readonly url: URL
	readonly method: string
	readonly headers: Headers
	readonly body: ArrayBuffer | null
	/** The request's signal, and the guard's own abort of a hop whose answer it drops. */
	readonly signal: AbortSignal
	/** Whether a redirect led here. */
	readonly redirected: boolean
}

/** How one kind of egress sends a hop, after checking it, and hands the caller the last answer. */
interface HopPolicy {
	send(hop: Hop): Promise<Response>
	answer(response: Response, hop: Hop, drop: (reason: unknown) => void): Promise<Response>
}

/** The hops of one request: a redirect is followed, handed back or refused by the request's mode, each hop sent by `policy`. */
async function follow(
	site: string,
	request: Request,
	headers: Headers,
	initialBody: ArrayBuffer | null,
	signal: AbortSignal,
	maxRedirects: number,
	policy: HopPolicy,
): Promise<Response> {
	const mode = request.redirect
	let url = new URL(request.url)
	let method = request.method
	let body = initialBody
	for (let hop = 0;; hop++) {
		// Cancelling a body leaves Bun downloading it into memory; only aborting the request closes the connection.
		const dropped = new AbortController()
		const current: Hop = { url, method, headers, body, signal: AbortSignal.any([signal, dropped.signal]), redirected: hop > 0 }
		const response = await policy.send(current)
		const location = REDIRECTS.has(response.status) ? response.headers.get('location') : null
		if (location === null || mode === 'manual') {
			return await policy.answer(response, current, (reason) => dropped.abort(reason))
		}
		dropped.abort()
		void response.body?.cancel().catch(() => undefined)
		if (mode === 'error') {
			throw new TypeError(`${site}: ${url.origin} redirects, and the request's redirect mode is 'error'`)
		}
		if (hop >= maxRedirects) {
			throw new TypeError(`${site}: more than ${maxRedirects} redirects, the last from ${url.origin}`)
		}
		const next = new URL(location, url)
		const toGet = (response.status === 303 && method !== 'GET' && method !== 'HEAD')
			|| ((response.status === 301 || response.status === 302) && method === 'POST')
		if (toGet) {
			method = 'GET'
			body = null
			for (const name of BODY_HEADERS) headers.delete(name)
		}
		if (next.origin !== url.origin) {
			for (const name of CREDENTIAL_HEADERS) headers.delete(name)
		}
		url = next
	}
}

/**
 * Refuses a hop public egress does not reach: by the URL, by the installation's hosts, by what its name resolves to.
 * Answers the checked address the hop must connect to, or `null` where the runtime resolves nothing (a Worker).
 */
async function admit(site: string, rules: PublicEgressRules, url: URL, signal: AbortSignal): Promise<string | null> {
	const refusal = publicEgressRefusal(url, rules.refusedHosts)
	if (refusal !== null) {
		throw new CapabilityRefusedError('refused_egress', `${site} calls ${url.origin}, which public egress refuses: ${refusal}`)
	}
	const resolve = rules.resolve
	if (resolve === null) {
		return null
	}
	const host = normalizedHost(url.hostname)
	const addresses = await untilAborted(signal, platformCall(() => resolve(host)))
	const internal = addresses.find((address) => !isPublicAddress(address))
	const address = addresses.find((candidate) => !candidate.includes(':')) ?? addresses[0]
	if (address === undefined || internal !== undefined) {
		throw new CapabilityRefusedError(
			'refused_egress',
			`${site} calls ${url.origin}, which public egress refuses: ${
				internal === undefined ? `${host} resolves to no address` : `${host} resolves to ${internal}, which is not a public address`
			}`,
		)
	}
	return address
}

/**
 * `url` with its host replaced by the checked `address`, so the runtime connects where the guard looked and never
 * resolves the name again (DNS rebinding). IPv4 first: a container without an IPv6 route still connects.
 */
function pinnedUrl(url: URL, address: string): string {
	const pinned = new URL(url.href)
	pinned.hostname = address.includes(':') ? `[${address}]` : address
	return pinned.href
}

/**
 * A hop's headers: for a pinned hop, `Host` names the checked host, which Bun sends; `follow` names it as the TLS
 * `serverName` too (`public-egress-pinning.test.ts` holds the pinned Bun release to both).
 */
function hopHeaders(headers: Headers, url: URL, address: string | null): Headers {
	const hop = new Headers(headers)
	hop.set('accept-encoding', 'identity')
	if (address !== null) hop.set('host', normalizedHost(url.hostname))
	return hop
}

/** The statuses from 200 up whose answer has no body (Fetch, "null body status"); `Response` refuses one with a body. */
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([204, 205, 304])

/**
 * `response` read whole before the caller sees it, at most `maxResponseBytes`, within the request's deadline, with the
 * URL and redirect flag of the request it answers. Bun buffers a body as it arrives whether or not anyone reads it, so
 * the guard reads it at once and cancels it at the cap. An encoded body is refused unread: the guard asked for
 * `identity`, and decoding it would grow it without a bound the guard controls.
 */
async function bounded(site: string, response: Response, url: URL, redirected: boolean, signal: AbortSignal): Promise<Response> {
	const encoding = response.headers.get('content-encoding')?.trim().toLowerCase() ?? ''
	if (encoding !== '' && encoding !== 'identity') {
		void response.body?.cancel().catch(() => undefined)
		throw new CapabilityRefusedError(
			'encoded_egress',
			`${site}: ${url.origin} answers with Content-Encoding ${encoding}, which public egress neither asks for nor decodes`,
		)
	}
	if (response.status < 200 || response.status > 599) {
		// Bun answers a status a `Response` cannot carry (600 and up); refusing it lets the caller abort the hop.
		throw new TypeError(`${site}: ${url.origin} answers status ${response.status}, which public egress does not read`)
	}
	const init = { status: response.status, statusText: response.statusText, headers: response.headers }
	const body = await readCapped(site, response, url, signal)
	return withRequestUrl(new Response(NULL_BODY_STATUSES.has(response.status) ? null : body, init), url, redirected)
}

/** The bytes of `response`'s body, refused past `maxResponseBytes` by its `Content-Length` or as they arrive. */
async function readCapped(site: string, response: Response, url: URL, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
	const max = PUBLIC_EGRESS_LIMITS.maxResponseBytes
	const tooLarge = () =>
		new CapabilityRefusedError(
			'oversized_egress',
			`${site}: ${url.origin} answers more than ${max} bytes, the most public egress reads of one response`,
		)
	if (response.body === null) {
		return new Uint8Array()
	}
	const declared = Number(response.headers.get('content-length') ?? '0')
	if (Number.isFinite(declared) && declared > max) {
		void response.body.cancel().catch(() => undefined)
		throw tooLarge()
	}
	const reader = response.body.getReader()
	const chunks: Uint8Array[] = []
	let seen = 0
	try {
		for (;;) {
			const read = await untilAborted(signal, reader.read())
			if (read.done) break
			seen += read.value.byteLength
			if (seen > max) throw tooLarge()
			chunks.push(read.value)
		}
	} catch (error) {
		void reader.cancel(error).catch(() => undefined)
		throw error
	}
	const bytes = new Uint8Array(seen)
	let offset = 0
	for (const chunk of chunks) {
		bytes.set(chunk, offset)
		offset += chunk.byteLength
	}
	return bytes
}

/**
 * `work`, or the signal's reason once it aborts, whichever comes first: a stage the runtime does not abort by the
 * signal (a resolver, a body read) still ends at the deadline. The work itself is left to settle unobserved.
 */
async function untilAborted<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
	signal.throwIfAborted()
	let abort = (): void => {}
	const aborted = new Promise<never>((_resolve, reject) => {
		abort = () => reject(signal.reason)
	})
	signal.addEventListener('abort', abort, { once: true })
	try {
		return await Promise.race([work, aborted])
	} finally {
		signal.removeEventListener('abort', abort)
	}
}

function withRequestUrl(response: Response, url: URL, redirected: boolean): Response {
	try {
		Object.defineProperties(response, { url: { value: url.href }, redirected: { value: redirected } })
	} catch {
		// A runtime whose responses refuse own properties keeps its own `url`; the body bound holds either way.
	}
	return response
}
