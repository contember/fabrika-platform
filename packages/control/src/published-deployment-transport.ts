import { z, ZodError } from 'zod'
import { ControlApiError, fail } from './api/domain'
import type { Env } from './env'
import { publishedDeploymentRequestSchema, type PublishedDeploymentScope, resolvePublishedDeployment } from './published-deployment'

export const PUBLISHED_DEPLOYMENT_PATH = '/private/published-deployments/resolve'
const secretSchema = z.string().min(32).max(1024).regex(/^\S+$/)
const callerSchema = z.object({ secret: secretSchema }).strict()
const scopeSchema = z.object({
	key: secretSchema,
	bindingId: z.string().uuid(),
	appId: z.string().min(1).max(128),
	env: z.string().min(1).max(128),
}).strict()
export type PublishedDeploymentCaller = z.infer<typeof scopeSchema>

export function parsePublishedDeploymentCallers(text: string, forbiddenKeys: readonly string[]): readonly PublishedDeploymentCaller[] {
	const callers = z.array(scopeSchema).min(1).max(128).parse(JSON.parse(text))
	if (callers.some(caller => forbiddenKeys.includes(caller.key))) throw new Error('published deployment reader requires separate credentials')
	return callers
}

export async function authenticatePublishedDeploymentCaller(
	callers: readonly PublishedDeploymentCaller[],
	value: unknown,
): Promise<readonly PublishedDeploymentScope[]> {
	const caller = callerSchema.safeParse(value)
	if (!caller.success) fail(401, 'private published deployment reader required')
	const encoder = new TextEncoder(), message = encoder.encode('fabrika-control-published-deployment-reader-v1')
	const supplied = await crypto.subtle.importKey('raw', encoder.encode(caller.data.secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
	const signature = await crypto.subtle.sign('HMAC', supplied, message)
	const scopes: PublishedDeploymentScope[] = []
	for (const configured of callers) {
		const key = await crypto.subtle.importKey('raw', encoder.encode(configured.key), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify'])
		if (await crypto.subtle.verify('HMAC', key, signature, message)) {
			scopes.push({ bindingId: configured.bindingId, appId: configured.appId, env: configured.env })
		}
	}
	if (scopes.length === 0) fail(401, 'private published deployment reader required')
	return scopes
}

export async function handlePublishedDeploymentRead(request: Request, env: Env, callers: readonly PublishedDeploymentCaller[]): Promise<Response> {
	const respond = (value: unknown, status: number) => {
		const body = JSON.stringify(value)
		if (new TextEncoder().encode(body).byteLength > 4 * 1024 * 1024) fail(503, 'published deployment evidence exceeds byte limit')
		return new Response(body, { status, headers: { 'cache-control': 'no-store', 'content-type': 'application/json' } })
	}
	try {
		const url = new URL(request.url)
		if (url.pathname !== PUBLISHED_DEPLOYMENT_PATH || url.search) return respond({ error: 'not_found' }, 404)
		if (request.method !== 'POST') return respond({ error: 'method_not_allowed' }, 405)
		const secret = /^Bearer (\S+)$/.exec(request.headers.get('authorization') ?? '')?.[1]
		const scopes = await authenticatePublishedDeploymentCaller(callers, { secret })
		if (env.DELIVERY_PUBLISHED_ARTIFACT_SOURCE === undefined) fail(503, 'published Source reader unavailable')
		const input = publishedDeploymentRequestSchema.parse(await readBody(request))
		const signal = AbortSignal.any([request.signal, AbortSignal.timeout(120_000)])
		return respond({ result: await resolvePublishedDeployment(env, env.DELIVERY_PUBLISHED_ARTIFACT_SOURCE, input, scopes, signal) }, 200)
	} catch (error) {
		if (error instanceof ControlApiError) return respond({ error: error.type }, error.httpStatus)
		return respond({ error: error instanceof ZodError ? 'invalid_input' : 'unavailable' }, error instanceof ZodError ? 400 : 503)
	}
}

async function readBody(request: Request): Promise<unknown> {
	if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json' || request.body === null) {
		fail(400, 'JSON run identity required')
	}
	const signal = AbortSignal.any([request.signal, AbortSignal.timeout(5000)])
	const reader = request.body.getReader(), chunks: Uint8Array[] = []
	const cancel = () => {
		void reader.cancel().catch(() => {})
	}
	signal.addEventListener('abort', cancel, { once: true })
	let size = 0
	try {
		for (;;) {
			signal.throwIfAborted()
			const part = await reader.read()
			signal.throwIfAborted()
			if (part.done) break
			size += part.value.byteLength
			if (size > 16 * 1024) fail(413, 'run identity exceeds byte limit')
			chunks.push(part.value)
		}
	} finally {
		signal.removeEventListener('abort', cancel)
		cancel()
		reader.releaseLock()
	}
	const bytes = new Uint8Array(size)
	let offset = 0
	for (const chunk of chunks) {
		bytes.set(chunk, offset)
		offset += chunk.byteLength
	}
	try {
		return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
	} catch {
		fail(400, 'invalid run identity JSON')
	}
}
