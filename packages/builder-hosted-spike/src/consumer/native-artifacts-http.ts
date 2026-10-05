import { timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { withPrivateRpcDeadline } from '../../../auth/src/private-rpc-http'
import { readBoundedBody } from '../../../data-core/src/data-http'
import type { HostedCloudflareArtifactCompiler } from '../hosted-cloudflare-artifacts'
import { hostedCompilerKeySchema } from './hosted-config'

export const NATIVE_ARTIFACTS_PATH = '/private/cloudflare-artifacts/'

export function createNativeArtifactsHttp(options: { compiler: HostedCloudflareArtifactCompiler; key: string }) {
	const expected = new TextEncoder().encode(`Bearer ${hostedCompilerKeySchema.parse(options.key)}`)
	const reply = (error: string, status: number) => Response.json({ error }, { status, headers: { 'cache-control': 'no-store' } })
	return {
		async fetch(request: Request): Promise<Response> {
			const url = new URL(request.url)
			const action = url.pathname === `${NATIVE_ARTIFACTS_PATH}prepare-published`
				? 'prepare'
				: url.pathname === `${NATIVE_ARTIFACTS_PATH}load-published`
				? 'load'
				: null
			if (action === null || url.search) return reply('not_found', 404)
			const supplied = new TextEncoder().encode(request.headers.get('authorization') ?? '')
			if (supplied.byteLength !== expected.byteLength || !timingSafeEqual(supplied, expected)) return reply('forbidden', 403)
			if (request.method !== 'POST') return reply('method_not_allowed', 405)
			if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return reply('invalid_input', 400)
			try {
				return await withPrivateRpcDeadline(120_000, request.signal, async signal => {
					const bytes = await readBoundedBody(request.body, 16_384, signal)
					let reference: string
					try {
						const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
						reference = action === 'prepare'
							? z.object({ runId: z.uuid() }).strict().parse(value).runId
							: z.object({ reference: z.uuid() }).strict().parse(value).reference
					} catch {
						return reply('invalid_input', 400)
					}
					const result = action === 'prepare'
						? await options.compiler.preparePublishedApproval({ runId: reference, signal })
						: await options.compiler.loadPublished(reference, signal)
					const body = JSON.stringify({ result })
					if (new TextEncoder().encode(body).byteLength > 1_048_576) return reply('too_large', 413)
					return new Response(body, { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })
				})
			} catch {
				return reply('unavailable', 503)
			}
		},
	}
}
