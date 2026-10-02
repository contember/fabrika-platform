import { createIam, HttpIamRpc, PROXY_TOKEN_HEADER } from '@fabrika/auth'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { handleMcp } from './mcp'
import { BuilderError, idSchema } from './model'
import { DockerRuntime } from './runtime'
import { BUILDER_APP_ID, BUILDER_ORIGIN, PREVIEW_ORIGIN, RUNTIME_APP_ID, STAGING_ORIGIN } from './schema'
import { authorize, BuilderService } from './service'
import { BuilderStore } from './store'
import { applicationsPage, projectPage } from './ui'

const configSchema = z.object({
	FABRIKA_BUILDER_DATA_ROOT: z.string().startsWith('/'),
	FABRIKA_BUILDER_HOST_DATA_ROOT: z.string().startsWith('/'),
	FABRIKA_BUILDER_RUNTIME_NETWORK: z.string().min(1),
	FABRIKA_BUILDER_UID: z.coerce.number().int().positive(),
	FABRIKA_BUILDER_GID: z.coerce.number().int().positive(),
	FABRIKA_IAM_ISSUER: z.string().url(),
	FABRIKA_IAM_RPC_KEY: z.string().min(1),
})
const reviewInputSchema = z.object({
	projectId: idSchema,
	revisionId: idSchema,
	decision: z.enum(['approve', 'changes_requested']),
	note: z.string().max(4_000),
}).strict()
const config = configSchema.parse(process.env)
mkdirSync(config.FABRIKA_BUILDER_DATA_ROOT, { recursive: true })
const store = new BuilderStore(join(config.FABRIKA_BUILDER_DATA_ROOT, 'builder.sqlite'))
const runtime = new DockerRuntime(
	store,
	config.FABRIKA_BUILDER_DATA_ROOT,
	config.FABRIKA_BUILDER_HOST_DATA_ROOT,
	config.FABRIKA_BUILDER_RUNTIME_NETWORK,
	config.FABRIKA_BUILDER_UID,
	config.FABRIKA_BUILDER_GID,
)
const service = new BuilderService(store, runtime)
const iamEnv = {
	IAM: new HttpIamRpc({ origin: 'http://iam:18080', key: config.FABRIKA_IAM_RPC_KEY }),
	FABRIKA_IAM_ISSUER: config.FABRIKA_IAM_ISSUER,
}
const builderIam = createIam(iamEnv, { appId: BUILDER_APP_ID })
const runtimeIam = createIam(iamEnv, { appId: RUNTIME_APP_ID })

async function handle(request: Request): Promise<Response> {
	const url = new URL(request.url)
	if (url.pathname === '/healthz' && request.method === 'GET') return Response.json({ status: 'ok' })
	if (![BUILDER_ORIGIN, PREVIEW_ORIGIN, STAGING_ORIGIN].includes(url.origin)) return new Response('Unrecognized authority', { status: 400 })
	const runtimeHost = url.origin === PREVIEW_ORIGIN || url.origin === STAGING_ORIGIN
	const result = await (runtimeHost ? runtimeIam : builderIam).authenticate(request)
	if (!result.ok) return Response.json({ error: result.reason }, { status: result.status })
	const auth = result.context
	if (runtimeHost) {
		const match = url.pathname.match(/^\/p\/([^/]+)(\/.*)$/)
		const projectId = idSchema.parse(match?.[1])
		authorize(auth, 'runtime.read', projectId)
		const kind = url.origin === PREVIEW_ORIGIN ? 'preview' : 'staging'
		const target = store.runtime(projectId, kind)
		if (!target) throw new BuilderError('This application has not been started.', 404)
		const headers = new Headers(request.headers)
		for (const name of ['authorization', 'cookie', PROXY_TOKEN_HEADER, 'host', 'origin', 'referer', 'x-request-id']) headers.delete(name)
		headers.set('x-fabrika-base-path', `/p/${projectId}`)
		const path = `${match?.[2] ?? '/'}${url.search}`
		const response = await fetch(`http://${target.container}:3000${path}`, {
			method: request.method,
			headers,
			body: request.body,
			redirect: 'manual',
			signal: AbortSignal.timeout(10_000),
		})
		const outgoing = new Headers(response.headers)
		outgoing.delete('set-cookie')
		const location = outgoing.get('location')
		if (location?.startsWith('/') && !location.startsWith('//')) outgoing.set('location', `/p/${projectId}${location}`)
		outgoing.set('cache-control', 'no-store')
		return new Response(response.body, { status: response.status, headers: outgoing })
	}
	const origin = request.headers.get('origin')
	if (origin !== null && origin !== BUILDER_ORIGIN) return Response.json({ error: 'Cross-origin requests are not admitted.' }, { status: 403 })
	if (url.pathname === '/mcp') return handleMcp(request, service, auth)
	if (url.pathname === '/api/reviews' && request.method === 'POST') {
		if (origin !== BUILDER_ORIGIN) throw new BuilderError('Review must come from the builder interface.', 403)
		const input = reviewInputSchema.parse(await request.json())
		return Response.json(service.review(auth, input.projectId, input.revisionId, input.decision, input.note))
	}
	if (request.method !== 'GET') return new Response('Method not allowed', { status: 405 })
	if (url.pathname === '/style.css' || url.pathname === '/ui.js') return new Response(Bun.file(join(import.meta.dir, url.pathname.slice(1))))
	if (url.pathname === '/') return applicationsPage(service, auth)
	const match = url.pathname.match(/^\/projects\/([^/]+)$/)
	if (match) return projectPage(service, auth, idSchema.parse(match[1]))
	return new Response('Not found', { status: 404 })
}

Bun.serve({
	hostname: '0.0.0.0',
	port: 3000,
	maxRequestBodySize: 160_000,
	async fetch(request) {
		try {
			return await handle(request)
		} catch (error) {
			if (error instanceof BuilderError) return Response.json({ error: error.message }, { status: error.status })
			if (error instanceof z.ZodError || error instanceof SyntaxError) return Response.json({ error: 'Invalid request input.' }, { status: 400 })
			console.error('Hosted builder request failed')
			return Response.json({ error: 'The operation could not complete.' }, { status: 503 })
		}
	},
})
console.info('Hosted builder spike listening on its private service port')
