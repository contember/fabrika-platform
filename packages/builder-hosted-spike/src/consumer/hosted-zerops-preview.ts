import type { FetchLike, IamRpc } from '@fabrika/auth'
import { z } from 'zod'
import { privateRpcOrigin, withPrivateRpcDeadline } from '../../../auth/src/private-rpc-http'
import { runtimeProxyArtifactBindingLookupSchema, runtimeProxyArtifactBindingSchema } from '../../../control/src/runtime-preview-contract'
import { readBoundedBody } from '../../../data-core/src/data-http'
import { parseZeropsRuntimeAllocationReceipt, type ZeropsRuntimeAllocationReceipt } from '../../../provider-zerops/src/runtime-placement'
import type { BuilderBinding } from '../bindings'
import { hostedCandidateSchema, type HostedPreviewPort, type HostedZeropsAllocationPort } from '../hosted-lifecycle-contracts'
import type { HostedZeropsProxyArtifactBindingReader } from '../hosted-zerops-proxy-artifact-contract'
import { BuilderError } from '../model'
import type { SqlBuilderStore } from '../persistence/repository'
import type { TrustedCompilerOptions } from '../trusted-compiler'
import { type HostedBuilderConfiguration, hostedCompilerKeySchema } from './hosted-config'
import { createHostedRuntimeForwarder } from './hosted-forwarding'
import type { HostedRevisionProvisioner } from './hosted-provisioning'

export const hostedZeropsRuntimeCallerSchema = z.object({
	bindingId: z.uuid(),
	origin: z.string().transform(value => privateRpcOrigin(value, 'Invalid private runtime preview origin')),
	key: hostedCompilerKeySchema,
}).strict()
export type HostedZeropsRuntimeCaller = z.infer<typeof hostedZeropsRuntimeCallerSchema>
export const hostedZeropsRuntimeCallersJsonSchema = z.string().min(2).max(131_072).transform((value, context) => {
	try {
		const parsed: unknown = JSON.parse(value)
		return z.array(hostedZeropsRuntimeCallerSchema).min(1).max(100).parse(parsed)
	} catch {
		context.addIssue({ code: 'custom', message: 'Configure strict private Zerops runtime callers' })
		return z.NEVER
	}
})

const envelopeSchema = z.object({ result: z.unknown() }).strict()
const observationSchema = z.object({
	state: z.enum(['not-found', 'pending', 'healthy', 'unhealthy', 'unknown']),
	candidate: hostedCandidateSchema.nullable(),
}).strict()
const allocationObservationSchema = z.discriminatedUnion('state', [
	z.object({ state: z.literal('completed'), receipt: z.unknown().transform(parseZeropsRuntimeAllocationReceipt) }).strict(),
	z.object({ state: z.enum(['not-found', 'pending', 'unknown']) }).strict(),
])

export function createHttpHostedZeropsPreview(options: {
	store: SqlBuilderStore
	config: HostedBuilderConfiguration
	callers: readonly HostedZeropsRuntimeCaller[]
	provisioner: HostedRevisionProvisioner
	iam: IamRpc
	issuer: string
	fetch?: FetchLike
}): {
	preview: HostedPreviewPort
	zeropsAllocation: HostedZeropsAllocationPort
	resolveZeropsAllocation: NonNullable<TrustedCompilerOptions['resolveZeropsAllocation']>
	proxyArtifactBindings: HostedZeropsProxyArtifactBindingReader
} {
	const transport = options.fetch ?? fetch
	const forward = createHostedRuntimeForwarder(options)
	const callers = options.callers.map(value => hostedZeropsRuntimeCallerSchema.parse(value))
	const registrations = options.config.registrations.filter(registration => registration.deployment.provider === 'zerops')
	if (
		callers.length !== registrations.length || new Set(callers.map(caller => caller.bindingId)).size !== callers.length
		|| registrations.some(registration => !callers.some(caller => caller.bindingId === registration.binding.id))
	) {
		throw new Error('Private runtime preview callers do not match the hosted Zerops bindings')
	}
	function caller(binding: BuilderBinding) {
		const configured = callers.find(caller => caller.bindingId === binding.id)
		const registration = registrations.find(registration => registration.binding.id === binding.id)
		if (!configured || !registration || JSON.stringify(registration.binding) !== JSON.stringify(binding)) {
			throw new BuilderError('Private runtime binding changed.', 503)
		}
		return { configured, registration }
	}
	async function exchange(binding: BuilderBinding, action: string, input: object, signal: AbortSignal): Promise<unknown> {
		const { configured } = caller(binding)
		try {
			return await withPrivateRpcDeadline(120_000, signal, async signal => {
				const body = JSON.stringify(input)
				if (new TextEncoder().encode(body).byteLength > 16_384) throw new Error()
				const response = await transport(`${configured.origin}/private/runtime-preview/${action}`, {
					method: 'POST',
					headers: { authorization: `Bearer ${configured.key}`, 'content-type': 'application/json' },
					body,
					signal,
					redirect: 'manual',
					credentials: 'omit',
				})
				try {
					if (
						response.status !== 200 || response.redirected
						|| response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json'
					) throw new Error()
					const bytes = await readBoundedBody(response.body, 1_048_576, signal)
					const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
					return envelopeSchema.parse(value).result
				} finally {
					if (!response.body?.locked) await response.body?.cancel().catch(() => {})
				}
			})
		} catch {
			throw new BuilderError('Private runtime preview requires durable recovery.', 503)
		}
	}
	async function binding(projectId: string) {
		const metadata = await options.store.binding(projectId)
		if (!metadata) throw new BuilderError('Preview binding unavailable.', 503)
		caller(metadata.binding)
		return metadata.binding
	}
	function allocation(value: unknown, configured: BuilderBinding, revisionId: string, operationId?: string): ZeropsRuntimeAllocationReceipt {
		const receipt = parseZeropsRuntimeAllocationReceipt(value)
		if (
			receipt.request.appId !== configured.application.appId || receipt.request.env !== configured.application.environment
			|| receipt.request.roles.revisionId !== revisionId || operationId !== undefined && receipt.request.allocationId !== operationId
		) {
			throw new BuilderError('Private runtime allocation identity changed.', 503)
		}
		return receipt
	}
	function candidate(value: unknown, configured: BuilderBinding, identity: Parameters<HostedPreviewPort['inspect']>[0]) {
		const parsed = hostedCandidateSchema.parse(value)
		const { reference: _reference, url, runtime: _runtime, ...actual } = parsed
		if (
			JSON.stringify(actual) !== JSON.stringify(hostedCandidateSchema.omit({ reference: true, url: true, runtime: true }).parse(identity))
			|| url !== `https://${caller(configured).registration.deployment.publicHost}/`
		) throw new BuilderError('Private runtime candidate identity changed.', 503)
		return parsed
	}
	return {
		proxyArtifactBindings: {
			async resolveProxyArtifactBinding(input, signal) {
				try {
					const lookup = runtimeProxyArtifactBindingLookupSchema.parse(input)
					const configured = registrations.find(registration => registration.binding.id === lookup.bindingId)
					if (
						configured?.deployment.provider !== 'zerops'
						|| configured.binding.application.appId !== lookup.appId || configured.binding.application.environment !== lookup.env
						|| JSON.stringify(configured.deployment.proxyArtifactBinding) !== JSON.stringify(lookup.proxyArtifactBinding)
					) throw new Error()
					const result = runtimeProxyArtifactBindingSchema.parse(
						await exchange(configured.binding, 'proxy-artifact-binding', lookup, signal),
					)
					if (JSON.stringify(result) !== JSON.stringify(lookup.proxyArtifactBinding)) throw new Error()
					return result
				} catch {
					throw new BuilderError('Private runtime proxy artifact binding changed.', 503)
				}
			},
		},
		resolveZeropsAllocation: async (binding, revision, signal) =>
			allocation(
				await exchange(binding, 'allocation', {
					bindingId: binding.id,
					projectId: revision.projectId,
					revisionId: revision.id,
					revisionDigest: revision.digest,
				}, signal),
				binding,
				revision.id,
			),
		zeropsAllocation: {
			allocate: async input =>
				allocation(
					await exchange(input.binding, 'allocate', { bindingId: input.binding.id, ...input.identity }, input.signal),
					input.binding,
					input.identity.revisionId,
					input.identity.operationId,
				),
			async inspect(input) {
				const result = allocationObservationSchema.parse(
					await exchange(input.binding, 'inspect-allocation', { bindingId: input.binding.id, ...input.identity }, input.signal),
				)
				return result.state === 'completed'
					? { state: 'completed', receipt: allocation(result.receipt, input.binding, input.identity.revisionId, input.identity.operationId) }
					: result
			},
		},
		preview: {
			async prepare(input) {
				await options.provisioner.enroll(input)
				return candidate(
					await exchange(input.binding, 'prepare', { bindingId: input.binding.id, ...input.identity }, input.signal),
					input.binding,
					input.identity,
				)
			},
			async inspect(identity, signal) {
				const configured = await binding(identity.projectId)
				const result = observationSchema.parse(await exchange(configured, 'inspect', { bindingId: configured.id, ...identity }, signal))
				if (result.state === 'healthy' && result.candidate === null) throw new BuilderError('Private runtime selected receipt missing.', 503)
				return { state: result.state, candidate: result.candidate === null ? null : candidate(result.candidate, configured, identity) }
			},
			async stop(_candidate, signal) {
				signal.throwIfAborted()
				throw new BuilderError('Runtime retirement requires a positive authority and dispatch closure receipt.', 503)
			},
			async forward(selected, request) {
				const configured = await binding(selected.projectId)
				const { reference: _reference, url: _url, runtime: _runtime, ...identity } = hostedCandidateSchema.parse(selected)
				candidate(selected, configured, identity)
				const observed = observationSchema.parse(await exchange(configured, 'inspect', { bindingId: configured.id, ...identity }, request.signal))
				if (
					observed.state !== 'healthy' || observed.candidate === null
					|| JSON.stringify(candidate(observed.candidate, configured, identity)) !== JSON.stringify(selected)
				) {
					throw new BuilderError('Private runtime preview is no longer selected.', 503)
				}
				return forward({ origin: new URL(selected.url).origin, appId: configured.application.appId }, request)
			},
		},
	}
}
