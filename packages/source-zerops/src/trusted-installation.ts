import type { ZeropsCandidateEnrollment, ZeropsRuntimePlacementOptions } from '@fabrika/provider-zerops'
import {
	parseZeropsRuntimeVersionAssignment,
	parseZeropsTrustedStartupManifest,
	ZEROPS_TRUSTED_STARTUP_MANIFEST_MAX_BYTES,
} from '@fabrika/provider-zerops/trusted-startup'
import type {
	ZeropsCompiledCandidateProbe,
	ZeropsRuntimeVersionAssignment,
	ZeropsTrustedStartupManifest,
} from '@fabrika/provider-zerops/trusted-startup'
import { createHash } from 'node:crypto'
import { sourceAbortable } from './kernel-repository'
import { mutationObject } from './mutation-codecs'
import { sourceMutationDigest, SourceMutationError, type SourceMutationStore } from './mutation-store'
import type { ZeropsPreparedArtifactReceipt } from './prepared-artifact'
import { runZeropsPreparedEffect } from './prepared-effect'
import { gzipStream, validateUploadUrl } from './service'
import type { ZeropsRegisteredData, ZeropsTrustedPreviewOptions } from './trusted-preview'

type UploadInput = Parameters<ZeropsRuntimePlacementOptions['upload']>[0]
type ProbeInput = Parameters<ZeropsRuntimePlacementOptions['probe']>[0]

export interface ZeropsTrustedInstallationEvidence {
	readonly registration: ZeropsRegisteredData
	readonly preparedReceipt: ZeropsPreparedArtifactReceipt
	readonly probe: ZeropsCompiledCandidateProbe
}

export interface ZeropsTrustedInstallation {
	readonly assignment: ZeropsRuntimeVersionAssignment
	readonly preparedReceipt: ZeropsPreparedArtifactReceipt
	readonly manifest: ZeropsTrustedStartupManifest
}

export function zeropsTrustedInstallationOperationId(trustedServiceId: string, trustedVersionId: string): string {
	return `trusted-installation-${sourceMutationDigest({ trustedServiceId, trustedVersionId })}`
}

const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right)
const sha256 = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')

function expectedCandidate(input: ProbeInput, data: ZeropsRegisteredData) {
	const placement = data.placement, roles = placement.runtimeRoles, allocation = placement.allocation
	return {
		appId: placement.appId,
		env: placement.env,
		repository: placement.repository,
		sourceIdentity: input.plan.sourceIdentity,
		sourceDescriptorSha256: input.plan.sourceDescriptorSha256,
		allocationSha256: roles.allocationSha256,
		trustedProjectId: placement.trustedProjectId,
		executionProjectId: placement.executionProjectId,
		trustedServiceId: allocation.trustedServiceId,
		postgresServiceId: allocation.postgresServiceId,
		generatedServiceId: allocation.generatedServiceId,
		trustedHostname: roles.trusted,
		generatedHostname: roles.generated,
		trustedVersionId: input.state.trustedVersionId,
		generatedVersionId: input.state.generatedVersionId,
	}
}

function validateInstallation(input: ProbeInput, evidence: ZeropsTrustedInstallationEvidence, installation: ZeropsTrustedInstallation): void {
	const { assignment, manifest } = installation, placement = evidence.registration.placement, state = input.state
	if (
		!same(assignment.placement, placement) || assignment.attemptId !== state.attemptId || manifest.attemptId !== state.attemptId
		|| assignment.trustedVersionId !== state.trustedVersionId || assignment.generatedVersionId !== state.generatedVersionId
		|| state.trustedProjectId !== placement.trustedProjectId || state.executionProjectId !== placement.executionProjectId
		|| state.trustedServiceId !== placement.allocation.trustedServiceId || state.generatedServiceId !== placement.allocation.generatedServiceId
		|| state.postgresServiceId !== placement.allocation.postgresServiceId
		|| !same(installation.preparedReceipt, evidence.preparedReceipt) || !same(manifest.candidate, expectedCandidate(input, evidence.registration))
		|| !same(manifest.inspection.input, evidence.probe.inspectionInput) || !same(manifest.health, evidence.probe.health)
		|| !same(manifest.kernel, {
			datasetId: evidence.registration.datasetId,
			revisionId: placement.runtimeRoles.revisionId,
			generation: evidence.registration.generation,
			executionFence: evidence.registration.executionFence,
			definitionDigest: evidence.registration.definitionSha256,
		})
	) throw new SourceMutationError('conflict')
}

function digest(value: unknown): string {
	if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw new SourceMutationError('refused')
	return value
}

function parseInstallationIntent(value: unknown) {
	const { kind, input } = mutationObject(value, ['kind', 'input'])
	if (kind !== 'zerops-prepared-upload') throw new SourceMutationError('conflict')
	const { assignment, preparedReceipt, manifest: manifestInput, installationManifestSha256, trustedUploadSha256 } = mutationObject(
		input,
		['assignment', 'preparedReceipt', 'manifest', 'installationManifestSha256', 'trustedUploadSha256'],
	)
	const manifest = parseZeropsTrustedStartupManifest(manifestInput)
	if (digest(installationManifestSha256) !== sha256(JSON.stringify(manifest))) throw new SourceMutationError('conflict')
	return {
		assignment: parseZeropsRuntimeVersionAssignment(assignment),
		preparedReceipt,
		manifest,
		installationManifestSha256: digest(installationManifestSha256),
		trustedUploadSha256: digest(trustedUploadSha256),
	}
}

function parseUploadReceipt(value: unknown, manifest: ZeropsTrustedStartupManifest, manifestSha256: string, uploadSha256: string) {
	const { appVersionId, sourceIdentity, descriptorSha256, installationManifestSha256, trustedUploadSha256 } = mutationObject(
		value,
		['appVersionId', 'sourceIdentity', 'descriptorSha256', 'installationManifestSha256', 'trustedUploadSha256'],
	)
	if (
		appVersionId !== manifest.candidate.trustedVersionId || !same(sourceIdentity, manifest.candidate.sourceIdentity)
		|| descriptorSha256 !== manifest.candidate.sourceDescriptorSha256
		|| installationManifestSha256 !== manifestSha256 || trustedUploadSha256 !== uploadSha256
	) throw new SourceMutationError('conflict')
	return {
		appVersionId: manifest.candidate.trustedVersionId,
		sourceIdentity: manifest.candidate.sourceIdentity,
		descriptorSha256: manifest.candidate.sourceDescriptorSha256,
		installationManifestSha256: manifestSha256,
		trustedUploadSha256: uploadSha256,
	}
}

export async function materializeZeropsTrustedUpload(body: ReadableStream<Uint8Array<ArrayBuffer>>, signal: AbortSignal) {
	const maxBytes = 8 * 1024 * 1024
	let expandedBytes = 0
	const bounded = body.pipeThrough(
		new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
			transform(chunk, controller) {
				expandedBytes += chunk.byteLength
				if (expandedBytes > maxBytes) throw new SourceMutationError('refused')
				controller.enqueue(chunk)
			},
		}),
	)
	const reader = gzipStream(bounded).getReader(), chunks: Uint8Array<ArrayBuffer>[] = []
	let size = 0
	try {
		for (;;) {
			const chunk = await sourceAbortable(reader.read(), signal)
			if (chunk.done) break
			size += chunk.value.byteLength
			if (size > maxBytes) throw new SourceMutationError('refused')
			chunks.push(chunk.value)
		}
		const bytes = new Uint8Array(size)
		let offset = 0
		for (const chunk of chunks) {
			bytes.set(chunk, offset)
			offset += chunk.byteLength
		}
		return bytes
	} finally {
		void reader.cancel().catch(() => {})
		reader.releaseLock()
	}
}

export function createZeropsTrustedInstallationPort(options: {
	readonly store: SourceMutationStore
	readonly resolveVersionAssignment: (input: UploadInput, signal: AbortSignal) => Promise<ZeropsRuntimeVersionAssignment>
	readonly resolveInspection: (
		registration: ZeropsRegisteredData,
		signal: AbortSignal,
	) => Promise<{ readonly registrationId: string; readonly enrollment: ZeropsCandidateEnrollment }>
	readonly uploadFetch?: ZeropsTrustedPreviewOptions['uploadFetch']
}) {
	const read = async (input: ProbeInput, evidence: ZeropsTrustedInstallationEvidence) => {
		const operationId = zeropsTrustedInstallationOperationId(input.state.trustedServiceId, input.state.trustedVersionId)
		const row = await options.store.read(operationId)
		input.signal.throwIfAborted()
		if (row === null) return null
		const value: unknown = JSON.parse(row.intent)
		if (sourceMutationDigest(value) !== row.requestDigest || row.resource !== operationId) throw new SourceMutationError('conflict')
		const intent = parseInstallationIntent(value)
		const installation = { ...intent, preparedReceipt: evidence.preparedReceipt }
		if (!same(intent.preparedReceipt, evidence.preparedReceipt)) throw new SourceMutationError('conflict')
		validateInstallation(input, evidence, installation)
		return { row, intent, installation }
	}
	return {
		async prepare(input: UploadInput, evidence: ZeropsTrustedInstallationEvidence): Promise<ZeropsTrustedInstallation> {
			if (input.role !== 'trusted' || input.appVersionId !== input.state.trustedVersionId) throw new SourceMutationError('forbidden')
			const prior = await read(input, evidence)
			const assignment = parseZeropsRuntimeVersionAssignment(await options.resolveVersionAssignment(input, input.signal))
			if (
				!same(assignment.placement, evidence.registration.placement) || assignment.attemptId !== input.state.attemptId
				|| assignment.trustedVersionId !== input.state.trustedVersionId || assignment.generatedVersionId !== input.state.generatedVersionId
			) throw new SourceMutationError('conflict')
			if (prior !== null) {
				if (!same(prior.installation.assignment, assignment)) throw new SourceMutationError('conflict')
				if (prior.row.state === 'complete' && prior.row.receipt !== null) {
					parseUploadReceipt(
						JSON.parse(prior.row.receipt),
						prior.intent.manifest,
						prior.intent.installationManifestSha256,
						prior.intent.trustedUploadSha256,
					)
				} else if (prior.row.state !== 'intent' || prior.row.workerId !== null) {
					throw new SourceMutationError('outcome-unknown')
				}
				return prior.installation
			}
			const data = evidence.registration
			const inspection = await options.resolveInspection(data, input.signal)
			const manifest = parseZeropsTrustedStartupManifest({
				formatVersion: 1,
				attemptId: input.state.attemptId,
				candidate: expectedCandidate(input, data),
				kernel: {
					datasetId: data.datasetId,
					revisionId: data.placement.runtimeRoles.revisionId,
					generation: data.generation,
					executionFence: data.executionFence,
					definitionDigest: data.definitionSha256,
				},
				enrollment: inspection.enrollment,
				inspection: { registrationId: inspection.registrationId, input: evidence.probe.inspectionInput },
				health: evidence.probe.health,
			})
			const installation = { assignment, preparedReceipt: evidence.preparedReceipt, manifest }
			if (new TextEncoder().encode(JSON.stringify(manifest)).byteLength > ZEROPS_TRUSTED_STARTUP_MANIFEST_MAX_BYTES) {
				throw new SourceMutationError('refused')
			}
			validateInstallation(input, evidence, installation)
			return installation
		},
		async upload(input: UploadInput, installation: ZeropsTrustedInstallation, bytes: Uint8Array<ArrayBuffer>, registration: ZeropsRegisteredData) {
			validateUploadUrl(input.uploadUrl)
			const operationId = zeropsTrustedInstallationOperationId(input.state.trustedServiceId, input.state.trustedVersionId)
			const installationManifestSha256 = sha256(JSON.stringify(installation.manifest)), trustedUploadSha256 = sha256(bytes)
			return runZeropsPreparedEffect({
				store: options.store,
				kind: 'upload',
				operationId,
				resource: operationId,
				intent: { ...installation, installationManifestSha256, trustedUploadSha256 },
				signal: input.signal,
				parse: value => parseUploadReceipt(value, installation.manifest, installationManifestSha256, trustedUploadSha256),
				async dispatch() {
					const inspection = await options.resolveInspection(registration, input.signal)
					if (
						inspection.registrationId !== installation.manifest.inspection.registrationId || !same(inspection.enrollment, installation.manifest.enrollment)
					) {
						throw new SourceMutationError('forbidden')
					}
					const signal = AbortSignal.any([input.signal, AbortSignal.timeout(10 * 60_000)])
					const response = await sourceAbortable(
						(options.uploadFetch ?? fetch)(input.uploadUrl, {
							method: 'PUT',
							body: bytes,
							duplex: 'half',
							redirect: 'error',
							signal,
							headers: { 'content-type': 'application/octet-stream' },
						}),
						signal,
					)
					void response.body?.cancel().catch(() => {})
					if (!response.ok) throw new SourceMutationError('outcome-unknown')
					return {
						appVersionId: input.appVersionId,
						sourceIdentity: input.plan.sourceIdentity,
						descriptorSha256: input.descriptorSha256,
						installationManifestSha256,
						trustedUploadSha256,
					}
				},
			})
		},
		async inspect(input: ProbeInput, evidence: ZeropsTrustedInstallationEvidence): Promise<ZeropsTrustedStartupManifest> {
			const prior = await read(input, evidence)
			if (prior?.row.state !== 'complete' || prior.row.receipt === null) throw new SourceMutationError('outcome-unknown')
			parseUploadReceipt(JSON.parse(prior.row.receipt), prior.intent.manifest, prior.intent.installationManifestSha256, prior.intent.trustedUploadSha256)
			return prior.intent.manifest
		},
	}
}

export type ZeropsTrustedInstallationPort = ReturnType<typeof createZeropsTrustedInstallationPort>
