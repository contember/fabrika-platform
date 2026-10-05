import type { FetchLike, IamRpc } from '@fabrika/auth'
import {
	type NativeProbeRoutingReceipt,
	type NativeProbeRoutingState,
	type NativeRuntimeRolloutApproval,
	type NativeRuntimeRolloutWorkflow,
	parseNativeRuntimeRolloutApproval,
} from '@fabrika/provider-cloudflare/runtime-rollout-native/root'
import { withPrivateRpcDeadline } from '../../../auth/src/private-rpc-http'
import type { CandidateProof, RolloutRecord } from '../../../provider-cloudflare/src/runtime-rollout-contract'
import { nativeCanonical } from '../../../provider-cloudflare/src/runtime-rollout-native'
import type { BuilderBinding } from '../bindings'
import type { HostedCloudflareArtifactCompiler } from '../hosted-cloudflare-artifacts'
import { type HostedCandidate, hostedCandidateSchema, type HostedPreviewInput, type HostedPreviewPort } from '../hosted-lifecycle-contracts'
import { BuilderError } from '../model'
import type { SqlBuilderStore } from '../persistence/repository'
import type { HostedBuilderConfiguration } from './hosted-config'
import { createHostedRuntimeForwarder } from './hosted-forwarding'
import type { HostedRevisionProvisioner } from './hosted-provisioning'

export function createNativeHostedPreview(options: {
	store: SqlBuilderStore
	config: HostedBuilderConfiguration
	compiler: HostedCloudflareArtifactCompiler
	provisioner: HostedRevisionProvisioner
	iam: IamRpc
	issuer: string
	workflow(binding: BuilderBinding): NativeRuntimeRolloutWorkflow
	currentVersion(binding: BuilderBinding, signal: AbortSignal): Promise<string>
	verifyRouting(binding: BuilderBinding, receipt: NativeProbeRoutingReceipt, signal: AbortSignal): Promise<CandidateProof>
	fetch?: FetchLike
}): HostedPreviewPort {
	const forward = createHostedRuntimeForwarder(options)
	function registration(binding: BuilderBinding) {
		const value = options.config.registrations.find(value => value.binding.id === binding.id)
		if (value?.deployment.provider !== 'cloudflare' || JSON.stringify(value.binding) !== JSON.stringify(binding)) {
			throw new BuilderError('Native runtime binding changed.', 503)
		}
		return value
	}
	async function binding(projectId: string) {
		const metadata = await options.store.binding(projectId)
		if (!metadata) throw new BuilderError('Native preview binding unavailable.', 503)
		registration(metadata.binding)
		return metadata.binding
	}
	function approval(value: unknown, binding: BuilderBinding, identity: HostedPreviewInput['identity']): NativeRuntimeRolloutApproval {
		const parsed = parseNativeRuntimeRolloutApproval(value)
		registration(binding)
		if (
			parsed.reference !== identity.operationId || parsed.operation !== identity.operationId || parsed.revision !== identity.revisionId
			|| parsed.sourceDigest !== identity.revisionDigest || parsed.compilationDigest !== identity.compilationDigest
			|| parsed.appId !== binding.application.appId || parsed.environment !== binding.application.environment
			|| parsed.registration.logicalDatasetId !== identity.datasetId
		) throw new BuilderError('Native runtime approval identity changed.', 503)
		return parsed
	}
	async function candidate(
		record: RolloutRecord,
		approved: NativeRuntimeRolloutApproval,
		configured: BuilderBinding,
		identity: HostedPreviewInput['identity'],
		routing: NativeProbeRoutingState | null,
		signal: AbortSignal,
	): Promise<HostedCandidate> {
		if (
			record.pending || record.completed !== 8 || !record.proxy || !record.trusted || !record.generated || !record.proof || !record.datasetId
			|| record.intent.operation !== identity.operationId || record.intent.revision !== identity.revisionId
			|| record.proof.operation !== identity.operationId
			|| record.proof.datasetId !== record.datasetId || record.proof.actionModelDigest !== approved.registration.actionModelDigest
			|| record.proof.iamGeneration !== approved.registration.iamGeneration
			|| record.proof.revision !== identity.revisionId || record.proof.trustedVersion !== record.trusted.version
			|| record.proof.generatedVersion !== record.generated.version || record.selectedVersion !== record.proxy.version
			|| record.trusted.digest !== approved.trusted.digest || record.generated.digest !== approved.generated.digest
			|| record.proxy.digest !== approved.proxy.digest
		) {
			throw new BuilderError('Native runtime selection requires durable recovery.', 503)
		}
		const receipt = routing?.receipt
		if (
			!receipt || routing.pending || receipt.scope !== record.intent.scope || receipt.proxyName !== record.intent.proxyName
			|| receipt.operation !== identity.operationId || receipt.candidate.operation !== identity.operationId
			|| nativeCanonical(receipt.candidate.registration) !== nativeCanonical(approved.registration)
			|| receipt.candidate.datasetId !== record.datasetId || nativeCanonical(receipt.candidate.trusted) !== nativeCanonical(record.trusted)
			|| nativeCanonical(receipt.candidate.generated) !== nativeCanonical(record.generated)
			|| nativeCanonical(await options.verifyRouting(configured, receipt, signal)) !== nativeCanonical(record.proof)
			|| await options.currentVersion(configured, signal) !== record.selectedVersion
		) {
			throw new BuilderError('Native runtime live probe identity changed.', 503)
		}
		return hostedCandidateSchema.parse({
			...identity,
			reference: approved.reference,
			url: `https://${registration(configured).deployment.publicHost}/`,
			runtime: 'trusted-generated-data-v1',
		})
	}
	const preview: HostedPreviewPort = {
		async prepare(input) {
			try {
				return await withPrivateRpcDeadline(120_000, input.signal, async signal => {
					const connected = await options.provisioner.enroll({ ...input, signal })
					const approved = approval(await options.compiler.prepareApproval({ ...input, signal }, connected), input.binding, input.identity)
					const workflow = options.workflow(input.binding)
					const handle = await workflow.prepare(approved.reference, signal)
					const record = await workflow.run(handle, signal)
					const status = await workflow.inspect(handle, signal)
					if (status.state !== 'selected') throw new BuilderError('Native runtime selection requires durable recovery.', 503)
					return candidate(record, approved, input.binding, input.identity, status.routing, signal)
				})
			} catch {
				throw new BuilderError('Native preview requires durable recovery.', 503)
			}
		},
		async inspect(identity, signal) {
			try {
				return await withPrivateRpcDeadline<Awaited<ReturnType<HostedPreviewPort['inspect']>>>(120_000, signal, async signal => {
					const configured = await binding(identity.projectId)
					const inspected = await options.compiler.inspect(identity.operationId, signal)
					if (inspected.state !== 'ready') {
						return { state: inspected.state === 'withdrawn' ? 'unhealthy' : inspected.state, candidate: null }
					}
					const approved = approval(inspected.approval, configured, identity)
					const workflow = options.workflow(configured)
					const handle = await workflow.handle(approved.reference)
					let status = await workflow.inspect(handle, signal)
					if (status.routing?.pending) return { state: 'unknown', candidate: null }
					if (status.state === 'not-found') {
						const prepared = await workflow.prepare(approved.reference, signal)
						if (nativeCanonical(prepared) !== nativeCanonical(handle)) throw new BuilderError('Native runtime recovery admission changed.', 503)
						status = await workflow.inspect(handle, signal)
					}
					if (status.routing?.pending || status.record?.pending) return { state: 'unknown', candidate: null }
					if (status.state === 'ready' && status.record !== null) {
						await workflow.run(handle, signal)
						status = await workflow.inspect(handle, signal)
					}
					if (status.state !== 'selected' || status.record === null) return { state: 'unknown', candidate: null }
					return { state: 'healthy', candidate: await candidate(status.record, approved, configured, identity, status.routing, signal) }
				})
			} catch {
				return { state: 'unknown', candidate: null }
			}
		},
		async stop(selected, signal) {
			await options.compiler.withdraw(selected.reference, signal)
			throw new BuilderError('Native runtime retirement requires a positive authority and dispatch closure receipt.', 503)
		},
		async forward(selected, request) {
			const configured = await binding(selected.projectId)
			const { reference: _reference, url: _url, runtime: _runtime, ...identity } = hostedCandidateSchema.parse(selected)
			const status = await preview.inspect(identity, request.signal)
			if (status.state !== 'healthy' || status.candidate === null || JSON.stringify(status.candidate) !== JSON.stringify(selected)) {
				throw new BuilderError('Native preview is no longer selected.', 503)
			}
			return forward({ origin: `https://${registration(configured).deployment.publicHost}`, appId: configured.application.appId }, request)
		},
	}
	return preview
}
