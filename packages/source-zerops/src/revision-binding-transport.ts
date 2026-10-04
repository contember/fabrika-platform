import type { GitHubAppFetch } from '@fabrika/github-app'
import { createHash, timingSafeEqual } from 'node:crypto'
import { sourceAbortable } from './kernel-repository'
import { mutationObject } from './mutation-codecs'
import { SourceMutationError } from './mutation-store'
import {
	parseSourceRevisionEnrollmentInput,
	parseSourceRevisionEnrollmentReceipt,
	SOURCE_REVISION_ENROLL_MAX_BYTES,
	type SourceRevisionEnrollmentInput,
	type SourceRevisionEnrollmentPort,
	type SourceRevisionEnrollmentReceipt,
} from './revision-binding'

export const SOURCE_REVISION_ENROLL_PATH = '/private/revision-bindings/enroll'
const MAX_BYTES = SOURCE_REVISION_ENROLL_MAX_BYTES
const TIMEOUT_MS = 5000

function keyDigest(key: string): Buffer {
	if (key.length < 32 || key.length > 4096 || !/^[\x21-\x7e]+$/.test(key)) throw new Error('invalid private source provisioning key')
	return createHash('sha256').update(key).digest()
}

function timeout(value: number | undefined): number {
	const ms = value ?? TIMEOUT_MS
	if (!Number.isSafeInteger(ms) || ms <= 0 || ms > TIMEOUT_MS) throw new Error('invalid source provisioning deadline')
	return ms
}

async function readJson(body: ReadableStream<Uint8Array> | null, signal: AbortSignal): Promise<unknown> {
	const reader = body?.getReader()
	if (reader === undefined) throw new SourceMutationError('refused')
	const chunks: Uint8Array[] = []
	let size = 0
	const cancel = () => {
		void reader.cancel().catch(() => {})
	}
	signal.addEventListener('abort', cancel, { once: true })
	try {
		while (true) {
			const next = await sourceAbortable(reader.read(), signal)
			signal.throwIfAborted()
			if (next.done) break
			size += next.value.byteLength
			if (size > MAX_BYTES) {
				cancel()
				throw new SourceMutationError('refused')
			}
			chunks.push(next.value)
		}
		const bytes = new Uint8Array(size)
		let offset = 0
		for (const chunk of chunks) {
			bytes.set(chunk, offset)
			offset += chunk.byteLength
		}
		return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
	} finally {
		if (signal.aborted) cancel()
		signal.removeEventListener('abort', cancel)
		reader.releaseLock()
	}
}

function response(value: unknown, status = 200): Response {
	const body = JSON.stringify(value)
	if (new TextEncoder().encode(body).byteLength > MAX_BYTES) throw new SourceMutationError('unavailable')
	return new Response(body, { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })
}

/** Attach only at Source's private composition root, before the existing mutation-RPC authentication path. */
export function createSourceRevisionEnrollmentHandler(options: {
	readonly enrollment: SourceRevisionEnrollmentPort
	readonly provisioningKey: string
	readonly mutationRpcKey: string
	readonly timeoutMs?: number
}): (request: Request) => Promise<Response> {
	const expected = keyDigest(options.provisioningKey)
	if (timingSafeEqual(expected, keyDigest(options.mutationRpcKey))) throw new Error('source provisioning requires a separate private key')
	const deadlineMs = timeout(options.timeoutMs)
	return async request => {
		const url = new URL(request.url)
		if (url.pathname !== SOURCE_REVISION_ENROLL_PATH || url.search) return response({ error: { code: 'refused' } }, 404)
		const authorization = request.headers.get('authorization') ?? ''
		const presented = createHash('sha256').update(authorization.startsWith('Bearer ') ? authorization.slice(7) : '').digest()
		if (!timingSafeEqual(expected, presented)) return response({ error: { code: 'forbidden' } }, 401)
		if (request.method !== 'POST') return response({ error: { code: 'refused' } }, 405)
		if (request.headers.get('content-type')?.split(';')[0]?.trim() !== 'application/json') return response({ error: { code: 'refused' } }, 415)
		const signal = AbortSignal.any([request.signal, AbortSignal.timeout(deadlineMs)])
		try {
			let input: SourceRevisionEnrollmentInput
			try {
				input = parseSourceRevisionEnrollmentInput(await readJson(request.body, signal))
			} catch {
				throw new SourceMutationError(signal.aborted ? 'unavailable' : 'refused')
			}
			const receipt = parseSourceRevisionEnrollmentReceipt(await sourceAbortable(options.enrollment.enrollRevision(input), signal))
			signal.throwIfAborted()
			assertReceipt(input, receipt)
			return response(receipt)
		} catch (error) {
			const code = signal.aborted ? 'unavailable' : error instanceof SourceMutationError ? error.code : 'unavailable'
			return response({ error: { code } }, code === 'forbidden' ? 403 : code === 'conflict' ? 409 : code === 'refused' ? 400 : 503)
		}
	}
}

export function attachSourceRevisionEnrollment(
	source: { fetch(request: Request): Promise<Response> },
	options: Parameters<typeof createSourceRevisionEnrollmentHandler>[0],
): { fetch(request: Request): Promise<Response> } {
	const enroll = createSourceRevisionEnrollmentHandler(options)
	return {
		fetch: request => new URL(request.url).pathname === SOURCE_REVISION_ENROLL_PATH ? enroll(request) : source.fetch(request),
	}
}

function assertReceipt(input: SourceRevisionEnrollmentInput, receipt: SourceRevisionEnrollmentReceipt): void {
	const { version: _version, ceilingSha256: _ceiling, ...stored } = receipt
	if (JSON.stringify(stored) !== JSON.stringify(input)) throw new SourceMutationError('conflict')
}

/** Explicit private provisioning profile; ordinary Source mutation clients cannot enroll revisions. */
export class HttpSourceRevisionEnrollmentClient implements SourceRevisionEnrollmentPort {
	private readonly origin: string
	private readonly deadlineMs: number
	private readonly transport: GitHubAppFetch
	constructor(
		private readonly options: {
			readonly baseUrl: string
			readonly provisioningKey: string
			readonly fetch?: GitHubAppFetch
			readonly timeoutMs?: number
		},
	) {
		const url = new URL(options.baseUrl)
		if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
			throw new Error('invalid source provisioning URL')
		}
		keyDigest(options.provisioningKey)
		this.origin = url.origin
		this.deadlineMs = timeout(options.timeoutMs)
		this.transport = options.fetch ?? fetch
	}

	async enrollRevision(
		raw: SourceRevisionEnrollmentInput,
		caller: AbortSignal = new AbortController().signal,
	): Promise<SourceRevisionEnrollmentReceipt> {
		const signal = AbortSignal.any([caller, AbortSignal.timeout(this.deadlineMs)])
		try {
			const input = parseSourceRevisionEnrollmentInput(raw)
			signal.throwIfAborted()
			const result = await sourceAbortable(
				this.transport(`${this.origin}${SOURCE_REVISION_ENROLL_PATH}`, {
					method: 'POST',
					headers: { authorization: `Bearer ${this.options.provisioningKey}`, 'content-type': 'application/json' },
					body: JSON.stringify(input),
					redirect: 'manual',
					signal,
				}),
				signal,
			)
			if (result.status >= 300 && result.status < 400) {
				void result.body?.cancel().catch(() => {})
				throw new SourceMutationError('unavailable')
			}
			const value = await readJson(result.body, signal)
			if (!result.ok) {
				const envelope = mutationObject(value, ['error'])
				const error = mutationObject(Reflect.get(envelope, 'error'), ['code'])
				const code: unknown = Reflect.get(error, 'code')
				if (code === 'forbidden' || code === 'conflict' || code === 'refused' || code === 'unavailable') throw new SourceMutationError(code)
				throw new SourceMutationError('unavailable')
			}
			const receipt = parseSourceRevisionEnrollmentReceipt(value)
			assertReceipt(input, receipt)
			signal.throwIfAborted()
			return receipt
		} catch (error) {
			throw new SourceMutationError(signal.aborted ? 'unavailable' : error instanceof SourceMutationError ? error.code : 'unavailable')
		}
	}
}
