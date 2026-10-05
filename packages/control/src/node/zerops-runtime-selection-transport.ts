import { z, ZodError } from 'zod'
import { parseZeropsRuntimeSelectionRequest, parseZeropsRuntimeSelectionScope, type ZeropsRuntimeSelection } from './zerops-runtime-selection'

export const ZEROPS_RUNTIME_SELECTION_PATH = '/private/runtime-selection/'

const callerSchema = z.object({
	key: z.string().min(32).max(1024).regex(/^\S+$/),
	namespaceId: z.string().min(1).max(128),
	appId: z.string().min(1).max(128),
	env: z.string().min(1).max(128),
}).strict()

export interface ZeropsRuntimeSelectionCaller {
	readonly key: string
	readonly namespaceId: string
	readonly appId: string
	readonly env: string
}

/** Mount only on the private Node listener. Keys authorize exact bindings, independently of request DTOs. */
export function createZeropsRuntimeSelectionHandler(options: {
	readonly selection: Pick<ZeropsRuntimeSelection, 'select' | 'inspect' | 'predecessor'>
	readonly callers: readonly ZeropsRuntimeSelectionCaller[]
	readonly forbiddenKeys: readonly string[]
}) {
	const callers = options.callers.map(raw => callerSchema.parse(raw))
	if (callers.length === 0 || callers.some(caller => options.forbiddenKeys.includes(caller.key))) {
		throw new Error('invalid private selection credentials')
	}
	const keyDigests = callers.map(caller => crypto.subtle.digest('SHA-256', new TextEncoder().encode(caller.key)))
	const respond = (value: unknown, status: number) => Response.json(value, { status, headers: { 'cache-control': 'no-store' } })
	async function fetch(request: Request): Promise<Response> {
		const path = new URL(request.url).pathname
		const action = path === `${ZEROPS_RUNTIME_SELECTION_PATH}select`
			? 'select'
			: path === `${ZEROPS_RUNTIME_SELECTION_PATH}inspect`
			? 'inspect'
			: path === `${ZEROPS_RUNTIME_SELECTION_PATH}predecessor`
			? 'predecessor'
			: null
		if (action === null) return respond({ error: 'not_found' }, 404)
		if (request.method !== 'POST') return respond({ error: 'method_not_allowed' }, 405)
		try {
			const key = /^Bearer (\S+)$/.exec(request.headers.get('authorization') ?? '')?.[1]
			if (key === undefined || key.length < 32 || key.length > 1024) return respond({ error: 'unauthorized' }, 401)
			const supplied = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key)))
			const authorized: ZeropsRuntimeSelectionCaller[] = []
			for (let index = 0; index < callers.length; index++) {
				const expected = new Uint8Array(await keyDigests[index])
				let difference = 0
				for (let byte = 0; byte < expected.length; byte++) difference |= expected[byte] ^ supplied[byte]
				if (difference === 0) authorized.push(callers[index])
			}
			if (authorized.length === 0) return respond({ error: 'unauthorized' }, 401)
			const body = await readBody(request)
			const input = action === 'predecessor' ? parseZeropsRuntimeSelectionScope(body) : parseZeropsRuntimeSelectionRequest(body)
			if (!authorized.some(caller => caller.namespaceId === input.namespaceId && caller.appId === input.appId && caller.env === input.env)) {
				return respond({ error: 'forbidden' }, 403)
			}
			const signal = AbortSignal.any([request.signal, AbortSignal.timeout(120_000)])
			const result = action === 'predecessor'
				? await options.selection.predecessor(input, signal)
				: await options.selection[action](parseZeropsRuntimeSelectionRequest(input), signal)
			return respond({ result }, 200)
		} catch (error) {
			return respond(
				{ error: error instanceof ZodError || error instanceof SyntaxError ? 'invalid_input' : 'unavailable' },
				error instanceof ZodError || error instanceof SyntaxError ? 400 : 503,
			)
		}
	}
	return { fetch }
}

async function readBody(request: Request): Promise<unknown> {
	if (request.body === null || request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
		throw new SyntaxError('JSON body required')
	}
	const signal = AbortSignal.any([request.signal, AbortSignal.timeout(5000)])
	const reader = request.body.getReader(), chunks: Uint8Array[] = []
	let size = 0
	const cancel = () => {
		void reader.cancel().catch(() => {})
	}
	signal.addEventListener('abort', cancel, { once: true })
	try {
		for (;;) {
			signal.throwIfAborted()
			const part = await reader.read()
			signal.throwIfAborted()
			if (part.done) break
			size += part.value.byteLength
			if (size > 16384) throw new SyntaxError('selection body too large')
			chunks.push(part.value)
		}
		const bytes = new Uint8Array(size)
		let offset = 0
		for (const chunk of chunks) {
			bytes.set(chunk, offset)
			offset += chunk.byteLength
		}
		return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
	} finally {
		signal.removeEventListener('abort', cancel)
		cancel()
		reader.releaseLock()
	}
}
