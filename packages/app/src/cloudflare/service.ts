// The application's private service on Cloudflare (ADR-0097): `FabrikaService`, a Durable Object whose container runs
// the approved image with no internet and no environment, and `FabrikaServiceEgress`, the gate its declared egress is
// intercepted to. Both read the service from the contract the entry bundles, checked against the deployed digest. Plain
// code, so Bun and Lopata load it without `cloudflare:workers`.

import {
	canonicalArtifactDigest,
	FABRIKA_CONTRACT_DIGEST,
	FABRIKA_HOP_HEADERS,
	FABRIKA_PROXY_SECRET,
	parseServiceOrigin,
	PROXY_SECRET_HEADER,
	type ServiceOrigin,
	serviceOriginAdmits,
} from '@fabrika/auth-core'
import { timingSafeEqual } from 'node:crypto'
import { parseEncodedArtifact } from '../contract/artifact-schema.js'
import { readBoundedBytes } from '../implement/bounded.js'
import { proxySecretDigest } from '../implement/hop.js'
import type { ServiceBinding } from '../implement/services.js'
import { assertObjectJurisdiction, inJurisdiction } from './jurisdiction.js'
import { CLOUDFLARE_SERVICE_BINDING, CLOUDFLARE_SERVICE_EGRESS_ENTRYPOINT } from './names.js'

/** What the class needs of `ctx.container`; workerd's `Container` fits it. */
export interface ServiceContainer {
	readonly running: boolean
	start(options: { readonly enableInternet: boolean }): void
	getTcpPort(port: number): { fetch(request: Request): Promise<Response> }
	// Lopata's `ctx.container` has none of these three (and ignores `enableInternet`), so the class starts nothing there.
	interceptOutboundHttp?(target: string, gate: unknown): Promise<void>
	interceptOutboundHttps?(target: string, gate: unknown): Promise<void>
	setInactivityTimeout?(milliseconds: number): Promise<void>
	// Settles when the instance stops or its start fails; only then does workerd turn `running` back to false.
	monitor?(): Promise<void>
}

/**
 * What the class needs of its `DurableObjectState`: the container, `exports` (the `enable_ctx_exports` flag), and the
 * alarm that holds the object while its instance should run.
 */
export interface ServiceState {
	readonly container?: ServiceContainer
	readonly exports?: Readonly<Record<string, unknown>>
	readonly storage?: ServiceStorage
}

/** The object's storage the hold uses: its alarm, and the last call's time, which outlives a reconstructed object. */
export interface ServiceStorage {
	setAlarm(scheduledTime: number): Promise<void>
	get(key: string): Promise<unknown>
	put(key: string, value: number): Promise<void>
}

const LAST_CALL_KEY = 'fabrika:service:last-call'

/** The service a deployment runs, from its approved contract: its name, port and declared egress. */
export interface ServiceConfig {
	readonly name: string
	readonly port: number
	readonly egress: readonly ServiceOrigin[]
}

/** How long a call waits for a starting instance to accept a connection: past a cold start on a node without the image. */
export const SERVICE_START_MS = 30_000
/** The pause between two connection attempts while the instance starts. */
const SERVICE_RETRY_MS = 250
/** An idle instance stops after this; the next call starts it again. */
export const SERVICE_IDLE_MS = 10 * 60_000
/** How long one alarm holds the object before it arms the next: well inside an alarm handler's wall-time limit. */
export const SERVICE_HOLD_MS = 3 * 60_000
/** The largest request body the class buffers for a call, which it may send more than once while the instance starts. */
export const SERVICE_MAX_REQUEST_BYTES = 32 * 1024 * 1024
/**
 * The largest egress answer the gate reads whole to give it a length (one without `Content-Length`, or encoded). Every
 * request of the isolate shares its 128 MB, and egress is for API calls, so a few concurrent answers must fit.
 */
export const SERVICE_MAX_UNSIZED_ANSWER_BYTES = 4 * 1024 * 1024

/**
 * The service of `encoded` (the entry's bundled contract), or `null`: a contract without one, or one that is not the
 * deployed one (its digest differs from `FABRIKA_CONTRACT_DIGEST`). Every malformed egress origin drops the service.
 */
export function serviceConfig(encoded: string, env: Readonly<Record<string, unknown>>): ServiceConfig | null {
	const artifact = parseEncodedArtifact(JSON.parse(encoded))
	const expected = env[FABRIKA_CONTRACT_DIGEST]
	if (typeof expected !== 'string' || expected.trim() !== canonicalArtifactDigest(artifact)) {
		return null
	}
	const [entry] = Object.entries(artifact.services ?? {})
	if (entry === undefined) {
		return null
	}
	const [name, service] = entry
	const egress: ServiceOrigin[] = []
	for (const origin of service.egress) {
		const parsed = parseServiceOrigin(origin)
		if (!parsed.ok) return null
		egress.push(parsed.origin)
	}
	return Object.freeze({ name, port: service.port, egress: Object.freeze(egress) })
}

/** `FabrikaService` and `FabrikaServiceEgress` over the entry's bundled contract, which each parses once per isolate. */
export function serviceClasses(encoded: string): {
	readonly FabrikaService: new(state: ServiceState, env: Readonly<Record<string, unknown>>) => {
		fetch(request: Request): Promise<Response>
		alarm(): Promise<void>
	}
	readonly FabrikaServiceEgress: { fetch(request: Request, env: Readonly<Record<string, unknown>>): Promise<Response> }
} {
	let parsed: ServiceConfig | null | undefined
	const configOf = (env: Readonly<Record<string, unknown>>): ServiceConfig | null => {
		parsed ??= serviceConfig(encoded, env)
		return parsed
	}
	class FabrikaService {
		readonly #state: ServiceState
		readonly #env: Readonly<Record<string, unknown>>
		readonly #secret: Uint8Array | null
		#lastCall = 0
		#holding = false

		constructor(state: ServiceState, env: Readonly<Record<string, unknown>>) {
			assertObjectJurisdiction(env, state)
			this.#state = state
			this.#env = env
			const secret = env[FABRIKA_PROXY_SECRET]
			this.#secret = typeof secret === 'string' && secret !== '' ? proxySecretDigest(secret) : null
		}

		async fetch(request: Request): Promise<Response> {
			// Another Worker that binds the class learns nothing and starts nothing.
			const presented = request.headers.get(PROXY_SECRET_HEADER) ?? ''
			if (this.#secret === null || presented === '' || !timingSafeEqual(proxySecretDigest(presented), this.#secret)) {
				return new Response(null, { status: 404 })
			}
			const config = configOf(this.#env)
			if (config === null) {
				return new Response(null, { status: 404 })
			}
			const answer = await callService(this.#state, config, request)
			this.#lastCall = Date.now()
			await this.#hold(this.#lastCall)
			return answer
		}

		/**
		 * Holds the object, and with it the instance, until `SERVICE_IDLE_MS` after the last call. workerd stops the
		 * instance seconds after its object goes idle, whatever `setInactivityTimeout` says, so an object left alone
		 * between two calls a minute apart cold-starts every time, and a pool of one refuses the start meanwhile.
		 */
		async alarm(): Promise<void> {
			if (this.#lastCall === 0) {
				// A reconstructed object: the hold's deadline is the stored last call's.
				const stored = await this.#state.storage?.get(LAST_CALL_KEY).catch(() => undefined)
				if (typeof stored === 'number' && this.#lastCall === 0) this.#lastCall = stored
			}
			const left = this.#lastCall + SERVICE_IDLE_MS - Date.now()
			if (left <= 0 || this.#state.container?.running !== true) {
				this.#holding = false
				return
			}
			await new Promise((resolve) => setTimeout(resolve, Math.min(left, SERVICE_HOLD_MS)))
			try {
				await this.#state.storage?.setAlarm(Date.now())
			} catch {
				this.#holding = false
			}
		}

		async #hold(lastCall: number): Promise<void> {
			const storage = this.#state.storage
			if (storage === undefined) return
			try {
				await storage.put(LAST_CALL_KEY, lastCall)
				if (this.#holding) return
				this.#holding = true
				await storage.setAlarm(Date.now())
			} catch {
				// The answer stands; the next call tries to hold the object again.
				this.#holding = false
			}
		}
	}
	return {
		FabrikaService,
		FabrikaServiceEgress: {
			fetch: (request, env) => {
				const config = configOf(env)
				return config === null ? Promise.resolve(egressRefused()) : gateEgress(config.egress, request)
			},
		},
	}
}

/**
 * One call: the instance started with the options this class fixes, then the request rebuilt for the container without
 * the hop secret or any `X-Fabrika-*` header. Throws when the instance does not start or accept a connection in time, so
 * the caller's `ctx.services` answers `unavailable`.
 */
export async function callService(state: ServiceState, config: ServiceConfig, request: Request): Promise<Response> {
	const container = state.container
	if (container === undefined) {
		throw new Error('the object has no container')
	}
	const isolation = isolationOf(container, state.exports?.[CLOUDFLARE_SERVICE_EGRESS_ENTRYPOINT], config.egress)
	const body = request.method === 'GET' || request.method === 'HEAD' ? null : await boundedBody(request)
	const headers = new Headers(request.headers)
	for (const name of FABRIKA_HOP_HEADERS) headers.delete(name)
	const target = new URL(request.url)
	const url = `http://service${target.pathname}${target.search}`
	const deadline = Date.now() + SERVICE_START_MS
	for (;;) {
		try {
			await startedContainer(container, isolation)
			return await container.getTcpPort(config.port).fetch(new Request(url, { method: request.method, headers, body, redirect: 'manual' }))
		} catch {
			// Starting, or refused a start while the stopped instance is still released (a pool of one), or never will
			// (a full pool fails silently): retry until the deadline.
			if (Date.now() >= deadline) throw new Error('the service did not accept a connection in time')
			await new Promise((resolve) => setTimeout(resolve, SERVICE_RETRY_MS))
		}
	}
}

/** What starting an instance takes of the runtime, checked before the first attempt: a missing one never appears. */
interface Isolation {
	readonly http: NonNullable<ServiceContainer['interceptOutboundHttp']>
	readonly https: NonNullable<ServiceContainer['interceptOutboundHttps']>
	readonly idle: NonNullable<ServiceContainer['setInactivityTimeout']>
	readonly gate: unknown
	readonly egress: readonly ServiceOrigin[]
}

/**
 * The intercepts and the idle timeout, or a throw: a runtime without them (Lopata, whose `ctx.container` also ignores
 * `enableInternet`) starts nothing, and egress without the gate in `ctx.exports` starts nothing either.
 */
function isolationOf(container: ServiceContainer, gate: unknown, egress: readonly ServiceOrigin[]): Isolation {
	const { interceptOutboundHttp: http, interceptOutboundHttps: https, setInactivityTimeout: idle } = container
	if (http === undefined || https === undefined || idle === undefined) {
		throw new Error('the runtime cannot start the service without network')
	}
	if (egress.length > 0 && gate === undefined) {
		throw new Error('ctx.exports has no egress gate')
	}
	return { http, https, idle, gate, egress }
}

/** Each container's start under way: concurrent calls to a stopped instance wait for one start instead of racing it. */
const starting = new WeakMap<ServiceContainer, Promise<void>>()

/** The containers whose instance a `monitor()` watches, so that its stop reads as not running. */
const watched = new WeakSet<ServiceContainer>()

/**
 * Watches the running instance once. An object built while its instance already runs (after a redeploy or an eviction)
 * did not start it, and without the watch a later stop would leave `running` true and every call refused.
 */
function watch(container: ServiceContainer): void {
	if (container.monitor === undefined || watched.has(container)) return
	watched.add(container)
	container.monitor().catch(() => undefined).finally(() => watched.delete(container))
}

async function startedContainer(container: ServiceContainer, isolation: Isolation): Promise<void> {
	const pending = starting.get(container)
	if (pending !== undefined) {
		await pending
	} else if (container.running) {
		watch(container)
	} else {
		const start = startIsolated(container, isolation)
		starting.set(container, start)
		try {
			await start
		} finally {
			starting.delete(container)
		}
	}
}

/** Starts the instance with no internet, each declared origin intercepted to the gate first. */
async function startIsolated(container: ServiceContainer, { http, https, idle, gate, egress }: Isolation): Promise<void> {
	for (const origin of egress) {
		// A non-default port is part of the target; without it HTTPS is intercepted on 443 and HTTP on 80 only.
		const target = origin.port === '' ? origin.host : `${origin.host}:${origin.port}`
		await Reflect.apply(origin.protocol === 'https:' ? https : http, container, [target, gate])
	}
	container.start({ enableInternet: false })
	// A start the pool refused settles the watch too, so the next attempt starts it again.
	watch(container)
	await Reflect.apply(idle, container, [SERVICE_IDLE_MS])
}

async function boundedBody(request: Request): Promise<ArrayBuffer> {
	const declared = Number(request.headers.get('content-length') ?? '0')
	if (declared > SERVICE_MAX_REQUEST_BYTES) {
		throw new Error('the request body is larger than a service call carries')
	}
	const body = await request.arrayBuffer()
	if (body.byteLength > SERVICE_MAX_REQUEST_BYTES) {
		throw new Error('the request body is larger than a service call carries')
	}
	return body
}

/**
 * The egress gate: forwards a request the container sent only when its scheme, host and port are a declared origin, read
 * from the request itself (its `Host`), not from the server name the intercept matched; never follows a redirect.
 */
export async function gateEgress(origins: readonly ServiceOrigin[], request: Request): Promise<Response> {
	const url = new URL(request.url)
	if (!serviceOriginAdmits(origins, url)) {
		return egressRefused()
	}
	const answer = await fetch(new Request(url, { method: request.method, headers: request.headers, body: request.body, redirect: 'manual' }))
	return await sizedAnswer(answer)
}

/** The `Content-Encoding` values workerd decodes as a Worker reads a body, matched exactly as it matches them (`br` from `brotli_content_encoding`, on by date). */
const DECODED_ENCODINGS = new Set(['gzip', 'br'])

/**
 * The answer with a length the container's client can frame: live, a chunked answer through the intercept reached the
 * image's HTTP client as an empty body. One that declares its length goes back unread, so the runtime passes its bytes
 * and length through, encoded or not. One without is read whole within `SERVICE_MAX_UNSIZED_ANSWER_BYTES` (else 502)
 * and sent with its length; a body the runtime decoded loses its encoding header, any other keeps it.
 */
export async function sizedAnswer(answer: Response): Promise<Response> {
	if (answer.body === null || answer.headers.has('content-length')) {
		return answer
	}
	const encoding = answer.headers.get('content-encoding')
	const decoded = encoding !== null && DECODED_ENCODINGS.has(encoding)
	if (decoded && answer.status === 206) {
		// Its range counts encoded bytes, which the read would not return.
		return answer
	}
	const body = await readBoundedBytes(answer.body, { maxBytes: SERVICE_MAX_UNSIZED_ANSWER_BYTES })
	if (body === null) {
		return new Response('egress answer too large: without a length an answer is read whole, and this one is over the bound\n', { status: 502 })
	}
	const headers = new Headers(answer.headers)
	if (decoded) {
		// Kept, the header would make the runtime encode the body again, without a length.
		headers.delete('content-encoding')
	}
	headers.delete('transfer-encoding')
	headers.set('content-length', String(body.byteLength))
	return new Response(body, { status: answer.status, statusText: answer.statusText, headers })
}

function egressRefused(): Response {
	return new Response('egress refused: not a declared origin of this service\n', { status: 403 })
}

/**
 * `BootOptions.services` on Cloudflare: one of the service's `instances` named instances of `FABRIKA_SERVICE`, picked
 * at random per call (a call is stateless), with the hop secret the class checks. Absent without the binding.
 */
export function bindingServices(env: Readonly<Record<string, unknown>>): ServiceBinding | undefined {
	const binding = env[CLOUDFLARE_SERVICE_BINDING]
	const namespace = binding === undefined ? undefined : inJurisdiction(env, binding, CLOUDFLARE_SERVICE_BINDING)
	const secret = env[FABRIKA_PROXY_SECRET]
	const idFromName: unknown = typeof namespace === 'object' && namespace !== null ? Reflect.get(namespace, 'idFromName') : undefined
	const get: unknown = typeof namespace === 'object' && namespace !== null ? Reflect.get(namespace, 'get') : undefined
	if (typeof idFromName !== 'function' || typeof get !== 'function' || typeof secret !== 'string' || secret === '') {
		return undefined
	}
	return async (service, instances, request, signal) => {
		const instance = `${service}-${Math.floor(Math.random() * Math.max(1, instances))}`
		const stub: unknown = Reflect.apply(get, namespace, [Reflect.apply(idFromName, namespace, [instance])])
		const fetchOf: unknown = typeof stub === 'object' && stub !== null ? Reflect.get(stub, 'fetch') : undefined
		if (typeof fetchOf !== 'function') {
			throw new Error('the service binding gave no stub')
		}
		const headers = new Headers(request.headers)
		for (const name of FABRIKA_HOP_HEADERS) headers.delete(name)
		headers.set(PROXY_SECRET_HEADER, secret)
		// The hop carries the secret, so a redirect the service answers is its answer, never followed.
		const answer: unknown = await Reflect.apply(fetchOf, stub, [new Request(request, { headers, signal, redirect: 'manual' })])
		if (!(answer instanceof Response)) {
			throw new Error('the service binding answered something that is not a Response')
		}
		return answer
	}
}
