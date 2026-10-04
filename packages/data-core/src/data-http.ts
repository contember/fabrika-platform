import { DATA_FAULT_HTTP_STATUS, DATA_LIMITS, type DataRequest, type DataResult } from '@fabrika/data-contract'
import { normalizeDataError } from './authority-port.js'
import { boundedJson, parseDataRequest, parseDataResult } from './invocation-schema.js'
import { fail } from './sql-seam.js'

export const DATA_HTTP_PATH = '/data'
const BODY_READ_TIMEOUT_MS = 5000
export interface DataExecutor {
	execute(request: DataRequest): Promise<DataResult>
}

export async function readBoundedBody(
	body: ReadableStream<Uint8Array> | null,
	maximum: number,
	signal?: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
	if (body === null) return new Uint8Array()
	const reader = body.getReader()
	const chunks: Uint8Array[] = []
	let length = 0
	const cancel = () => {
		void reader.cancel().catch(() => {})
	}
	signal?.addEventListener('abort', cancel, { once: true })
	try {
		if (signal?.aborted) return fail('unavailable')
		while (true) {
			const chunk = await reader.read()
			if (signal?.aborted) return fail('unavailable')
			if (chunk.done) break
			length += chunk.value.byteLength
			if (length > maximum) {
				void reader.cancel().catch(() => {})
				return fail('too_large')
			}
			chunks.push(chunk.value)
		}
	} finally {
		signal?.removeEventListener('abort', cancel)
		reader.releaseLock()
	}
	const result = new Uint8Array(length)
	let offset = 0
	for (const chunk of chunks) {
		result.set(chunk, offset)
		offset += chunk.byteLength
	}
	return result
}

function response(body: string, status: number): Response {
	return new Response(body, { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } })
}

export class DataHttp {
	constructor(private readonly service: DataExecutor) {}

	async fetch(request: Request): Promise<Response> {
		if (new URL(request.url).pathname !== DATA_HTTP_PATH) return response('{"code":"not_found"}', 404)
		if (request.method !== 'POST') return response('{"code":"invalid_input"}', 405)
		try {
			const bodyController = new AbortController()
			const bodyTimer = setTimeout(() => bodyController.abort(), BODY_READ_TIMEOUT_MS)
			let bytes: Uint8Array<ArrayBuffer>
			try {
				bytes = await readBoundedBody(request.body, DATA_LIMITS.maxRequestBytes, bodyController.signal)
			} finally {
				clearTimeout(bodyTimer)
			}
			let value: unknown
			try {
				value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
			} catch {
				return fail('invalid_input')
			}
			const controller = new AbortController()
			const timer = setTimeout(() => controller.abort(), DATA_LIMITS.invocationDurationMs)
			try {
				const timeout = new Promise<never>((_, reject) => {
					controller.signal.addEventListener('abort', () => reject(new Error('Data deadline')), { once: true })
				})
				const result = parseDataResult(await Promise.race([this.service.execute(parseDataRequest(value)), timeout]))
				return response(boundedJson(result, DATA_LIMITS.maxResponseBytes), 200)
			} finally {
				clearTimeout(timer)
			}
		} catch (error) {
			const normalized = normalizeDataError(error)
			return response(JSON.stringify({ code: normalized.code }), DATA_FAULT_HTTP_STATUS[normalized.code])
		}
	}
}

export function createDataHttp(service: DataExecutor): DataHttp {
	return new DataHttp(service)
}
