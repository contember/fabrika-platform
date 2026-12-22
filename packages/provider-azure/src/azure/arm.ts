// Azure Resource Manager over HTTPS (ADR-0096): the one transport every service client of the provider shares (Container
// Registry, Container Apps, PostgreSQL). One request to `management.azure.com` under one deadline, with the bearer current
// at that moment and the `api-version` its caller states, no redirect followed (a credentialed request: a 3xx is not
// ok), the answer read up to a bound and with the caller's schema. An error carries Resource Manager's error code, the
// HTTP status and the request id, never the request, the answer's message or a token: Azure's messages can quote the
// input.
//
// A long-running operation is not followed here. Resource Manager answers one with `201` or `202` and a status URL in a
// header; the provider reads the resource the operation changes instead, so the bearer goes to this origin only and a
// checkpoint holds a name, never a URL.
//
// UNVERIFIED: the error body's form (`{ "error": { "code" } }`), the request id headers and the retryable statuses
// follow Microsoft's published references; none was checked against a subscription.

import type { AzureTokenSource } from '@fabrika/platform-node/azure-identity'
import type { z } from 'zod'

/** Resource Manager's origin in the public cloud. */
export const ARM_ORIGIN = 'https://management.azure.com'
export const ARM_CALL_TIMEOUT_MS = 30_000
export const ARM_MAX_ANSWER_BYTES = 1024 * 1024

/** How a client reaches Resource Manager: its origin, its tokens, and the bounds of a call. */
export interface ArmClientOptions {
	/** `ARM_ORIGIN` by default; a sovereign cloud's or a test's otherwise. */
	readonly origin?: string
	readonly tokens: AzureTokenSource
	/** Send the bearer to an `http:` origin: a local emulator only. */
	readonly allowInsecureOrigin?: boolean
	readonly fetch?: (input: string, init: RequestInit) => Promise<Response>
	/** The deadline of one call, its answer read included. */
	readonly timeoutMs?: number
	/** The largest answer read; a longer one is `answer_too_large`. */
	readonly maxAnswerBytes?: number
}

/**
 * A failed call. `code` is Resource Manager's error code (`ResourceNotFound`), or the client's own: `invalid_operation`
 * and `invalid_request` (refused before anything is sent), `credentials` (the token source failed), `aborted` (the
 * caller's signal), `timeout`, `unreachable`, `redirect`, `answer_too_large`, `invalid_answer`, `unknown` (an error
 * answer without a code of the expected form).
 *
 * `retryable` means a repeat may succeed, not that this attempt had no effect: after `timeout`, `unreachable` or a 5xx
 * a submitting call (`scheduleRun`, a job's `start`) may have taken effect, which is why its caller records a marker
 * first (ADR-0044). `retryAfterMs` is the wait the answer asked for, when it named one.
 */
export class AzureError extends Error {
	override readonly name = 'AzureError'
	constructor(
		readonly operation: string,
		readonly code: string,
		readonly status: number,
		readonly requestId: string | null,
		readonly retryable: boolean,
		/**
		 * Which check of an answer failed, for `invalid_answer`: field names and check names only, never a value from the
		 * answer, so it may be shown and logged.
		 */
		readonly detail?: string,
		readonly retryAfterMs?: number,
	) {
		super(
			`Azure ${operation} failed: ${code}${status === 0 ? '' : ` (HTTP ${status})`}${requestId === null ? '' : `, request ${requestId}`}${
				detail === undefined ? '' : ` [${detail}]`
			}`,
		)
	}
}

/**
 * A token source's failure only its reader can mend (`installation/operator-tokens.ts`: sign in with `az login`). A
 * client passes it on as it is, and it is no `AzureError`, so nothing repeats the call. Its message says what to do and
 * holds no value.
 */
export class AzureSignInError extends Error {
	override readonly name = 'AzureSignInError'
}

/** A field path of a schema's refusal as a detail: its names and indices, any segment of another form shown as `?`. */
export function answerPath(path: readonly PropertyKey[]): string {
	const shown = path.map((
		segment,
	) => (typeof segment === 'number' || (typeof segment === 'string' && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(segment)) ? String(segment) : '?'))
	return shown.length === 0 ? '(answer)' : shown.join('.')
}

/** An error code as Resource Manager writes it, and the only form a client repeats. */
const ERROR_CODE = /^[A-Za-z][A-Za-z0-9_.]{0,127}$/
/** An operation's name, the client's own label for a call: `ContainerApps.CreateOrUpdate`. */
const OPERATION = /^[A-Za-z][A-Za-z0-9.]{0,127}$/
/** Azure's request id, repeated only in this form. */
const REQUEST_ID = /^[A-Za-z0-9-]{1,128}$/
/** A resource provider's API version: a date, or a date with `-preview`. */
const API_VERSION = /^\d{4}-\d{2}-\d{2}(?:-preview)?$/
/** A resource provider's namespace: `Microsoft.App`. */
const PROVIDER_NAMESPACE = /^[A-Za-z][A-Za-z0-9]{0,63}(?:\.[A-Za-z][A-Za-z0-9]{0,63}){1,3}$/
/**
 * One segment of a resource's path: a type (`containerApps`), a name or an action (`listBuildSourceUploadUrl`). A letter
 * or digit first, then letters, digits, `_`, `-` and `.`: never `/`, `?`, `#`, `%` or a segment of dots.
 */
const PATH_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/
/** A subscription's id. The codecs of what Control stores read this form too, so the two never drift apart. */
export const SUBSCRIPTION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
/**
 * A resource group's name: 1 to 90 letters, digits, `_`, `-` and `.`, a letter or digit first (Azure also takes
 * parentheses and a leading `_`, which this provider does not), and no period last. The one form of the package: the
 * codecs read it from here.
 */
export const RESOURCE_GROUP = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,88}[A-Za-z0-9_-])?$/
/** The most segments a path has after its provider's namespace. */
const MAX_PATH_SEGMENTS = 8
/** A query parameter's name (`$filter`, `$top`) and its value: printable, bounded; the client encodes both. */
const QUERY_NAME = /^\$?[A-Za-z][A-Za-z0-9-]{0,31}$/
const RETRYABLE_STATUS: ReadonlySet<number> = new Set([408, 429, 500, 502, 503, 504])
/** The longest wait an answer's `Retry-After` is taken for. */
const MAX_RETRY_AFTER_MS = 10 * 60_000

/** The resource group every path of one installation starts with. */
export interface ArmScope {
	readonly subscriptionId: string
	readonly resourceGroup: string
}

/**
 * The path of a resource, or of an action on one, under `scope` and `namespace`:
 * `/subscriptions/<id>/resourceGroups/<group>/providers/<namespace>/<segments…>`. Every part is checked against its form
 * before it is joined, so a name can never add a segment, a query or an escape. Throws a plain `Error` naming the part,
 * never its value.
 */
export function armResourcePath(scope: ArmScope, namespace: string, segments: readonly string[]): string {
	if (!SUBSCRIPTION_ID.test(scope.subscriptionId)) throw new Error('armResourcePath: the subscription id is not a UUID')
	if (!RESOURCE_GROUP.test(scope.resourceGroup)) throw new Error('armResourcePath: the resource group is not a name')
	if (!PROVIDER_NAMESPACE.test(namespace)) throw new Error('armResourcePath: the resource provider is not a namespace')
	if (segments.length === 0 || segments.length > MAX_PATH_SEGMENTS) throw new Error('armResourcePath: a path has one to eight segments')
	for (const [index, segment] of segments.entries()) {
		if (!PATH_SEGMENT.test(segment)) throw new Error(`armResourcePath: segment ${index} is not a name`)
	}
	return `/subscriptions/${scope.subscriptionId}/resourceGroups/${scope.resourceGroup}/providers/${namespace}/${segments.join('/')}`
}

const ARM_PATH = /^\/subscriptions\/([^/]{36})\/resourceGroups\/([^/]{1,90})\/providers\/([^/]{1,259})\/([^?#]{1,1200})$/

/**
 * Whether `path` is one `armResourcePath` builds, each part held to the same form: a subscription's id, a resource
 * group, one provider's namespace, and one to eight segments, none empty and none that starts with a dot.
 */
function isArmPath(path: string): boolean {
	const match = ARM_PATH.exec(path)
	if (match === null) return false
	const [, subscriptionId = '', resourceGroup = '', namespace = '', rest = ''] = match
	if (!SUBSCRIPTION_ID.test(subscriptionId) || !RESOURCE_GROUP.test(resourceGroup) || !PROVIDER_NAMESPACE.test(namespace)) return false
	const segments = rest.split('/')
	return segments.length <= MAX_PATH_SEGMENTS && segments.every((segment) => PATH_SEGMENT.test(segment))
}

/** One request: its method, the path `armResourcePath` built, its provider's API version, and a JSON body if it has one. */
export interface ArmRequest {
	readonly method: 'GET' | 'PUT' | 'POST' | 'PATCH' | 'DELETE'
	readonly path: string
	readonly apiVersion: string
	/** Further query parameters (`$filter`, `$top`), encoded by the client. */
	readonly query?: readonly (readonly [string, string])[]
	/** Sent as JSON. A `POST` without one sends no body. */
	readonly body?: Readonly<Record<string, unknown>>
}

/** What Resource Manager answered: the status tells a finished call (`200`, `204`) from an accepted one (`201`, `202`). */
export interface ArmAnswer<T> {
	readonly status: number
	readonly value: T
	readonly requestId: string | null
}

/** A call of one operation; the answer is read with `answer`. An empty answer is read as `{}`. */
export interface ArmClient {
	call<T>(operation: string, request: ArmRequest, answer: z.ZodType<T>, signal?: AbortSignal): Promise<ArmAnswer<T>>
}

/**
 * Whether `error` is Azure refusing a call for rate: the call was not processed. Unlike a timeout or a 5xx, after which
 * a call may have taken effect, a throttled submitting call certainly did not.
 */
export function isThrottled(error: unknown): boolean {
	return error instanceof AzureError && error.status === 429
}

/** Whether `error` is Resource Manager saying the resource, or one above it, does not exist. */
export function isNotFound(error: unknown): boolean {
	return error instanceof AzureError && error.status === 404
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

/** The parsed JSON of `text`, or `invalid` when it is none. */
function parsed(text: string): Parsed {
	try {
		const value: unknown = JSON.parse(text)
		return { valid: true, value }
	} catch {
		return { valid: false }
	}
}

/** The error code of an error answer: `error.code` of its body, or the top-level `code` some services write. */
function errorCode(body: unknown): string {
	if (typeof body !== 'object' || body === null) return 'unknown'
	const error: unknown = Reflect.get(body, 'error')
	const holder = typeof error === 'object' && error !== null ? error : body
	const code: unknown = Reflect.get(holder, 'code')
	return typeof code === 'string' && ERROR_CODE.test(code) ? code : 'unknown'
}

/** The wait a `Retry-After` of whole seconds asks for, bounded; `undefined` for any other form. */
function retryAfter(header: string | null): number | undefined {
	if (header === null || !/^\d{1,6}$/.test(header)) return undefined
	return Math.min(Number(header) * 1000, MAX_RETRY_AFTER_MS)
}

/** The origin a bearer may be sent to: `https:`, or `http:` when allowed, with nothing but a host and a port. */
function checkedOrigin(options: ArmClientOptions): string | null {
	const origin = options.origin ?? ARM_ORIGIN
	let url: URL
	try {
		url = new URL(origin)
	} catch {
		return null
	}
	if (url.origin !== origin) return null
	if (url.protocol !== 'https:' && !(url.protocol === 'http:' && options.allowInsecureOrigin === true)) return null
	return origin
}

/** A client of Resource Manager at `options.origin`, sending each call with the token current at that moment. */
export const armClient = (options: ArmClientOptions): ArmClient => azureJsonClient(options, isArmPath)

/**
 * The transport of a service of Azure's that speaks Resource Manager's form (`api-version`, `error.code`) at an origin of
 * its own (`key-vault.ts`): `options.origin` and a check of the paths that service's client builds. A path the check
 * refuses is never sent.
 */
export function azureJsonClient(options: ArmClientOptions, isPath: (path: string) => boolean): ArmClient {
	const send = options.fetch ?? ((input: string, init: RequestInit) => fetch(input, init))
	return {
		async call<T>(operation: string, request: ArmRequest, answer: z.ZodType<T>, signal?: AbortSignal): Promise<ArmAnswer<T>> {
			if (!OPERATION.test(operation)) throw new AzureError('(operation)', 'invalid_operation', 0, null, false)
			const fail = (code: string, status: number, requestId: string | null, again: boolean, detail?: string, wait?: number): AzureError =>
				new AzureError(operation, code, status, requestId, again, detail, wait)
			if (signal?.aborted === true) throw fail('aborted', 0, null, false)
			const origin = checkedOrigin(options)
			if (origin === null) throw fail('invalid_request', 0, null, false, 'origin')
			// The path is one its service's client built (`armResourcePath`); a path of another form never reaches the wire.
			if (!isPath(request.path)) throw fail('invalid_request', 0, null, false, 'path')
			if (!API_VERSION.test(request.apiVersion)) throw fail('invalid_request', 0, null, false, 'apiVersion')
			const query = new URLSearchParams({ 'api-version': request.apiVersion })
			for (const [name, value] of request.query ?? []) {
				if (!QUERY_NAME.test(name) || name === 'api-version' || value.length > 1024) throw fail('invalid_request', 0, null, false, 'query')
				query.append(name, value)
			}
			if (request.body !== undefined && (request.method === 'GET' || request.method === 'DELETE')) {
				throw fail('invalid_request', 0, null, false, 'body')
			}
			// Serialized once: the body sent is the body the caller gave, whatever it changes meanwhile. An input JSON cannot
			// write (a BigInt, a cycle) is the caller's mistake.
			let body: string | undefined
			try {
				body = request.body === undefined ? undefined : JSON.stringify(request.body)
			} catch {
				throw fail('invalid_request', 0, null, false, 'body')
			}
			const deadline = AbortSignal.timeout(options.timeoutMs ?? ARM_CALL_TIMEOUT_MS)
			const aborted = signal === undefined ? deadline : AbortSignal.any([signal, deadline])
			/** What a failure in flight was: the caller's abort, the deadline, or else `otherwise`. */
			const interrupted = (status: number, requestId: string | null, otherwise: AzureError): AzureError => {
				if (signal?.aborted === true) return fail('aborted', status, requestId, false)
				if (deadline.aborted) return fail('timeout', status, requestId, true)
				return otherwise
			}
			let token: string
			try {
				token = await untilAborted(options.tokens.token(), aborted)
			} catch (error) {
				if (error instanceof AzureSignInError) throw error
				throw interrupted(0, null, fail('credentials', 0, null, true))
			}
			let response: Response
			try {
				response = await send(`${origin}${request.path}?${query.toString()}`, {
					method: request.method,
					headers: {
						authorization: `Bearer ${token}`,
						accept: 'application/json',
						...(body === undefined ? {} : { 'content-type': 'application/json' }),
					},
					...(body === undefined ? {} : { body }),
					redirect: 'manual',
					signal: aborted,
				})
			} catch {
				throw interrupted(0, null, fail('unreachable', 0, null, true))
			}
			const id = response.headers.get('x-ms-request-id') ?? response.headers.get('x-ms-correlation-request-id')
			const requestId = id !== null && REQUEST_ID.test(id) ? id : null
			if (response.status >= 300 && response.status < 400) {
				await response.body?.cancel().catch(() => {})
				throw fail('redirect', response.status, requestId, false)
			}
			let text: string | null
			try {
				text = await boundedText(response, options.maxAnswerBytes ?? ARM_MAX_ANSWER_BYTES)
			} catch {
				throw interrupted(response.status, requestId, fail('unreachable', response.status, requestId, true))
			}
			if (text === null) throw fail('answer_too_large', response.status, requestId, false)
			if (!response.ok) {
				const errorBody = parsed(text)
				const code = errorCode(errorBody.valid ? errorBody.value : undefined)
				const wait = retryAfter(response.headers.get('retry-after'))
				throw fail(code, response.status, requestId, RETRYABLE_STATUS.has(response.status), undefined, wait)
			}
			// An empty answer is an empty object only where none is expected: an accepted or contentless status, or an action
			// or a deletion. An empty 200 to a read or a write is a cut-off answer, never a resource with nothing set.
			const contentless = response.status === 202 || response.status === 204 || request.method === 'POST' || request.method === 'DELETE'
			if (text === '' && !contentless) throw fail('invalid_answer', response.status, requestId, false, 'empty')
			const content: Parsed = text === '' ? { valid: true, value: {} } : parsed(text)
			if (!content.valid) throw fail('invalid_answer', response.status, requestId, false, 'not JSON')
			const read = answer.safeParse(content.value)
			// The fields the schema refused, by name: which one an answer lacked is what a live run has to tell.
			if (!read.success) {
				const fields = [...new Set(read.error.issues.map((issue) => answerPath(issue.path)))].slice(0, 5)
				throw fail('invalid_answer', response.status, requestId, false, `schema: ${fields.join(', ')}`)
			}
			return { status: response.status, value: read.data, requestId }
		},
	}
}
