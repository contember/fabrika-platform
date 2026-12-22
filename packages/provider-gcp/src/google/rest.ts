// Google's APIs over HTTPS (ADR-0101): the one transport every service client of the provider shares (Cloud Build,
// Artifact Registry, Cloud Storage, Cloud SQL, Certificate Manager). One request to one of the origins listed here, under one deadline, with
// the bearer current at that moment, no redirect followed (a credentialed request: a 3xx is not ok), the answer read up
// to a bound and with the caller's schema. An error carries Google's status or reason and the HTTP status, never the
// request, the answer's message or a token: Google's messages can quote the input.
//
// A long-running operation is not followed by a URL an answer names (`selfLink`, `targetLink`): a caller reads the
// operation or the resource by its name, so the bearer goes to these origins only and a checkpoint holds a name.
//
// UNVERIFIED: the services' roots, the two forms of an error body and the retryable statuses follow Google's published
// references; none was checked against a project.

import type { GoogleTokenSource } from '@fabrika/platform-node/google-identity'
import type { z } from 'zod'
import { boundedBytes, type ParsedJson, parsedJson, property } from './answer'

/** The services this provider calls, each with its origin and API version: the only places the bearer is sent. */
export const GOOGLE_SERVICES = {
	artifactRegistry: 'https://artifactregistry.googleapis.com/v1',
	certificateManager: 'https://certificatemanager.googleapis.com/v1',
	cloudBuild: 'https://cloudbuild.googleapis.com/v1',
	cloudSql: 'https://sqladmin.googleapis.com/v1',
	cloudStorage: 'https://storage.googleapis.com/storage/v1',
	cloudStorageUpload: 'https://storage.googleapis.com/upload/storage/v1',
	container: 'https://container.googleapis.com/v1',
	iam: 'https://iam.googleapis.com/v1',
	secretManager: 'https://secretmanager.googleapis.com/v1',
} as const
export type GoogleService = keyof typeof GOOGLE_SERVICES

export const GOOGLE_CALL_TIMEOUT_MS = 30_000
export const GOOGLE_MAX_ANSWER_BYTES = 1024 * 1024

export interface GoogleClientOptions {
	readonly tokens: GoogleTokenSource
	readonly fetch?: (input: string, init: RequestInit) => Promise<Response>
	/** The deadline of one call, its answer read included. */
	readonly timeoutMs?: number
	/** The largest answer read; a longer one is `answer_too_large`. */
	readonly maxAnswerBytes?: number
}

/**
 * A failed call. `code` is Google's status (`NOT_FOUND`), the reason of a service that writes none (`notFound`, Cloud
 * Storage and Cloud SQL), or the client's own: `invalid_operation` and `invalid_request` (refused before anything is
 * sent), `credentials` (the token source failed), `aborted` (the caller's signal), `timeout`, `unreachable`, `redirect`,
 * `answer_too_large`, `invalid_answer`, `unknown` (an error answer without a code of the expected form).
 *
 * `retryable` means a repeat may succeed, not that this attempt had no effect: after `timeout`, `unreachable` or a 5xx a
 * submitting call (`builds.create`) may have taken effect, which is why its caller records a marker first (ADR-0044).
 */
export class GoogleError extends Error {
	override readonly name = 'GoogleError'
	constructor(
		readonly operation: string,
		readonly code: string,
		readonly status: number,
		readonly retryable: boolean,
		/**
		 * Which check failed, for `invalid_request` and `invalid_answer`, or the reason an error answer adds to its status
		 * (`SERVICE_DISABLED`): names of a checked form only, never a value, so it may be shown and logged.
		 */
		readonly detail?: string,
		/** The wait the answer asked for, when it named one. */
		readonly retryAfterMs?: number,
	) {
		super(`Google ${operation} failed: ${code}${status === 0 ? '' : ` (HTTP ${status})`}${detail === undefined ? '' : ` [${detail}]`}`)
	}
}

/** An operation's name, the client's own label for a call: `CloudBuild.CreateBuild`. */
const OPERATION = /^[A-Za-z][A-Za-z0-9.]{0,127}$/
/**
 * One segment of a resource's path: a collection (`builds`) or a name. A letter or digit first, then letters, digits,
 * `_`, `-`, `.` and a service account's `@`: never `/`, `?`, `#`, `%`, `:` or a segment of dots.
 */
const PATH_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_.@-]{0,254}$/
const MAX_PATH_SEGMENTS = 12
/** A custom method, written after the path and a colon: `cancel`. */
const CUSTOM_METHOD = /^[a-z][A-Za-z]{0,63}$/
/** A query parameter's name, or a field of one (`options.requestedPolicyVersion`). No underscore, so `access_token` is never one. */
const QUERY_NAME = /^[a-z][A-Za-z]{0,31}(?:\.[a-z][A-Za-z]{0,31})?$/
/** `NOT_FOUND`, or an `ErrorInfo`'s reason (`SERVICE_DISABLED`). */
const STATUS_CODE = /^[A-Z][A-Z0-9_]{0,62}$/
/** The reason of the older error form: `notFound`. */
const LEGACY_REASON = /^[a-z][A-Za-z0-9]{0,63}$/
const ERROR_INFO = 'type.googleapis.com/google.rpc.ErrorInfo'
const RETRYABLE_STATUS: ReadonlySet<number> = new Set([408, 429, 500, 502, 503, 504])
/** The reasons of a refusal for rate that a service answers with a 403, in both error forms. */
const RATE_REASONS: ReadonlySet<string> = new Set(['RATE_LIMIT_EXCEEDED', 'rateLimitExceeded', 'userRateLimitExceeded'])
/** The longest wait an answer's `Retry-After` is taken for. */
const MAX_RETRY_AFTER_MS = 10 * 60_000
/** The longest wait an answer's `Retry-After` is followed for before a call is sent again. */
export const MAX_RETRY_WAIT_MS = 30_000

/** One request to `service`: its path in segments, which the client checks and joins, and a JSON body if it has one. */
export interface GoogleRequest {
	readonly method: 'GET' | 'PUT' | 'POST' | 'PATCH' | 'DELETE'
	readonly service: GoogleService
	/** `['projects', project, 'locations', region, 'builds', id]`. */
	readonly path: readonly string[]
	/**
	 * A Cloud Storage object's name, sent after `path` as one encoded segment: its slashes are part of the name. Each part
	 * between them has the form of a path segment.
	 */
	readonly objectName?: string
	/** The custom method on the resource (`cancel`), sent as `:cancel` after the path. */
	readonly customMethod?: string
	/** Query parameters, encoded by the client. */
	readonly query?: readonly (readonly [string, string])[]
	/** Sent as JSON. A `POST` without one sends no body. */
	readonly body?: Readonly<Record<string, unknown>>
	/** The bytes asked for, first and last included: of an object's content (`alt=media`), whose answer is no JSON. */
	readonly range?: { readonly first: number; readonly last: number }
}

/** A call of one operation; the answer is read with `answer`. A `204` is read as `{}`. */
export interface GoogleClient {
	call<T>(operation: string, request: GoogleRequest, answer: z.ZodType<T>, signal?: AbortSignal): Promise<T>
}

/** Whether `error` is Google refusing a call for rate: the call was not processed, unlike one that ended in a 5xx. */
export function isThrottled(error: unknown): boolean {
	return error instanceof GoogleError && isRateRefusal(error.status, error.code, error.detail)
}

/** A 429, or a 403 whose code or reason names a rate limit, whatever status the answer's body carries. */
function isRateRefusal(status: number, code: string, reason: string | undefined): boolean {
	return status === 429 || (status === 403 && (RATE_REASONS.has(code) || (reason !== undefined && RATE_REASONS.has(reason))))
}

/** Whether `error` is Google saying the resource, or one above it, does not exist. */
export function isNotFound(error: unknown): boolean {
	return error instanceof GoogleError && error.status === 404
}

/** `promise`, or a rejection once `signal` aborts, whichever comes first. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) return Promise.reject(signal.reason)
	return new Promise<T>((resolve, reject) => {
		const abort = (): void => reject(signal.reason)
		signal.addEventListener('abort', abort, { once: true })
		promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
	})
}

/** The URL of `request`, or the name of the part that is not of its form. */
function requestUrl(request: GoogleRequest): { readonly url: string } | { readonly refused: string } {
	const { path, objectName, customMethod } = request
	if (path.length === 0 || path.length > MAX_PATH_SEGMENTS || !path.every((segment) => PATH_SEGMENT.test(segment))) return { refused: 'path' }
	if (objectName !== undefined && !isObjectName(objectName)) return { refused: 'objectName' }
	if (customMethod !== undefined && !CUSTOM_METHOD.test(customMethod)) return { refused: 'customMethod' }
	const query = new URLSearchParams()
	for (const [name, value] of request.query ?? []) {
		if (!QUERY_NAME.test(name) || value.length > 2048) return { refused: 'query' }
		query.append(name, value)
	}
	const search = query.size === 0 ? '' : `?${query.toString()}`
	const resource = objectName === undefined ? path : [...path, encodeURIComponent(objectName)]
	return { url: `${GOOGLE_SERVICES[request.service]}/${resource.join('/')}${customMethod === undefined ? '' : `:${customMethod}`}${search}` }
}

/** Whether `name` is an object's name this provider writes: path segments joined by slashes, at most 1024 characters. */
export function isObjectName(name: string): boolean {
	return name.length <= 1024 && name.split('/').every((segment) => PATH_SEGMENT.test(segment))
}

/** The first entry of `list` that `read` finds a string of `form` in. */
function firstOf(list: unknown, form: RegExp, read: (entry: unknown) => unknown): string | undefined {
	if (!Array.isArray(list)) return undefined
	for (const entry of list) {
		const found = read(entry)
		if (typeof found === 'string' && form.test(found)) return found
	}
	return undefined
}

/**
 * What an error answer says, in names only: `error.status` with a reason, or the older form's `error.errors[].reason`
 * alone. An answer may carry both forms: the reason is then the one that names a rate limit, else its `ErrorInfo`'s.
 */
function errorOf(text: string): { readonly code: string; readonly reason?: string } {
	const body = parsedJson(text)
	const error = body.valid ? property(body.value, 'error') : undefined
	const status = property(error, 'status')
	const legacy = firstOf(property(error, 'errors'), LEGACY_REASON, (entry) => property(entry, 'reason'))
	if (typeof status !== 'string' || !STATUS_CODE.test(status)) return { code: legacy ?? 'unknown' }
	const info = firstOf(
		property(error, 'details'),
		STATUS_CODE,
		(entry) => (property(entry, '@type') === ERROR_INFO ? property(entry, 'reason') : undefined),
	)
	const reason = legacy !== undefined && RATE_REASONS.has(legacy) ? legacy : info ?? legacy
	return reason === undefined ? { code: status } : { code: status, reason }
}

/** The wait a `Retry-After` of whole seconds asks for, bounded; `undefined` for any other form. */
function retryAfter(header: string | null): number | undefined {
	return header !== null && /^\d{1,6}$/.test(header) ? Math.min(Number(header) * 1000, MAX_RETRY_AFTER_MS) : undefined
}

/** A field path of a schema's refusal: its names and indices, any segment of another form shown as `?`. */
function answerPath(path: readonly PropertyKey[]): string {
	const shown = path.map((segment) => (typeof segment === 'number' || /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(String(segment)) ? String(segment) : '?'))
	return shown.length === 0 ? '(answer)' : shown.join('.')
}

/** What an answer was: its status, its headers, and its body, `null` when it was longer than the bound. */
export interface GoogleAnswer {
	readonly status: number
	readonly headers: Headers
	readonly body: Uint8Array | null
}

/** The bounds of one call: its deadline joined with the caller's signal, and what a failure in flight then was. */
export interface CallBound {
	readonly signal: AbortSignal
	/** The caller's abort, the deadline, or else `code`. */
	interrupted(status: number, code: string): GoogleError
}

export function callBound(operation: string, timeoutMs: number, signal: AbortSignal | undefined): CallBound {
	const deadline = AbortSignal.timeout(timeoutMs)
	return {
		signal: signal === undefined ? deadline : AbortSignal.any([signal, deadline]),
		interrupted(status, code) {
			if (signal?.aborted === true) return new GoogleError(operation, 'aborted', status, false)
			return new GoogleError(operation, deadline.aborted ? 'timeout' : code, status, true)
		},
	}
}

/**
 * One request to `url`, its answer read up to `maxAnswerBytes`. No redirect is followed and no status is judged here:
 * Cloud Storage answers a stored chunk with a 308. The URL may be a credential (an upload session's), so no error
 * carries it.
 */
export async function sendOnce(
	options: Pick<GoogleClientOptions, 'fetch' | 'maxAnswerBytes'>,
	url: string,
	init: Pick<RequestInit, 'method' | 'headers' | 'body'>,
	bound: CallBound,
): Promise<GoogleAnswer> {
	const send = options.fetch ?? ((input: string, request: RequestInit) => fetch(input, request))
	let response: Response
	try {
		response = await send(url, { ...init, redirect: 'manual', signal: bound.signal })
	} catch {
		throw bound.interrupted(0, 'unreachable')
	}
	try {
		const body = await boundedBytes(response, options.maxAnswerBytes ?? GOOGLE_MAX_ANSWER_BYTES)
		return { status: response.status, headers: response.headers, body }
	} catch {
		throw bound.interrupted(response.status, 'unreachable')
	}
}

/** The error an answer that is not a success is: a redirect, or Google's own code and reason. */
export function refusal(operation: string, answer: GoogleAnswer): GoogleError {
	const { status } = answer
	if (status >= 300 && status < 400) return new GoogleError(operation, 'redirect', status, false)
	// An error page past the bound is still that status: a 503 stays retryable.
	const { code, reason } = errorOf(answer.body === null ? '' : new TextDecoder().decode(answer.body))
	const retryable = RETRYABLE_STATUS.has(status) || isRateRefusal(status, code, reason)
	return new GoogleError(operation, code, status, retryable, reason, retryAfter(answer.headers.get('retry-after')))
}

/** The success `answer`'s value under `schema`; `invalid_answer` names the fields it refused, never a value. */
export function readAnswer<T>(operation: string, answer: GoogleAnswer, schema: z.ZodType<T>): T {
	const { status, body } = answer
	const invalid = (detail: string): GoogleError => new GoogleError(operation, 'invalid_answer', status, false, detail)
	if (body === null) throw new GoogleError(operation, 'answer_too_large', status, false)
	const text = new TextDecoder().decode(body)
	// Google answers an empty message as `{}`; only a `204` has no body. Any other empty answer is a cut-off one, never a
	// resource with nothing set.
	if (text === '' && status !== 204) throw invalid('empty')
	const content: ParsedJson = text === '' ? { valid: true, value: {} } : parsedJson(text)
	if (!content.valid) throw invalid('not JSON')
	const read = schema.safeParse(content.value)
	if (read.success) return read.data
	// The fields the schema refused, by name: which one an answer lacked is what a live run has to tell.
	const fields = [...new Set(read.error.issues.map((issue) => answerPath(issue.path)))].slice(0, 5)
	throw invalid(`schema: ${fields.join(', ')}`)
}

/** The success answer to `request`, sent with the token current at that moment; anything else is a `GoogleError`. */
export async function googleAnswer(
	options: GoogleClientOptions,
	operation: string,
	request: GoogleRequest,
	signal?: AbortSignal,
): Promise<GoogleAnswer> {
	if (!OPERATION.test(operation)) throw new GoogleError('(operation)', 'invalid_operation', 0, false)
	const refused = (part: string): GoogleError => new GoogleError(operation, 'invalid_request', 0, false, part)
	if (signal?.aborted === true) throw new GoogleError(operation, 'aborted', 0, false)
	const target = requestUrl(request)
	if ('refused' in target) throw refused(target.refused)
	if (request.body !== undefined && (request.method === 'GET' || request.method === 'DELETE')) throw refused('body')
	const { range } = request
	if (
		range !== undefined
		&& !(request.method === 'GET' && Number.isSafeInteger(range.first) && Number.isSafeInteger(range.last) && range.first >= 0
			&& range.last >= range.first)
	) {
		throw refused('range')
	}
	// Serialized once, before the token is awaited: the body sent is the body the caller gave. An input JSON cannot write
	// (a BigInt, a cycle) is the caller's mistake.
	let body: string | undefined
	try {
		body = request.body === undefined ? undefined : JSON.stringify(request.body)
	} catch {
		throw refused('body')
	}
	const bound = callBound(operation, options.timeoutMs ?? GOOGLE_CALL_TIMEOUT_MS, signal)
	let token: string
	try {
		token = await untilAborted(options.tokens.token(), bound.signal)
	} catch {
		throw bound.interrupted(0, 'credentials')
	}
	const headers = {
		authorization: `Bearer ${token}`,
		// A range counts the bytes as they are stored, so they are asked for uncompressed.
		...(range === undefined ? { accept: 'application/json' } : { 'accept-encoding': 'identity', range: `bytes=${range.first}-${range.last}` }),
		...(body === undefined ? {} : { 'content-type': 'application/json' }),
	}
	const answer = await sendOnce(options, target.url, { method: request.method, headers, ...(body === undefined ? {} : { body }) }, bound)
	if (answer.status < 200 || answer.status >= 300) throw refusal(operation, answer)
	return answer
}

/** A client of `GOOGLE_SERVICES`, sending each call with the token current at that moment. */
export function googleClient(options: GoogleClientOptions): GoogleClient {
	return {
		async call(operation, request, answer, signal) {
			return readAnswer(operation, await googleAnswer(options, operation, request, signal), answer)
		},
	}
}
