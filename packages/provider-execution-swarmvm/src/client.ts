import { z } from 'zod'
import { decodeBase64, joinBytes } from './encoding'
import { normalizeSwarmError, SwarmError } from './errors'
import {
	acquiredContainerSchema,
	type AcquireRequest,
	acquireSchema,
	containerSchema,
	errorSchema,
	type ExecRequest,
	execSchema,
	poolSchema,
	refusalReasonSchema,
	streamLineSchema,
	type TerminalReason,
	terminalReasonSchema,
} from './schemas'

const configSchema = z.strictObject({
	baseOrigin: z.string().refine((value) => {
		try {
			const url = new URL(value)
			return (url.protocol === 'https:' || url.protocol === 'http:') && value === url.origin
		} catch {
			return false
		}
	}),
	apiToken: z.string().min(1).regex(/^[\x21-\x7e]+$/),
	deadlineMs: z.number().int().min(1).max(600000).default(600000),
	maxBodyBytes: z.number().int().min(1).max(67108864).default(8388608),
	maxLineBytes: z.number().int().min(1).max(1048576).default(262144),
})

export interface SwarmClientOptions {
	baseOrigin: string
	apiToken: string
	deadlineMs?: number
	maxBodyBytes?: number
	maxLineBytes?: number
	fetch: (url: string, options: RequestInit) => Promise<Response>
}

export interface ExecResult {
	state: 'exited' | 'abnormal' | 'unknown'
	exitCode: number | null
	reason: TerminalReason | null
	stdout: Uint8Array
	stderr: Uint8Array
	notes: Uint8Array
}

function parse<T>(schema: z.ZodType<T>, value: unknown, category: 'invalid-input' | 'protocol'): T {
	const result = schema.safeParse(value)
	if (!result.success) throw new SwarmError(category)
	return result.data
}

function json(text: string): unknown {
	try {
		return JSON.parse(text)
	} catch {
		throw new SwarmError('protocol')
	}
}

function text(bytes: Uint8Array): string {
	try {
		return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
	} catch {
		throw new SwarmError('protocol')
	}
}

export class SwarmClient {
	readonly #config: z.infer<typeof configSchema>
	readonly #fetch: SwarmClientOptions['fetch']
	constructor(options: SwarmClientOptions) {
		const { fetch, ...config } = options
		this.#config = parse(configSchema, config, 'invalid-input')
		this.#fetch = fetch
	}

	async acquire(input: AcquireRequest, signal?: AbortSignal) {
		return this.#json('/container/acquire', 'POST', acquiredContainerSchema, undefined, parse(acquireSchema, input, 'invalid-input'), signal)
	}
	async get(id: string, signal?: AbortSignal) {
		return this.#json(this.#path(id), 'GET', containerSchema, undefined, undefined, signal)
	}
	async list(signal?: AbortSignal) {
		return this.#json('/container', 'GET', z.array(containerSchema), undefined, undefined, signal)
	}
	async pool(signal?: AbortSignal) {
		return this.#json('/pool', 'GET', poolSchema, undefined, undefined, signal)
	}
	async renew(id: string, lease: string, signal?: AbortSignal) {
		return this.#json(`${this.#path(id)}/renew`, 'POST', containerSchema, lease, undefined, signal)
	}
	async release(id: string, lease: string, signal?: AbortSignal) {
		return this.#json(`${this.#path(id)}/release?reset=true`, 'POST', containerSchema, lease, undefined, signal)
	}
	async stop(id: string, lease: string, signal?: AbortSignal) {
		return this.#json(`${this.#path(id)}/stop`, 'POST', containerSchema, lease, undefined, signal)
	}
	async delete(id: string, lease: string, signal?: AbortSignal): Promise<'confirmed' | 'unknown'> {
		return this.#request(`${this.#path(id)}?wait=true`, 'DELETE', lease, undefined, signal, async (response, requestSignal) => {
			await this.#bytes(response, requestSignal)
			return response.status === 200 ? 'confirmed' : 'unknown'
		}, [200, 202])
	}

	async exec(id: string, lease: string, input: ExecRequest, options: { signal?: AbortSignal; output?: 'utf8' | 'binary' } = {}): Promise<ExecResult> {
		const request = parse(execSchema, input, 'invalid-input')
		return this.#request(`${this.#path(id)}/exec`, 'POST', lease, request, options.signal, async (response, requestSignal) => {
			const reader = response.body?.getReader()
			if (!reader) throw new SwarmError('protocol')
			const cancel = () => {
				void reader.cancel().catch(() => {})
			}
			requestSignal.addEventListener('abort', cancel, { once: true })
			const stdout: Uint8Array[] = []
			const stderr: Uint8Array[] = []
			const notes: Uint8Array[] = []
			let terminal: { state: 'exited' | 'abnormal'; exitCode: number | null; reason: TerminalReason | null } | null = null
			let pending = new Uint8Array(0)
			let total = 0
			try {
				while (true) {
					const chunk = await reader.read()
					if (chunk.done) break
					total += chunk.value.byteLength
					if (total > this.#config.maxBodyBytes) throw new SwarmError('body-limit')
					let start = 0
					for (let i = 0; i < chunk.value.length; i++) {
						if (chunk.value[i] !== 10) continue
						const lineBytes = joinBytes([pending, chunk.value.subarray(start, i)])
						if (lineBytes.length > this.#config.maxLineBytes) throw new SwarmError('body-limit')
						if (terminal !== null) throw new SwarmError('protocol')
						const line = parse(streamLineSchema, json(text(lineBytes)), 'protocol')
						if (line.type === 'stdout' || line.type === 'stderr' || line.type === 'note') {
							const bytes = decodeBase64(line.data)
							if (line.type === 'stdout') stdout.push(bytes)
							else if (line.type === 'stderr') stderr.push(bytes)
							else notes.push(bytes)
						} else {
							const reason = terminalReasonSchema.safeParse(line.reason)
							terminal = {
								state: line.type === 'exit' && line.exitCode >= 0 && line.reason === undefined ? 'exited' : 'abnormal',
								exitCode: line.type === 'exit' ? line.exitCode : null,
								reason: line.reason === undefined ? null : reason.success ? reason.data : 'unknown',
							}
						}
						pending = new Uint8Array(0)
						start = i + 1
					}
					pending = joinBytes([pending, chunk.value.subarray(start)])
					if (pending.length > this.#config.maxLineBytes) throw new SwarmError('body-limit')
				}
			} finally {
				requestSignal.removeEventListener('abort', cancel)
				cancel()
				reader.releaseLock()
			}
			const result: ExecResult = {
				...(pending.length === 0 && terminal !== null ? terminal : { state: 'unknown', exitCode: null, reason: null }),
				stdout: joinBytes(stdout),
				stderr: joinBytes(stderr),
				notes: joinBytes(notes),
			}
			if (options.output !== 'binary') {
				text(result.stdout)
				text(result.stderr)
				text(result.notes)
			}
			return result
		})
	}

	#path(id: string): string {
		const parsed = parse(z.string().min(1).max(512).refine((value) => value !== '.' && value !== '..'), id, 'invalid-input')
		return `/container/${encodeURIComponent(parsed)}`
	}
	#json<T>(path: string, method: string, schema: z.ZodType<T>, lease?: string, body?: unknown, signal?: AbortSignal): Promise<T> {
		return this.#request(
			path,
			method,
			lease,
			body,
			signal,
			async (response, requestSignal) => parse(schema, json(text(await this.#bytes(response, requestSignal))), 'protocol'),
		)
	}
	async #bytes(response: Response, signal: AbortSignal): Promise<Uint8Array> {
		const reader = response.body?.getReader()
		if (!reader) return new Uint8Array(0)
		const cancel = () => {
			void reader.cancel().catch(() => {})
		}
		signal.addEventListener('abort', cancel, { once: true })
		const chunks: Uint8Array[] = []
		let size = 0
		try {
			while (true) {
				const chunk = await reader.read()
				if (chunk.done) break
				size += chunk.value.byteLength
				if (size > this.#config.maxBodyBytes) throw new SwarmError('body-limit')
				chunks.push(chunk.value)
			}
			return joinBytes(chunks)
		} finally {
			signal.removeEventListener('abort', cancel)
			cancel()
			reader.releaseLock()
		}
	}
	async #request<T>(
		path: string,
		method: string,
		lease: string | undefined,
		body: unknown,
		signal: AbortSignal | undefined,
		consume: (response: Response, signal: AbortSignal) => Promise<T>,
		statuses = [200],
	): Promise<T> {
		if (signal?.aborted) throw new SwarmError('aborted')
		const controller = new AbortController()
		const deadline = performance.now() + this.#config.deadlineMs
		let timeout: ReturnType<typeof setTimeout> | undefined
		let abort = () => {}
		const interrupted = new Promise<never>((_resolve, reject) => {
			abort = () => {
				controller.abort()
				reject(new SwarmError('aborted'))
			}
			signal?.addEventListener('abort', abort, { once: true })
			timeout = setTimeout(() => {
				controller.abort()
				reject(new SwarmError('deadline'))
			}, this.#config.deadlineMs)
		})
		try {
			const headers = new Headers({ Authorization: `Bearer ${this.#config.apiToken}` })
			if (lease !== undefined) headers.set('X-Swarm-Lease', parse(z.string().min(1).regex(/^[\x21-\x7e]+$/), lease, 'invalid-input'))
			if (body !== undefined) headers.set('Content-Type', 'application/json')
			const serialized = body === undefined ? undefined : JSON.stringify(body)
			if (serialized !== undefined && new TextEncoder().encode(serialized).byteLength > this.#config.maxBodyBytes) throw new SwarmError('body-limit')
			const requestOptions: RequestInit = {
				method,
				headers,
				body: serialized,
				redirect: 'manual',
				credentials: 'omit',
				signal: controller.signal,
			}
			const operation = async (): Promise<T> => {
				const response = await this.#fetch(`${this.#config.baseOrigin}${path}`, requestOptions)
				if (controller.signal.aborted) {
					void response.body?.cancel().catch(() => {})
					throw new SwarmError('aborted')
				}
				if (response.status >= 300 && response.status < 400) {
					await response.body?.cancel().catch(() => {})
					throw new SwarmError('redirect', response.status)
				}
				if (!statuses.includes(response.status)) {
					const error = parse(errorSchema, json(text(await this.#bytes(response, controller.signal))), 'protocol').error
					const metadata = error.meta?.flatMap((entry) => entry.metadata === undefined ? [] : [entry.metadata]) ?? []
					const reasons = metadata.flatMap((entry) => entry.reason ?? []).flatMap((reason) => {
						const known = refusalReasonSchema.safeParse(reason)
						return known.success ? [known.data] : []
					}).slice(0, 32)
					const retries = metadata.flatMap((entry) => entry.retryable ?? [])
					if (retries.some((value) => value !== 'true' && value !== 'false')) throw new SwarmError('protocol')
					throw new SwarmError(
						error.code === 'containerAction' ? 'container-action' : error.code === 'notAuthorized' ? 'unauthorized' : 'upstream',
						response.status,
						reasons.length === 0 ? null : reasons,
						retries.length === 0 ? null : retries.slice(0, 32).map((value) => value === 'true'),
					)
				}
				const result = await consume(response, controller.signal)
				if (performance.now() >= deadline) throw new SwarmError('deadline')
				return result
			}
			return await Promise.race([operation(), interrupted])
		} catch (error) {
			throw normalizeSwarmError(error)
		} finally {
			clearTimeout(timeout)
			signal?.removeEventListener('abort', abort)
			controller.abort()
		}
	}
}
