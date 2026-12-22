// The Kubernetes API over HTTPS (ADR-0101): the one transport every caller of the API server shares. One request under
// one deadline, to the server the pod's credentials name, with the bearer current at that moment, verified against the
// cluster's CA only, no redirect followed (a credentialed request: a 3xx is not ok), the answer read up to a bound and
// with the caller's schema. An error carries the `Status` object's reason, the HTTP status and whether a repeat may
// succeed, never the request, the answer's message or a token: the API server's messages quote the object they refuse.
//
// Every path is one `kubernetesPath` built from checked names, so a name can never add a segment, a query or an escape.
// Writes that converge an object on what Fabrika renders use server-side apply: a `PATCH` of the whole object as
// Fabrika wants it, under Fabrika's field manager, which creates it when absent and changes only the fields Fabrika
// owns.
//
// UNVERIFIED: the `Status` body's form, `Retry-After` on a throttled answer, the metadata-only answers, and server-side
// apply's content type and parameters follow the Kubernetes API reference, and so does a dry run judged as another
// account; none was checked against GKE's API server.

import type { z } from 'zod'
import type { ServiceAccountName } from './access'
import { KUBERNETES_NAME } from './names'
import type { KubernetesCredentials } from './service-account'

export const KUBERNETES_CALL_TIMEOUT_MS = 30_000
export const KUBERNETES_MAX_ANSWER_BYTES = 4 * 1024 * 1024
/** The field manager Fabrika's server-side applies write under. */
export const FABRIKA_FIELD_MANAGER = 'fabrika'

/** An API group: `''` for the core group, else a DNS name (`apps`, `networking.k8s.io`). */
const API_GROUP = /^(?:|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?){0,5})$/
/** An API version: `v1`, `v1beta1`. */
const API_VERSION = /^v[1-9][0-9]?(?:(?:alpha|beta)[1-9][0-9]?)?$/
/** A resource's plural name: `deployments`, `networkpolicies`, `httproutes`. */
const RESOURCE = /^[a-z][a-z0-9]{0,62}$/
/** A subresource Fabrika reads or writes. */
const SUBRESOURCES: ReadonlySet<string> = new Set(['status', 'scale'])
/** An operation's name, the caller's own label for a call: `Deployments.Apply`. */
const OPERATION = /^[A-Za-z][A-Za-z0-9.]{0,127}$/
/** A `Status` reason as Kubernetes writes one (`NotFound`, `AlreadyExists`, `Conflict`), and the only form repeated. */
const STATUS_REASON = /^[A-Z][A-Za-z]{0,63}$/
/** What a read of the metadata alone accepts, for one object and for a collection. */
const METADATA_ACCEPT = 'application/json;as=PartialObjectMetadata;g=meta.k8s.io;v=v1'
const METADATA_LIST_ACCEPT = 'application/json;as=PartialObjectMetadataList;g=meta.k8s.io;v=v1'
/** The query parameters a caller may send, by name. */
const QUERY_NAMES: ReadonlySet<string> = new Set(['labelSelector', 'fieldSelector', 'limit', 'continue', 'propagationPolicy', 'dryRun'])
const MAX_QUERY_VALUE = 1024
const RETRYABLE_STATUS: ReadonlySet<number> = new Set([408, 429, 500, 502, 503, 504])
/** The longest wait an answer's `Retry-After` is taken for. */
const MAX_RETRY_AFTER_MS = 10 * 60_000

/**
 * A failed call. `reason` is the `Status` object's reason (`NotFound`, `AlreadyExists`, `Conflict`, `Forbidden`,
 * `Invalid`), or the client's own: `invalid_operation` and `invalid_request` (refused before anything is sent),
 * `credentials` (the token, the CA or the server's address could not be read), `aborted` (the caller's signal),
 * `timeout`, `unreachable`, `redirect`, `answer_too_large`, `invalid_answer`, `unknown` (an error answer without a
 * reason of the expected form).
 *
 * `retryable` means a repeat may succeed, not that this attempt had no effect: after `timeout`, `unreachable` or a 5xx
 * a write may have taken effect, which is why a caller records a marker first (ADR-0044) or writes idempotently.
 */
export class KubernetesError extends Error {
	override readonly name = 'KubernetesError'
	constructor(
		readonly operation: string,
		readonly reason: string,
		readonly status: number,
		readonly retryable: boolean,
		/**
		 * Which check failed, for `invalid_request` and `invalid_answer`: field and check names only, never a value, so
		 * it may be shown and logged.
		 */
		readonly detail?: string,
		readonly retryAfterMs?: number,
	) {
		super(`Kubernetes ${operation} failed: ${reason}${status === 0 ? '' : ` (HTTP ${status})`}${detail === undefined ? '' : ` [${detail}]`}`)
	}
}

/** Whether `error` is the API server saying the object, or its namespace, does not exist. */
export function isNotFound(error: unknown): boolean {
	return error instanceof KubernetesError && error.status === 404
}

/** Whether `error` is a create refused because an object of that name exists. */
export function isAlreadyExists(error: unknown): boolean {
	return error instanceof KubernetesError && error.status === 409 && error.reason === 'AlreadyExists'
}

/** Whether `error` is a write refused because the object changed since it was read (`resourceVersion`). */
export function isConflict(error: unknown): boolean {
	return error instanceof KubernetesError && error.status === 409 && error.reason === 'Conflict'
}

/** An object, or a collection of them, as the API addresses it. */
export interface KubernetesAddress {
	/** `''` for the core group (`/api/v1`). */
	readonly group: string
	readonly version: string
	/** The plural resource name: `deployments`. */
	readonly resource: string
	/** Absent for a cluster-scoped resource (`namespaces`) or a list across namespaces. */
	readonly namespace?: string
	/** Absent for the collection. */
	readonly name?: string
	readonly subresource?: 'status' | 'scale'
}

/**
 * The path of `address`: `/api/v1/…` for the core group, `/apis/<group>/<version>/…` for another, then
 * `namespaces/<namespace>/`, the resource, its name and a subresource. Every part is checked against its form before it
 * is joined. Throws a plain `Error` naming the part, never its value.
 */
export function kubernetesPath(address: KubernetesAddress): string {
	if (!API_GROUP.test(address.group)) throw new Error('kubernetesPath: the API group is not a group name')
	if (!API_VERSION.test(address.version)) throw new Error('kubernetesPath: the API version is not a version')
	if (!RESOURCE.test(address.resource)) throw new Error('kubernetesPath: the resource is not a resource name')
	if (address.namespace !== undefined && !KUBERNETES_NAME.test(address.namespace)) throw new Error('kubernetesPath: the namespace is not a name')
	if (address.name !== undefined && !KUBERNETES_NAME.test(address.name)) throw new Error('kubernetesPath: the name is not a name')
	if (address.subresource !== undefined && (address.name === undefined || !SUBRESOURCES.has(address.subresource))) {
		throw new Error('kubernetesPath: a subresource is one of a named object')
	}
	const root = address.group === '' ? `/api/${address.version}` : `/apis/${address.group}/${address.version}`
	const scope = address.namespace === undefined ? '' : `/namespaces/${address.namespace}`
	const name = address.name === undefined ? '' : `/${address.name}`
	const subresource = address.subresource === undefined ? '' : `/${address.subresource}`
	return `${root}${scope}/${address.resource}${name}${subresource}`
}

/** Whether `body` carries the `metadata.resourceVersion` a `PUT` is conditional on. */
function hasResourceVersion(body: unknown): boolean {
	if (typeof body !== 'object' || body === null) return false
	const metadata: unknown = Reflect.get(body, 'metadata')
	if (typeof metadata !== 'object' || metadata === null) return false
	const version: unknown = Reflect.get(metadata, 'resourceVersion')
	return typeof version === 'string' && version !== ''
}

/**
 * One request. `GET` reads, `POST` creates (into the collection), `DELETE` removes, `PUT` replaces (only with the
 * `resourceVersion` the body carries, refused without one), `PATCH` is a server-side apply of `body` under Fabrika's field manager, which
 * takes over a field another manager set (`force`): Fabrika owns what it renders.
 */
export interface KubernetesRequest {
	readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
	readonly address: KubernetesAddress
	/** Further query parameters (`labelSelector`, `propagationPolicy`), from `QUERY_NAMES`, encoded by the client. */
	readonly query?: readonly (readonly [string, string])[]
	/** Sent as JSON. Required for `POST`, `PUT` and `PATCH`, refused for `GET`; a `DELETE` may carry delete options. */
	readonly body?: Readonly<Record<string, unknown>>
	/**
	 * For a `GET`: the server answers each object's `metadata` alone (`PartialObjectMetadata`), so a Secret's values never
	 * leave it and a list stays small. No other form is accepted, so a server that lacks it refuses the call.
	 */
	readonly metadataOnly?: true
	/**
	 * For a write: the server judges it as if this service account had sent it, by its rights and the admission policies,
	 * and stores nothing (`dryRun=All`). The caller needs the right to impersonate the account. The two go together, so
	 * the client never writes anything under another's name.
	 */
	readonly dryRunAs?: ServiceAccountName
}

/** What the API server answered. */
export interface KubernetesAnswer<T> {
	readonly status: number
	readonly value: T
}

/** A call of one operation; the answer is read with `answer`. */
export interface KubernetesClient {
	call<T>(operation: string, request: KubernetesRequest, answer: z.ZodType<T>, signal?: AbortSignal): Promise<KubernetesAnswer<T>>
}

/** How the client reaches the API server. */
export interface KubernetesClientOptions {
	readonly credentials: KubernetesCredentials
	readonly fetch?: (input: string, init: BunFetchRequestInit) => Promise<Response>
	/** The deadline of one call, its answer read included. */
	readonly timeoutMs?: number
	/** The largest answer read; a longer one is `answer_too_large`. */
	readonly maxAnswerBytes?: number
	/** The field manager of server-side applies; `FABRIKA_FIELD_MANAGER` by default. */
	readonly fieldManager?: string
}

/** `promise`, or a rejection once `signal` aborts, whichever comes first. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) return Promise.reject(signal.reason)
	return new Promise<T>((resolve, reject) => {
		const abort = (): void => reject(signal.reason)
		signal.addEventListener('abort', abort, { once: true })
		promise.then(
			(value) => {
				signal.removeEventListener('abort', abort)
				resolve(value)
			},
			(error: unknown) => {
				signal.removeEventListener('abort', abort)
				reject(error)
			},
		)
	})
}

/** The body, read as text up to `max` bytes; `null` past it, the rest of the stream cancelled. */
async function boundedText(response: Response, max: number): Promise<string | null> {
	if (response.body === null) return ''
	const reader = response.body.getReader()
	const chunks: Uint8Array[] = []
	let size = 0
	for (;;) {
		const { done, value } = await reader.read()
		if (done) break
		size += value.byteLength
		if (size > max) {
			await reader.cancel().catch(() => {})
			return null
		}
		chunks.push(value)
	}
	const joined = new Uint8Array(size)
	let offset = 0
	for (const chunk of chunks) {
		joined.set(chunk, offset)
		offset += chunk.byteLength
	}
	return new TextDecoder().decode(joined)
}

type Parsed = { readonly valid: true; readonly value: unknown } | { readonly valid: false }

function parsed(text: string): Parsed {
	try {
		const value: unknown = JSON.parse(text)
		return { valid: true, value }
	} catch {
		return { valid: false }
	}
}

/** The reason of an error answer's `Status` object, or `unknown`. */
function statusReason(body: unknown): string {
	if (typeof body !== 'object' || body === null) return 'unknown'
	const reason: unknown = Reflect.get(body, 'reason')
	return typeof reason === 'string' && STATUS_REASON.test(reason) ? reason : 'unknown'
}

/** The wait a `Retry-After` of whole seconds asks for, bounded; `undefined` for any other form. */
function retryAfter(header: string | null): number | undefined {
	if (header === null || !/^\d{1,6}$/.test(header)) return undefined
	return Math.min(Number(header) * 1000, MAX_RETRY_AFTER_MS)
}

/** A field path of a schema's refusal: its names and indices, any segment of another form shown as `?`. */
export function answerPath(path: readonly PropertyKey[]): string {
	const shown = path.map((segment) =>
		typeof segment === 'number' || (typeof segment === 'string' && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(segment)) ? String(segment) : '?'
	)
	return shown.length === 0 ? '(answer)' : shown.join('.')
}

/** A client of the API server the credentials name, sending each call with the token current at that moment. */
export function kubernetesClient(options: KubernetesClientOptions): KubernetesClient {
	const send = options.fetch ?? ((input: string, init: BunFetchRequestInit) => fetch(input, init))
	const fieldManager = options.fieldManager ?? FABRIKA_FIELD_MANAGER
	if (!KUBERNETES_NAME.test(fieldManager)) throw new Error('kubernetesClient: `fieldManager` is a name')
	return {
		async call<T>(operation: string, request: KubernetesRequest, answer: z.ZodType<T>, signal?: AbortSignal): Promise<KubernetesAnswer<T>> {
			if (!OPERATION.test(operation)) throw new KubernetesError('(operation)', 'invalid_operation', 0, false)
			const fail = (reason: string, status: number, again: boolean, detail?: string, wait?: number): KubernetesError =>
				new KubernetesError(operation, reason, status, again, detail, wait)
			if (signal?.aborted === true) throw fail('aborted', 0, false)
			let path: string
			try {
				path = kubernetesPath(request.address)
			} catch {
				throw fail('invalid_request', 0, false, 'address')
			}
			const query = new URLSearchParams()
			for (const [name, value] of request.query ?? []) {
				if (!QUERY_NAMES.has(name) || value.length > MAX_QUERY_VALUE) throw fail('invalid_request', 0, false, 'query')
				query.append(name, value)
			}
			const writes = request.method === 'POST' || request.method === 'PUT' || request.method === 'PATCH'
			if (writes !== (request.body !== undefined) && request.method !== 'DELETE') throw fail('invalid_request', 0, false, 'body')
			// A `PUT` without a `resourceVersion` is an unconditional overwrite on the server: refused here, so a write in
			// between is always a `Conflict` and never rests on each caller remembering the version.
			if (request.method === 'PUT' && !hasResourceVersion(request.body)) throw fail('invalid_request', 0, false, 'resourceVersion')
			if (request.metadataOnly === true && request.method !== 'GET') throw fail('invalid_request', 0, false, 'metadataOnly')
			const { dryRunAs } = request
			if (dryRunAs !== undefined) {
				if (!writes || query.has('dryRun') || !KUBERNETES_NAME.test(dryRunAs.namespace) || !KUBERNETES_NAME.test(dryRunAs.name)) {
					throw fail('invalid_request', 0, false, 'dryRunAs')
				}
				query.set('dryRun', 'All')
			}
			const metadataAccept = request.address.name === undefined ? METADATA_LIST_ACCEPT : METADATA_ACCEPT
			if (request.method === 'PATCH') {
				query.set('fieldManager', fieldManager)
				query.set('force', 'true')
			}
			// Serialized once: the body sent is the body the caller gave, whatever it changes meanwhile.
			let body: string | undefined
			try {
				body = request.body === undefined ? undefined : JSON.stringify(request.body)
			} catch {
				throw fail('invalid_request', 0, false, 'body')
			}
			const deadline = AbortSignal.timeout(options.timeoutMs ?? KUBERNETES_CALL_TIMEOUT_MS)
			const aborted = signal === undefined ? deadline : AbortSignal.any([signal, deadline])
			const interrupted = (status: number, otherwise: KubernetesError): KubernetesError => {
				if (signal?.aborted === true) return fail('aborted', status, false)
				if (deadline.aborted) return fail('timeout', status, true)
				return otherwise
			}
			let origin: string
			let token: string
			let ca: string
			try {
				origin = options.credentials.origin()
				;[token, ca] = await untilAborted(Promise.all([options.credentials.token(), options.credentials.ca()]), aborted)
			} catch {
				throw interrupted(0, fail('credentials', 0, true))
			}
			const search = query.size === 0 ? '' : `?${query.toString()}`
			// JSON is YAML, so an apply's body is the same JSON under the apply content type.
			const contentType = request.method === 'PATCH' ? 'application/apply-patch+yaml' : 'application/json'
			let response: Response
			try {
				response = await send(`${origin}${path}${search}`, {
					method: request.method,
					headers: {
						authorization: `Bearer ${token}`,
						accept: request.metadataOnly === true ? metadataAccept : 'application/json',
						...(body === undefined ? {} : { 'content-type': contentType }),
						...(dryRunAs === undefined ? {} : { 'impersonate-user': `system:serviceaccount:${dryRunAs.namespace}:${dryRunAs.name}` }),
					},
					...(body === undefined ? {} : { body }),
					redirect: 'manual',
					signal: aborted,
					// The credentials' CA, and no other: in a pod the cluster's own, so the system's roots never vouch there.
					tls: { ca },
				})
			} catch {
				throw interrupted(0, fail('unreachable', 0, true))
			}
			if (response.status >= 300 && response.status < 400) {
				await response.body?.cancel().catch(() => {})
				throw fail('redirect', response.status, false)
			}
			let text: string | null
			try {
				text = await boundedText(response, options.maxAnswerBytes ?? KUBERNETES_MAX_ANSWER_BYTES)
			} catch {
				throw interrupted(response.status, fail('unreachable', response.status, true))
			}
			if (text === null) throw fail('answer_too_large', response.status, false)
			if (!response.ok) {
				const errorBody = parsed(text)
				const reason = statusReason(errorBody.valid ? errorBody.value : undefined)
				throw fail(reason, response.status, RETRYABLE_STATUS.has(response.status), undefined, retryAfter(response.headers.get('retry-after')))
			}
			if (text === '') throw fail('invalid_answer', response.status, false, 'empty')
			const content = parsed(text)
			if (!content.valid) throw fail('invalid_answer', response.status, false, 'not JSON')
			const read = answer.safeParse(content.value)
			if (!read.success) {
				const fields = [...new Set(read.error.issues.map((issue) => answerPath(issue.path)))].slice(0, 5)
				throw fail('invalid_answer', response.status, false, `schema: ${fields.join(', ')}`)
			}
			return { status: response.status, value: read.data }
		},
	}
}
