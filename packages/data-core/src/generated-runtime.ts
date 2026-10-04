import { uuidv7 } from '@fabrika/auth-core'
import {
	capabilitySchema,
	DATA_LIMITS,
	type DataCommand,
	type DataRequest,
	type DataResult,
	type JsonObject,
	jsonObjectSchema,
	type MutateCommand,
	type Query,
	stableIdSchema,
	type TransitionCommand,
} from '@fabrika/data-contract'
import { z } from 'zod'
import { normalizeDataError } from './authority-port.js'
import { type DataExecutor, readBoundedBody } from './data-http.js'
import { boundedJson, parseDataRequest, parseDataResult } from './invocation-schema.js'
import { fail } from './sql-seam.js'

export const INVOCATION_HEADER = 'X-Fabrika-Invocation'
export const generatedInvocationSchema = z.strictObject({
	id: stableIdSchema,
	capability: capabilitySchema,
	expiresAt: z.int().positive(),
})
const generatedActionSchema = z.strictObject({ id: stableIdSchema, input: jsonObjectSchema })
const generatedFrameSchema = z.strictObject({
	method: z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']),
	action: generatedActionSchema,
})
export type GeneratedInvocation = z.infer<typeof generatedInvocationSchema>

export interface GeneratedRuntimeInput {
	request: Request
	invocation: GeneratedInvocation
	action: { id: string; input: JsonObject }
	signal: AbortSignal
}
export interface GeneratedRuntime {
	invoke(input: GeneratedRuntimeInput): Promise<Response>
}
export interface GeneratedFetcher {
	fetch(request: Request): Promise<Response>
}

export class InvocationDeadline {
	readonly signal: AbortSignal
	private readonly controller = new AbortController()
	private readonly timer: ReturnType<typeof setTimeout>
	private readonly source: AbortSignal
	private readonly abort = () => this.controller.abort()

	constructor(source: AbortSignal, durationMs: number = DATA_LIMITS.invocationDurationMs) {
		if (!Number.isInteger(durationMs) || durationMs < 1 || durationMs > DATA_LIMITS.invocationDurationMs) fail('invalid_input')
		this.source = source
		this.signal = this.controller.signal
		this.timer = setTimeout(this.abort, durationMs)
		if (source.aborted) this.abort()
		else source.addEventListener('abort', this.abort, { once: true })
	}

	async run<T>(operation: () => Promise<T>): Promise<T> {
		if (this.signal.aborted) return fail('unavailable')
		let abort = () => {}
		const cancelled = new Promise<never>((_, reject) => {
			abort = () => reject(normalizeDataError(null))
			this.signal.addEventListener('abort', abort, { once: true })
		})
		try {
			const result = await Promise.race([operation(), cancelled])
			if (this.signal.aborted) return fail('unavailable')
			return result
		} finally {
			this.signal.removeEventListener('abort', abort)
		}
	}

	dispose(): void {
		clearTimeout(this.timer)
		this.source.removeEventListener('abort', this.abort)
	}
}

export function generatedRequest(request: Request, input: JsonObject, signal: AbortSignal): Request {
	const url = new URL(request.url)
	const readOnly = request.method === 'GET' || request.method === 'HEAD'
	return new Request(`https://generated.invalid${url.pathname}`, {
		method: request.method,
		headers: readOnly ? {} : { 'content-type': 'application/json; charset=utf-8' },
		body: readOnly ? null : boundedJson(input, DATA_LIMITS.maxRequestBytes),
		redirect: 'manual',
		signal,
	})
}

export function generatedResponseHeaders(headers: Headers): Headers {
	const result = new Headers(headers)
	const connection = result.get('connection')
	for (const name of connection?.split(',') ?? []) result.delete(name.trim())
	for (const name of Array.from(result.keys())) {
		if (
			name.startsWith('x-fabrika-') || name.startsWith('x-forwarded-') || name.startsWith('proxy-')
			|| ['authorization', 'cookie', 'set-cookie', 'connection', 'keep-alive', 'transfer-encoding', 'te', 'trailer', 'upgrade', 'content-length']
				.includes(name)
		) result.delete(name)
	}
	return result
}

export async function boundedGeneratedResponse(response: Response, deadline: InvocationDeadline, head = false): Promise<Response> {
	if (response.status === 101 || response.headers.has('upgrade')) return fail('unavailable')
	const bytes = await deadline.run(() => readBoundedBody(response.body, DATA_LIMITS.maxResponseBytes, deadline.signal))
	return new Response(head || [204, 205, 304].includes(response.status) ? null : bytes, {
		status: response.status,
		headers: generatedResponseHeaders(response.headers),
	})
}

export function createGeneratedRuntimeService(fetcher: GeneratedFetcher): GeneratedRuntime {
	return {
		async invoke(value) {
			try {
				const invocation = generatedInvocationSchema.parse(value.invocation)
				const action = generatedActionSchema.parse(value.action)
				const remaining = Math.min(DATA_LIMITS.invocationDurationMs, invocation.expiresAt * 1000 - Date.now())
				if (remaining < 1) return fail('forbidden')
				const deadline = new InvocationDeadline(value.signal, remaining)
				try {
					const request = new Request(generatedRequest(value.request, action.input, deadline.signal).url, {
						method: 'POST',
						headers: { 'content-type': 'application/json', [INVOCATION_HEADER]: JSON.stringify(invocation) },
						body: boundedJson({ method: value.request.method, action }, DATA_LIMITS.maxRequestBytes),
						redirect: 'manual',
						signal: deadline.signal,
					})
					const response = await deadline.run(() => fetcher.fetch(request))
					return await boundedGeneratedResponse(response, deadline, value.request.method === 'HEAD')
				} finally {
					deadline.dispose()
				}
			} catch (error) {
				throw normalizeDataError(error)
			}
		},
	}
}

/** Composition roots mount this only on the private generated service, never on a public route. */
export function createGeneratedRuntimeHandler(handler: GeneratedRuntime): GeneratedFetcher {
	return {
		async fetch(request) {
			const deadline = new InvocationDeadline(request.signal)
			try {
				if (request.method !== 'POST') return fail('invalid_input')
				const invocationValue: unknown = JSON.parse(request.headers.get(INVOCATION_HEADER) ?? '')
				const invocation = generatedInvocationSchema.parse(invocationValue)
				const bytes = await deadline.run(() => readBoundedBody(request.body, DATA_LIMITS.maxRequestBytes, deadline.signal))
				const frameValue: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
				const { method, action } = generatedFrameSchema.parse(frameValue)
				if (invocation.expiresAt * 1000 <= Date.now()) return fail('forbidden')
				const response = await deadline.run(() =>
					handler.invoke({
						request: generatedRequest(new Request(request.url, { method }), action.input, deadline.signal),
						invocation,
						action,
						signal: deadline.signal,
					})
				)
				return await boundedGeneratedResponse(response, deadline, method === 'HEAD')
			} catch {
				return new Response('{"code":"unavailable"}', { status: 503, headers: { 'content-type': 'application/json' } })
			} finally {
				deadline.dispose()
			}
		},
	}
}

export interface GeneratedDataTransport {
	execute(request: DataRequest): Promise<unknown>
}
export interface GeneratedDataClient {
	query(query: Query): Promise<Extract<DataResult, { type: 'query' }>>
	mutate(command: Omit<MutateCommand, 'type'>): Promise<Extract<DataResult, { type: 'mutation' }>>
	transition(command: Omit<TransitionCommand, 'type'>): Promise<Extract<DataResult, { type: 'mutation' }>>
}

export function createGeneratedDataClient(options: {
	invocationId: string
	capability: string
	transport: GeneratedDataTransport
}): GeneratedDataClient {
	if (!stableIdSchema.safeParse(options.invocationId).success) fail('invalid_input')
	const capability = capabilitySchema.parse(options.capability)
	const transport = options.transport
	async function execute(command: DataCommand): Promise<DataResult> {
		try {
			const request = parseDataRequest({ version: 1, requestId: uuidv7(), capability, command })
			return parseDataResult(await transport.execute(request))
		} catch (error) {
			throw normalizeDataError(error)
		}
	}
	return {
		async query(query) {
			const result = await execute({ type: 'query', query })
			return result.type === 'query' ? result : fail('unavailable')
		},
		async mutate(command) {
			const result = await execute({ ...command, type: 'mutate' })
			return result.type === 'mutation' ? result : fail('unavailable')
		},
		async transition(command) {
			const result = await execute({ ...command, type: 'transition' })
			return result.type === 'mutation' ? result : fail('unavailable')
		},
	}
}

/** Delegate for a separate native WorkerEntrypoint: this object has exactly one callable method. */
export function createGeneratedDataEntrypoint(service: DataExecutor): DataExecutor {
	return {
		async execute(value) {
			try {
				return parseDataResult(await service.execute(parseDataRequest(value)))
			} catch (error) {
				throw normalizeDataError(error)
			}
		},
	}
}
