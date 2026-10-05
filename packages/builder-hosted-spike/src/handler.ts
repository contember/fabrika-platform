import { type createIam, PROXY_TOKEN_HEADER } from '@fabrika/auth'
import type { AssetServer } from '@fabrika/platform'
import { z } from 'zod'
import { normalizeDataError } from '../../data-core/src/authority-port'
import { readBoundedBody } from '../../data-core/src/data-http'
import {
	admitRequestOrigin,
	MAX_REQUEST_BODY_BYTES,
	previewRequestHeaders,
	previewResponseHeaders,
	readJsonBody,
	requireBrowserOrigin,
} from './consumer/http'
import { feedbackInputSchema, feedbackPageQuerySchema, listProjectsInputSchema } from './consumer/inputs'
import { handleMcp } from './mcp'
import { BuilderError, idSchema } from './model'
import { authorize, type BuilderService } from './service'
import { createTrustedCompilerHttp, TRUSTED_COMPILER_PATH } from './trusted-compiler-http'
import { applicationsPage, projectPage } from './ui'

type Authenticator = Pick<ReturnType<typeof createIam>, 'authenticate'>

export interface BuilderHandlerOptions {
	service: BuilderService
	builderIam: Authenticator
	mcpIam: Authenticator
	runtimeIam: Authenticator
	previewOrigins: readonly string[]
	assets: AssetServer
	compiler?: AssetServer
	checkedCompilation?: AssetServer
	nativeArtifacts?: AssetServer
	zeropsPublishedArtifacts?: AssetServer
}

export function createBuilderHandler(options: BuilderHandlerOptions) {
	const { service, builderIam, mcpIam, runtimeIam, previewOrigins, assets } = options
	const compiler = options.compiler ?? createTrustedCompilerHttp()
	async function handle(request: Request): Promise<Response> {
		const url = new URL(request.url)
		if (url.pathname === TRUSTED_COMPILER_PATH) return compiler.fetch(request)
		if (url.pathname === '/private/checked-compilation') {
			return options.checkedCompilation?.fetch(request)
				?? Response.json({ error: 'unavailable' }, { status: 503, headers: { 'cache-control': 'no-store' } })
		}
		if (url.pathname === '/healthz' && request.method === 'GET') return Response.json({ status: 'ok' })
		if (url.pathname.startsWith('/private/cloudflare-artifacts/')) {
			return options.nativeArtifacts?.fetch(request)
				?? Response.json({ error: 'unavailable' }, { status: 503, headers: { 'cache-control': 'no-store' } })
		}
		if (url.pathname.startsWith('/private/zerops-published-artifacts/')) {
			return options.zeropsPublishedArtifacts?.fetch(request)
				?? Response.json({ error: 'unavailable' }, { status: 503, headers: { 'cache-control': 'no-store' } })
		}
		if (url.origin !== service.builderOrigin && !previewOrigins.includes(url.origin)) return new Response('Unrecognized authority', { status: 400 })
		const runtimeHost = previewOrigins.includes(url.origin)
		const authenticator = runtimeHost ? runtimeIam : url.pathname === '/mcp' ? mcpIam : builderIam
		const result = await authenticator.authenticate(request)
		if (!result.ok) return Response.json({ error: result.reason }, { status: result.status })
		const auth = result.context
		if (runtimeHost) {
			const match = url.pathname.match(/^\/p\/([^/]+)(\/.*)$/)
			if (!match) return new Response('Not found', { status: 404 })
			const projectId = idSchema.parse(match[1])
			if (!service.lifecycle) {
				authorize(auth, 'runtime.read', projectId)
				throw new BuilderError('Preview forwarding requires trusted routing and data provisioning; it is not available yet.', 503)
			}
			const registration = await service.lifecycle.options.compiler.registration(projectId)
			if (`https://${registration.deployment.publicHost}` !== url.origin) throw new BuilderError('Preview not selected for this authority.', 404)
			if (!['GET', 'HEAD'].includes(request.method)) requireBrowserOrigin(request, url.origin)
			const selected = await service.lifecycle.selection(projectId)
			if (!selected) throw new BuilderError('Preview not selected.', 404)
			const target = new URL(selected.url)
			if (target.origin !== url.origin) throw new BuilderError('Preview not selected for this authority.', 404)
			target.pathname = match[2] ?? '/'
			target.search = url.search
			const headers = previewRequestHeaders(request)
			for (const name of ['origin', 'sec-fetch-site', PROXY_TOKEN_HEADER]) {
				const value = request.headers.get(name)
				if (value !== null) headers.set(name, value)
			}
			let body: Uint8Array<ArrayBuffer> | undefined
			try {
				body = request.body ? new Uint8Array(await readBoundedBody(request.body, MAX_REQUEST_BODY_BYTES, request.signal)) : undefined
			} catch (error) {
				throw new BuilderError('Preview request could not complete.', normalizeDataError(error).code === 'too_large' ? 413 : 503)
			}
			const forwarded = new Request(target, { method: request.method, headers, body, redirect: 'manual', signal: request.signal })
			const response = await service.lifecycle.forward(projectId, forwarded)
			return new Response(response.body, { status: response.status, statusText: response.statusText, headers: previewResponseHeaders(response) })
		}
		admitRequestOrigin(request, service.builderOrigin)
		if (url.pathname === '/mcp') return handleMcp(request, service, auth)
		if (url.pathname === '/api/reviews' && request.method === 'POST') {
			requireBrowserOrigin(request, service.builderOrigin)
			const input = feedbackInputSchema.parse(await readJsonBody(request))
			return Response.json(await service.review(auth, input.projectId, input.revisionId, input.decision, input.note))
		}
		if (request.method !== 'GET') return new Response('Method not allowed', { status: 405 })
		if (url.pathname === '/style.css' || url.pathname === '/ui.js') return assets.fetch(request)
		if (url.pathname === '/') {
			const page = listProjectsInputSchema.parse({
				after: url.searchParams.get('after') ?? undefined,
				limit: url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : undefined,
			})
			return applicationsPage(service, auth, page)
		}
		const match = url.pathname.match(/^\/projects\/([^/]+)$/)
		if (match) {
			if ([...url.searchParams.keys()].length !== new Set(url.searchParams.keys()).size) throw new BuilderError('Invalid request input.', 400)
			const feedback = feedbackPageQuerySchema.parse(Object.fromEntries(url.searchParams))
			return projectPage(service, auth, idSchema.parse(match[1]), { after: feedback.feedbackAfter, limit: feedback.feedbackLimit })
		}
		return new Response('Not found', { status: 404 })
	}
	return async (request: Request): Promise<Response> => {
		try {
			return await handle(request)
		} catch (error) {
			if (error instanceof BuilderError) return Response.json({ error: error.message }, { status: error.status })
			if (error instanceof z.ZodError || error instanceof SyntaxError) return Response.json({ error: 'Invalid request input.' }, { status: 400 })
			console.error('Hosted builder request failed')
			return Response.json({ error: 'The operation could not complete.' }, { status: 503 })
		}
	}
}
