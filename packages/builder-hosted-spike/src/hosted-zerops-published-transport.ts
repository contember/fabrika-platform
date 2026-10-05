import type { FetchLike } from '@fabrika/auth'
import { ZEROPS_PREPARED_ARTIFACT_RESPONSE_MAX_BYTES } from '@fabrika/source-zerops/prepared-transport'
import { timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { privateRpcOrigin, withPrivateRpcDeadline } from '../../auth/src/private-rpc-http'
import { readBoundedBody } from '../../data-core/src/data-http'
import { DataKernelError } from '../../data-core/src/sql-seam'
import { parseZeropsPublishedRuntimeRegistration } from '../../source-zerops/src/published-runtime'
import type { HostedPublishedDeploymentResolver } from './hosted-cloudflare-artifacts'
import { parseHostedPublishedDeploymentEvidence } from './hosted-published-deployment-evidence'
import type { HostedZeropsPublishedArtifacts } from './hosted-zerops-published-artifacts'
import { BuilderError } from './model'

export const HOSTED_ZEROPS_PUBLISHED_ARTIFACTS_PATH = '/private/zerops-published-artifacts'
const CONTROL_PUBLISHED_DEPLOYMENT_PATH = '/private/published-deployments/resolve'
const MAX_REQUEST_BYTES = 16_384
const MAX_DEPLOYMENT_EVIDENCE_RESPONSE_BYTES = 2_000_000
const keySchema = z.string().min(32).max(1024).regex(/^[\x21-\x7e]+$/)
const runSchema = z.object({ runId: z.string().uuid() }).strict()
const registrationRequestSchema = z.object({
	sourceIdentity: z.object({ kind: z.literal('published'), commitSha: z.string().regex(/^[a-f0-9]{40}$/) }).strict(),
	allocationSha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict()
const envelopeSchema = z.object({ result: z.unknown() }).strict()

export interface HostedZeropsPublishedArtifactsHttpOptions {
	readonly artifacts: HostedZeropsPublishedArtifacts
	readonly readKey: string
	readonly prepareKey: string
	readonly forbiddenKeys: readonly string[]
}

export interface HostedPublishedArtifactsHttpClientOptions {
	readonly origin: string
	readonly key: string
	readonly fetch?: FetchLike
}

function registrationWire(value: unknown) {
	const parsed = parseZeropsPublishedRuntimeRegistration(value)
	return { ...parsed, registration: { ...parsed.registration, schema: parsed.registration.schema ?? null } }
}

function reply(value: unknown, status = 200): Response {
	const body = JSON.stringify(value)
	if (new TextEncoder().encode(body).byteLength > ZEROPS_PREPARED_ARTIFACT_RESPONSE_MAX_BYTES) return reply({ error: 'too_large' }, 413)
	return new Response(body, { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })
}

export function createHostedZeropsPublishedArtifactsHttp(options: HostedZeropsPublishedArtifactsHttpOptions) {
	const readKey = keySchema.parse(options.readKey), prepareKey = keySchema.parse(options.prepareKey)
	if (readKey === prepareKey || options.forbiddenKeys.includes(readKey) || options.forbiddenKeys.includes(prepareKey)) {
		throw new Error('Published artifact read and prepare authorities require separate credentials')
	}
	const encoder = new TextEncoder()
	const readAuthorization = encoder.encode(`Bearer ${readKey}`), prepareAuthorization = encoder.encode(`Bearer ${prepareKey}`)
	return {
		async fetch(request: Request): Promise<Response> {
			const url = new URL(request.url)
			const action = url.pathname === `${HOSTED_ZEROPS_PUBLISHED_ARTIFACTS_PATH}/registration`
				? 'registration'
				: url.pathname === `${HOSTED_ZEROPS_PUBLISHED_ARTIFACTS_PATH}/prepare`
				? 'prepare'
				: null
			if (action === null || url.search) return reply({ error: 'not_found' }, 404)
			const supplied = encoder.encode(request.headers.get('authorization') ?? '')
			const expected = action === 'registration' ? readAuthorization : prepareAuthorization
			if (supplied.byteLength !== expected.byteLength || !timingSafeEqual(supplied, expected)) return reply({ error: 'forbidden' }, 403)
			if (request.method !== 'POST') return reply({ error: 'method_not_allowed' }, 405)
			if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
				return reply({ error: 'invalid_input' }, 400)
			}
			try {
				return await withPrivateRpcDeadline(120_000, request.signal, async signal => {
					const bytes = await withPrivateRpcDeadline(5000, signal, bodySignal => readBoundedBody(request.body, MAX_REQUEST_BYTES, bodySignal))
					let value: unknown
					try {
						value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
					} catch {
						return reply({ error: 'invalid_input' }, 400)
					}
					if (action === 'prepare') {
						const input = runSchema.safeParse(value)
						if (!input.success) return reply({ error: 'invalid_input' }, 400)
						return reply({ result: registrationWire(await options.artifacts.prepare({ runId: input.data.runId, signal })) })
					}
					const input = registrationRequestSchema.safeParse(value)
					if (!input.success) return reply({ error: 'invalid_input' }, 400)
					const result = registrationWire(await options.artifacts.resolveRegistration(input.data.sourceIdentity, input.data.allocationSha256, signal))
					if (
						result.registration.placement.commitSha !== input.data.sourceIdentity.commitSha
						|| result.registration.placement.runtimeRoles.allocationSha256 !== input.data.allocationSha256
					) {
						return reply({ error: 'unavailable' }, 503)
					}
					return reply({ result })
				})
			} catch (error) {
				if (error instanceof DataKernelError && error.code === 'too_large') return reply({ error: 'too_large' }, 413)
				if (error instanceof BuilderError) return reply({ error: 'refused' }, error.status)
				return reply({ error: 'unavailable' }, 503)
			}
		},
	}
}

function createJsonCaller(options: HostedPublishedArtifactsHttpClientOptions, maxResponseBytes: number) {
	const origin = privateRpcOrigin(options.origin, 'Invalid private published artifact origin')
	const key = keySchema.parse(options.key)
	return (path: string, input: unknown, signal: AbortSignal) =>
		withPrivateRpcDeadline(120_000, signal, async signal => {
			const response = await (options.fetch ?? fetch)(`${origin}${path}`, {
				method: 'POST',
				headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
				body: JSON.stringify(input),
				redirect: 'error',
				signal,
			})
			try {
				if (
					!response.ok || response.redirected || response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json'
					|| Number(response.headers.get('content-length')) > maxResponseBytes
				) throw new Error('Private published artifact reader unavailable')
				const bytes = await readBoundedBody(response.body, maxResponseBytes, signal)
				signal.throwIfAborted()
				const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
				return envelopeSchema.parse(value).result
			} finally {
				if (!response.body?.locked) void response.body?.cancel().catch(() => {})
			}
		})
}

export function createHostedZeropsPublishedRegistrationClient(
	options: HostedPublishedArtifactsHttpClientOptions,
): Pick<HostedZeropsPublishedArtifacts, 'resolveRegistration'> {
	const call = createJsonCaller(options, ZEROPS_PREPARED_ARTIFACT_RESPONSE_MAX_BYTES)
	return {
		async resolveRegistration(identity, allocationSha256, signal) {
			const input = registrationRequestSchema.parse({ sourceIdentity: identity, allocationSha256 })
			const result = parseZeropsPublishedRuntimeRegistration(await call(`${HOSTED_ZEROPS_PUBLISHED_ARTIFACTS_PATH}/registration`, input, signal))
			if (
				result.registration.placement.commitSha !== input.sourceIdentity.commitSha
				|| result.registration.placement.runtimeRoles.allocationSha256 !== input.allocationSha256
			) {
				throw new Error('Private published artifact identity changed')
			}
			return result
		},
	}
}

export function createHostedPublishedDeploymentHttpResolver(options: HostedPublishedArtifactsHttpClientOptions): HostedPublishedDeploymentResolver {
	const call = createJsonCaller(options, MAX_DEPLOYMENT_EVIDENCE_RESPONSE_BYTES)
	return async (runId, signal) => {
		const input = runSchema.parse({ runId })
		const result = parseHostedPublishedDeploymentEvidence(await call(CONTROL_PUBLISHED_DEPLOYMENT_PATH, input, signal))
		if (result.runId !== input.runId) throw new Error('Private published deployment run changed')
		return result
	}
}
