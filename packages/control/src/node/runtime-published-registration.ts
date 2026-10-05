import type { FetchLike } from '@fabrika/auth'
import { ZEROPS_PREPARED_ARTIFACT_RESPONSE_MAX_BYTES } from '@fabrika/source-zerops/prepared-transport'
import { parseZeropsPublishedRuntimeRegistration } from '@fabrika/source-zerops/published-runtime'
import type { ZeropsPublishedRuntimeRegistration } from '@fabrika/source-zerops/published-runtime'
import { z, ZodError } from 'zod'
import { privateRpcOrigin, withPrivateRpcDeadline } from '../../../auth/src/private-rpc-http'
import { readBoundedBody } from '../../../data-core/src/data-http'
import { DataKernelError } from '../../../data-core/src/sql-seam'
import { ControlApiError, fail } from '../api/domain'
import type { ControlRepositories } from '../db'
import { deliveryRegistrationIdentity } from '../delivery-registration'
import type { Env } from '../env'
import {
	authenticatePublishedDeploymentCaller,
	parsePublishedDeploymentCallers,
	type PublishedDeploymentCaller,
} from '../published-deployment-transport'

export const RUNTIME_PUBLISHED_REGISTRATION_PATH = '/private/runtime-preview/published-registration'
const BUILDER_REGISTRATION_PATH = '/private/zerops-published-artifacts/registration'
const MAX_REQUEST_BYTES = 16_384, MAX_RESPONSE_BYTES = ZEROPS_PREPARED_ARTIFACT_RESPONSE_MAX_BYTES
const keySchema = z.string().min(32).max(1024).regex(/^[\x21-\x7e]+$/)
export const runtimePublishedRegistrationRequestSchema = z.object({
	sourceIdentity: z.object({ kind: z.literal('published'), commitSha: z.string().regex(/^[a-f0-9]{40}$/) }).strict(),
	allocationSha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict()
export type RuntimePublishedRegistrationRequest = z.infer<typeof runtimePublishedRegistrationRequestSchema>

export interface RuntimePublishedRegistrationReader {
	resolveRegistration(input: RuntimePublishedRegistrationRequest, signal: AbortSignal): Promise<ZeropsPublishedRuntimeRegistration>
}

export function createBuilderPublishedRegistrationReader(options: {
	readonly origin: string
	readonly key: string
	readonly fetch?: FetchLike
}): RuntimePublishedRegistrationReader {
	const origin = privateRpcOrigin(options.origin, 'invalid private Builder published registration origin'), key = keySchema.parse(options.key)
	return {
		resolveRegistration: (input, signal) =>
			withPrivateRpcDeadline(120_000, signal, async signal => {
				const request = runtimePublishedRegistrationRequestSchema.parse(input)
				const response = await (options.fetch ?? fetch)(`${origin}${BUILDER_REGISTRATION_PATH}`, {
					method: 'POST',
					headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
					body: JSON.stringify(request),
					redirect: 'error',
					signal,
				})
				try {
					if (response.status === 404) fail(404, 'published registration not found')
					if (
						!response.ok || response.redirected || response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json'
						|| Number(response.headers.get('content-length')) > MAX_RESPONSE_BYTES
					) fail(503, 'published registration reader unavailable')
					const bytes = await readBoundedBody(response.body, MAX_RESPONSE_BYTES, signal)
					signal.throwIfAborted()
					const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
					const result = parseZeropsPublishedRuntimeRegistration(z.object({ result: z.unknown() }).strict().parse(value).result)
					if (
						result.registration.placement.commitSha !== request.sourceIdentity.commitSha
						|| result.registration.placement.runtimeRoles.allocationSha256 !== request.allocationSha256
					) {
						fail(503, 'published registration identity changed')
					}
					return result
				} finally {
					if (!response.body?.locked) void response.body?.cancel().catch(() => {})
				}
			}),
	}
}

function reply(value: unknown, status = 200): Response {
	const body = JSON.stringify(value)
	if (new TextEncoder().encode(body).byteLength > MAX_RESPONSE_BYTES) fail(503, 'published registration exceeds byte limit')
	return new Response(body, { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })
}

export function createRuntimePublishedRegistrationHttp(options: {
	readonly repositories: ControlRepositories
	readonly callers: readonly PublishedDeploymentCaller[]
	readonly forbiddenKeys: readonly string[]
	readonly reader: RuntimePublishedRegistrationReader
}) {
	const callers = parsePublishedDeploymentCallers(JSON.stringify(options.callers), options.forbiddenKeys)
	return {
		async fetch(request: Request): Promise<Response> {
			try {
				const url = new URL(request.url)
				if (url.pathname !== RUNTIME_PUBLISHED_REGISTRATION_PATH || url.search) return reply({ error: 'not_found' }, 404)
				const secret = /^Bearer (\S+)$/.exec(request.headers.get('authorization') ?? '')?.[1]
				const scopes = await authenticatePublishedDeploymentCaller(callers, { secret })
				if (request.method !== 'POST') return reply({ error: 'method_not_allowed' }, 405)
				if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json' || request.body === null) {
					return reply({ error: 'invalid_input' }, 400)
				}
				return await withPrivateRpcDeadline(120_000, request.signal, async signal => {
					const bytes = await withPrivateRpcDeadline(5000, signal, bodySignal => readBoundedBody(request.body, MAX_REQUEST_BYTES, bodySignal))
					let value: unknown
					try {
						value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
					} catch {
						fail(400, 'invalid registration identity JSON')
					}
					const input = runtimePublishedRegistrationRequestSchema.parse(value)
					const bindings = []
					for (const scope of scopes) {
						const binding = await options.repositories.delivery.getHostedBinding(scope.appId, scope.env)
						if (
							binding !== null && binding.bindingId === scope.bindingId && binding.source.provider === 'zerops'
							&& JSON.stringify(await deliveryRegistrationIdentity(options.repositories, scope.appId, scope.env)) === JSON.stringify(binding.registration)
						) {
							bindings.push(binding)
						}
					}
					if (bindings.length === 0) fail(404, 'published registration not found')
					const result = parseZeropsPublishedRuntimeRegistration(await options.reader.resolveRegistration(input, signal))
					const placement = result.registration.placement, privateSource = result.registration.privateSourceBinding
					const binding = bindings.find(binding => binding.registration.appId === placement.appId && binding.registration.env === placement.env)
					if (
						binding === undefined || binding.source.provider !== 'zerops' || privateSource === undefined
						|| privateSource.connectionId !== binding.source.connectionId || privateSource.installationId !== binding.source.installationId
						|| placement.repository.owner.toLowerCase() !== binding.source.owner.toLowerCase()
						|| placement.repository.name.toLowerCase() !== binding.source.repository.toLowerCase()
						|| placement.commitSha !== input.sourceIdentity.commitSha || placement.runtimeRoles.allocationSha256 !== input.allocationSha256
					) {
						fail(404, 'published registration not found')
					}
					const current = await options.repositories.delivery.getHostedBinding(placement.appId, placement.env)
					if (
						JSON.stringify(current) !== JSON.stringify(binding)
						|| JSON.stringify(await deliveryRegistrationIdentity(options.repositories, placement.appId, placement.env))
							!== JSON.stringify(binding.registration)
					) {
						fail(404, 'published registration not found')
					}
					signal.throwIfAborted()
					return reply({ result: { ...result, registration: { ...result.registration, schema: result.registration.schema ?? null } } })
				})
			} catch (error) {
				if (error instanceof ControlApiError) return reply({ error: error.type }, error.httpStatus)
				if (error instanceof DataKernelError && error.code === 'too_large') return reply({ error: 'too_large' }, 413)
				return reply({ error: error instanceof ZodError ? 'invalid_input' : 'unavailable' }, error instanceof ZodError ? 400 : 503)
			}
		},
	}
}

export function runtimePublishedRegistrationConfig(
	env: Env,
	source: Record<string, string | undefined>,
): Pick<Env, 'RUNTIME_PUBLISHED_REGISTRATION'> {
	const origin = source.FABRIKA_CONTROL_BUILDER_PUBLISHED_ARTIFACT_ORIGIN, key = source.FABRIKA_CONTROL_BUILDER_PUBLISHED_ARTIFACT_READ_KEY
	const callers = source.FABRIKA_CONTROL_RUNTIME_PUBLISHED_REGISTRATION_CALLERS
	if (origin === undefined && key === undefined && callers === undefined) return {}
	if (origin === undefined || key === undefined || callers === undefined) throw new Error('incomplete private published registration configuration')
	const forbidden = [
		source.FABRIKA_CONTROL_REVISION_PROVISIONING_KEY,
		source.FABRIKA_ZEROPS_SOURCE_RPC_KEY,
		source.FABRIKA_ZEROPS_SOURCE_PROVISIONING_KEY,
		source.FABRIKA_ZEROPS_SOURCE_PREPARED_ARTIFACT_KEY,
		source.FABRIKA_ZEROPS_SOURCE_PUBLISHED_ARTIFACT_KEY,
		source.FABRIKA_DELIVERY_COMPILER_KEY,
		source.FABRIKA_CONTROL_DELEGATION_REFRESH_SECRET,
		source.FABRIKA_IAM_DATA_PROVISIONING_KEY,
		source.FABRIKA_IAM_PROVISIONING_KEY,
		source.FABRIKA_IAM_RPC_KEY,
		source.FABRIKA_ZEROPS_PROXY_IAM_KEY,
		source.FABRIKA_BUILDER_ZEROPS_PUBLISHED_PREPARE_KEY,
	].filter((value): value is string => value !== undefined)
	const evidenceCallers = source.FABRIKA_CONTROL_PUBLISHED_DEPLOYMENT_CALLERS === undefined
		? []
		: parsePublishedDeploymentCallers(source.FABRIKA_CONTROL_PUBLISHED_DEPLOYMENT_CALLERS, [])
	forbidden.push(...evidenceCallers.map(caller => caller.key))
	if (forbidden.includes(key)) throw new Error('published Builder index requires a separate read credential')
	const parsed = parsePublishedDeploymentCallers(callers, [...forbidden, key])
	return {
		RUNTIME_PUBLISHED_REGISTRATION: createRuntimePublishedRegistrationHttp({
			repositories: env.REPOSITORIES,
			callers: parsed,
			forbiddenKeys: [...forbidden, key],
			reader: createBuilderPublishedRegistrationReader({ origin, key }),
		}),
	}
}
