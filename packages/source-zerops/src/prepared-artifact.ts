import { deliveryModelRevisionSha256 } from '@fabrika/control-contract'
import type { BlobStore } from '@fabrika/platform'
import {
	finalizeZeropsRuntimePreviewPlacement,
	parseFabrikaManifest,
	parseZeropsRuntimeAllocationReceipt,
	parseZeropsRuntimeRoleSourceIdentity,
	parseZeropsTrustedEnvironmentContract,
	planZeropsRuntimePlacement,
	zeropsRuntimeAllocationSha256,
} from '@fabrika/provider-zerops'
import type {
	FabrikaManifest,
	ZeropsRuntimeAllocationReceipt,
	ZeropsRuntimePlacementOptions,
	ZeropsRuntimePreviewPlacementBinding,
	ZeropsRuntimeRolePlacementPlan,
	ZeropsRuntimeRoleSourceIdentity,
	ZeropsTrustedEnvironmentContract,
} from '@fabrika/provider-zerops'
import type { ZeropsRuntimeUploadInput, ZeropsRuntimeUploadReceipt, ZeropsTrustedRuntimeUploadReceipt } from '@fabrika/provider-zerops'
import { parseZeropsProxyArtifactBinding, type ZeropsProxyArtifactBinding } from '@fabrika/provider-zerops/proxy-artifact-inspector'
import { parseZeropsCompiledCandidateProbe, ZEROPS_TRUSTED_STARTUP_MANIFEST_PATH } from '@fabrika/provider-zerops/trusted-startup'
import type { ZeropsCompiledCandidateProbe } from '@fabrika/provider-zerops/trusted-startup'
import { createHash } from 'node:crypto'
import { parseZeropsAuthorityInspectionInput } from './authority-inspection'
import type { ZeropsAuthorityInspectionInput } from './authority-inspection'
import { sourceAbortable } from './kernel-repository'
import { mutationIdentifier as placementIdentifier, mutationObject as placementObject } from './mutation-codecs'
import type { SourceMutationStore } from './mutation-store'
import { SourceMutationError } from './mutation-store'
import { createPreparedRoleArchive } from './prepared-archive'
import { validatePreparedRoleBuilds } from './prepared-build'
import { runZeropsPreparedEffect } from './prepared-effect'
import { gzipStream, validateUploadUrl } from './service'
import { safeRepositoryPath } from './tar'
import { materializeZeropsTrustedUpload, type ZeropsTrustedInstallationPort } from './trusted-installation'
import { assertZeropsRegisteredDataPlacement, installZeropsRegisteredData, parseZeropsPreparedDataInstallReceipt } from './trusted-preview'
import type { ZeropsPreparedDataInstallReceipt, ZeropsRegisteredData, ZeropsTrustedPreviewOptions } from './trusted-preview'

export interface ZeropsPrepareArtifactRequest {
	readonly operationId: string
	readonly appId: string
	readonly env: string
	readonly revisionId: string
	readonly revisionDigest: string
	readonly compilationDigest: string
	readonly allocationId: string
	readonly allocationSha256: string
}

export interface ZeropsCheckedCompilationReadRequest extends ZeropsPrepareArtifactRequest {
	readonly checkId?: string
}

export interface ZeropsCheckedCompilation {
	readonly revision: { readonly id: string; readonly digest: string; readonly files: readonly { readonly path: string; readonly content: string }[] }
	readonly modelPaths: readonly string[]
	readonly compiledFiles: readonly { readonly path: string; readonly content: string }[]
	readonly check: {
		readonly checkId: string
		readonly state: 'passed'
		readonly revisionId: string
		readonly revisionDigest: string
		readonly modelDigest: string
		readonly compilationDigest: string
	}
	readonly manifest: FabrikaManifest
	readonly data: {
		readonly datasetId: string
		readonly generation: string
		readonly executionFence: number
		readonly definitionSha256: string
		readonly migration: { readonly path: string; readonly sha256: string }
	}
}

export interface ZeropsPreparedArtifactReceipt {
	readonly request: ZeropsPrepareArtifactRequest
	readonly sourceIdentity: Extract<ZeropsRuntimeRoleSourceIdentity, { kind: 'preview' }>
	readonly descriptorSha256: string
	readonly checkId: string
	readonly modelDigest: string
}

export interface ZeropsPreparedArtifactPort {
	resolvePreparedReceipt(
		sourceIdentity: ZeropsRuntimeRoleSourceIdentity,
		allocationSha256: string,
		signal: AbortSignal,
	): Promise<ZeropsPreparedArtifactReceipt>
	resolveCandidateProbe(
		sourceIdentity: ZeropsRuntimeRoleSourceIdentity,
		allocationSha256: string,
		signal: AbortSignal,
	): Promise<ZeropsCompiledCandidateProbe>
	prepare(request: ZeropsPrepareArtifactRequest, signal: AbortSignal): Promise<ZeropsPreparedArtifactReceipt>
	inspect(request: ZeropsPrepareArtifactRequest, signal: AbortSignal): Promise<
		| { readonly state: 'completed'; readonly receipt: ZeropsPreparedArtifactReceipt }
		| { readonly state: 'not-found' | 'pending' | 'unknown' }
	>
	resolveBinding(
		sourceIdentity: ZeropsRuntimeRoleSourceIdentity,
		allocationSha256: string,
		signal: AbortSignal,
	): Promise<ZeropsRuntimePreviewPlacementBinding>
	resolveManifest(sourceIdentity: ZeropsRuntimeRoleSourceIdentity, allocationSha256: string, signal: AbortSignal): Promise<FabrikaManifest>
	resolveDataRegistration(
		sourceIdentity: ZeropsRuntimeRoleSourceIdentity,
		allocationSha256: string,
		signal: AbortSignal,
	): Promise<ZeropsRegisteredData>
	resolveAuthorityInspection(
		sourceIdentity: ZeropsRuntimeRoleSourceIdentity,
		allocationSha256: string,
		signal: AbortSignal,
	): Promise<ZeropsAuthorityInspectionInput>
	resolveTrustedEnvironment(
		sourceIdentity: ZeropsRuntimeRoleSourceIdentity,
		allocationSha256: string,
		signal: AbortSignal,
	): Promise<ZeropsTrustedEnvironmentContract>
	readonly installData: (input: Parameters<ZeropsRuntimePlacementOptions['installData']>[0]) => Promise<ZeropsPreparedDataInstallReceipt>
	readonly upload: ZeropsRuntimePlacementOptions['upload']
}

export interface ZeropsPreparedArtifactOptions {
	readonly store: SourceMutationStore
	readonly blobs: BlobStore
	/** Loads the immutable Builder revision, trusted compiler output and successful CHECK from private custody. */
	readonly resolveCheckedCompilation: (request: ZeropsCheckedCompilationReadRequest, signal: AbortSignal) => Promise<ZeropsCheckedCompilation>
	/** Read-only completed allocation lookup. This callback must never open an allocation session. */
	readonly resolveAllocationReceipt: (request: ZeropsPrepareArtifactRequest, signal: AbortSignal) => Promise<ZeropsRuntimeAllocationReceipt>
	readonly openDatabase: ZeropsTrustedPreviewOptions['openDatabase']
	readonly uploadFetch?: ZeropsTrustedPreviewOptions['uploadFetch']
	readonly trustedInstallation?: ZeropsTrustedInstallationPort
}

const MAX_BYTES = 8 * 1024 * 1024
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
function digest(value: unknown): string {
	if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw new SourceMutationError('refused')
	return value
}
function equal(left: unknown, right: unknown): boolean {
	return JSON.stringify(left) === JSON.stringify(right)
}

export function parseZeropsPrepareArtifactRequest(value: unknown): ZeropsPrepareArtifactRequest {
	const raw = placementObject(value, [
		'operationId',
		'appId',
		'env',
		'revisionId',
		'revisionDigest',
		'compilationDigest',
		'allocationId',
		'allocationSha256',
	])
	if (typeof raw['operationId'] !== 'string' || raw['operationId'].length > 119) throw new SourceMutationError('refused')
	return {
		operationId: placementIdentifier(raw['operationId']),
		appId: placementIdentifier(raw['appId']),
		env: placementIdentifier(raw['env']),
		revisionId: placementIdentifier(raw['revisionId']),
		revisionDigest: digest(raw['revisionDigest']),
		compilationDigest: digest(raw['compilationDigest']),
		allocationId: placementIdentifier(raw['allocationId']),
		allocationSha256: digest(raw['allocationSha256']),
	}
}

export function parseZeropsCheckedCompilationReadRequest(value: unknown): ZeropsCheckedCompilationReadRequest {
	const raw = placementObject(value, [
		'operationId',
		'appId',
		'env',
		'revisionId',
		'revisionDigest',
		'compilationDigest',
		'allocationId',
		'allocationSha256',
		...(typeof value === 'object' && value !== null && Object.hasOwn(value, 'checkId') ? ['checkId'] : []),
	])
	const { checkId, ...fields } = raw
	const request = parseZeropsPrepareArtifactRequest(fields)
	if (!Object.hasOwn(raw, 'checkId')) return request
	if (typeof checkId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(checkId)) {
		throw new SourceMutationError('refused')
	}
	return { ...request, checkId }
}

function files(value: unknown): { path: string; content: string }[] {
	if (!Array.isArray(value) || value.length > 256) throw new SourceMutationError('refused')
	const parsed = value.map((value: unknown) => {
		const raw = placementObject(value, ['path', 'content']), path = raw['path'], content = raw['content']
		if (typeof path !== 'string' || !safeRepositoryPath(path) || typeof content !== 'string' || Buffer.byteLength(content) > 256 * 1024) {
			throw new SourceMutationError('refused')
		}
		return { path, content }
	})
	if (new Set(parsed.map(file => file.path)).size !== parsed.length) throw new SourceMutationError('refused')
	return parsed
}

export function parseZeropsCheckedCompilation(value: unknown): ZeropsCheckedCompilation {
	const raw = placementObject(value, ['revision', 'modelPaths', 'compiledFiles', 'check', 'manifest', 'data'])
	const revision = placementObject(raw['revision'], ['id', 'digest', 'files'])
	const check = placementObject(raw['check'], ['checkId', 'state', 'revisionId', 'revisionDigest', 'modelDigest', 'compilationDigest'])
	if (check['state'] !== 'passed') throw new SourceMutationError('forbidden')
	const data = placementObject(raw['data'], ['datasetId', 'generation', 'executionFence', 'definitionSha256', 'migration'])
	const migration = placementObject(data['migration'], ['path', 'sha256']), path = migration['path'], executionFence = data['executionFence']
	const modelPaths = raw['modelPaths']
	if (
		typeof path !== 'string' || !safeRepositoryPath(path) || !path.endsWith('.sql') || !Array.isArray(modelPaths)
		|| modelPaths.length > 256 || typeof executionFence !== 'number' || !Number.isSafeInteger(executionFence) || executionFence < 1
		|| executionFence > 2147483647
	) throw new SourceMutationError('refused')
	const paths = modelPaths.map((path: unknown) => {
		if (typeof path !== 'string' || !safeRepositoryPath(path)) throw new SourceMutationError('refused')
		return path
	})
	return {
		revision: { id: placementIdentifier(revision['id']), digest: digest(revision['digest']), files: files(revision['files']) },
		modelPaths: paths,
		compiledFiles: files(raw['compiledFiles']),
		check: {
			checkId: placementIdentifier(check['checkId']),
			state: 'passed',
			revisionId: placementIdentifier(check['revisionId']),
			revisionDigest: digest(check['revisionDigest']),
			modelDigest: digest(check['modelDigest']),
			compilationDigest: digest(check['compilationDigest']),
		},
		manifest: parseFabrikaManifest(raw['manifest']),
		data: {
			datasetId: placementIdentifier(data['datasetId']),
			generation: digest(data['generation']),
			executionFence,
			definitionSha256: digest(data['definitionSha256']),
			migration: { path, sha256: digest(migration['sha256']) },
		},
	}
}

async function verify(
	request: ZeropsPrepareArtifactRequest,
	evidence: ZeropsCheckedCompilation,
	allocation: ZeropsRuntimeAllocationReceipt,
): Promise<void> {
	if (
		evidence.revision.id !== request.revisionId || evidence.revision.digest !== request.revisionDigest
		|| evidence.check.revisionId !== request.revisionId || evidence.check.revisionDigest !== request.revisionDigest
		|| evidence.check.compilationDigest !== request.compilationDigest || hash(JSON.stringify(evidence.compiledFiles)) !== request.compilationDigest
		|| await deliveryModelRevisionSha256(evidence.revision.files) !== evidence.check.modelDigest
		|| !equal([...evidence.modelPaths].sort(), evidence.revision.files.map(file => file.path).sort())
		|| evidence.compiledFiles.some(file => evidence.modelPaths.includes(file.path))
		|| allocation.request.allocationId !== request.allocationId || allocation.request.roles.revisionId !== request.revisionId
		|| allocation.request.appId !== request.appId || allocation.request.env !== request.env
		|| zeropsRuntimeAllocationSha256(allocation) !== request.allocationSha256
		|| evidence.manifest.app.id !== request.appId || evidence.manifest.app.env !== request.env
	) throw new SourceMutationError('forbidden')
	const descriptor = evidence.compiledFiles.find(file => file.path === 'zerops.yaml'),
		migration = evidence.compiledFiles.find(file => file.path === evidence.data.migration.path)
	if (
		!descriptor || descriptor.content !== evidence.manifest.target.sourceDescriptor.contents
		|| hash(descriptor.content) !== evidence.manifest.target.sourceDescriptor.sha256
		|| !migration || hash(migration.content) !== evidence.data.migration.sha256
	) throw new SourceMutationError('refused')
	validatePreparedRoleBuilds(evidence, allocation)
	authorityInspection(evidence, allocation)
}

function authorityInspection(evidence: ZeropsCheckedCompilation, allocation: ZeropsRuntimeAllocationReceipt): ZeropsAuthorityInspectionInput {
	const metadata = evidence.compiledFiles.find(file => file.path === '.fabrika/placement.json')
	if (!metadata) throw new SourceMutationError('refused')
	const raw: unknown = JSON.parse(metadata.content)
	if (typeof raw !== 'object' || raw === null || !('authorityInspection' in raw)) throw new SourceMutationError('refused')
	const input = parseZeropsAuthorityInspectionInput(raw.authorityInspection)
	if (
		input.target.appId !== allocation.request.appId || input.target.environment !== allocation.request.env
		|| input.target.revisionId !== evidence.revision.id
		|| input.target.datasetId !== evidence.data.datasetId
	) throw new SourceMutationError('forbidden')
	return input
}

export function parseZeropsPreparedArtifactReceipt(value: unknown): ZeropsPreparedArtifactReceipt {
	const raw = placementObject(value, ['request', 'sourceIdentity', 'descriptorSha256', 'checkId', 'modelDigest'])
	const request = parseZeropsPrepareArtifactRequest(raw['request']), sourceIdentity = parseZeropsRuntimeRoleSourceIdentity(raw['sourceIdentity'])
	if (
		sourceIdentity.kind !== 'preview' || sourceIdentity.revisionId !== request.revisionId
		|| sourceIdentity.compilationDigest !== request.compilationDigest
	) throw new SourceMutationError('refused')
	return {
		request,
		sourceIdentity,
		descriptorSha256: digest(raw['descriptorSha256']),
		checkId: placementIdentifier(raw['checkId']),
		modelDigest: digest(raw['modelDigest']),
	}
}

export function createZeropsPreparedArtifactPort(options: ZeropsPreparedArtifactOptions): ZeropsPreparedArtifactPort & {
	resolveProxyArtifactBinding(
		identity: ZeropsRuntimeRoleSourceIdentity,
		allocationSha256: string,
		signal: AbortSignal,
	): Promise<ZeropsProxyArtifactBinding>
} {
	const operation = (request: ZeropsPrepareArtifactRequest) => `prepared-${request.operationId}`
	const key = (digest: string) => `zerops/prepared/${digest}`
	const readJson = async (body: ReadableStream<unknown>, signal: AbortSignal): Promise<unknown> => {
		const reader = body.getReader(), chunks: Uint8Array[] = []
		let size = 0
		try {
			for (;;) {
				const item = await sourceAbortable(reader.read(), signal)
				if (item.done) break
				if (!(item.value instanceof Uint8Array)) throw new SourceMutationError('refused')
				size += item.value.byteLength
				if (size > MAX_BYTES) throw new SourceMutationError('refused')
				chunks.push(item.value)
			}
			const bytes = new Uint8Array(size)
			let offset = 0
			for (const chunk of chunks) {
				bytes.set(chunk, offset)
				offset += chunk.byteLength
			}
			return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
		} finally {
			void reader.cancel().catch(() => {})
			reader.releaseLock()
		}
	}
	const load = async (identity: ZeropsRuntimeRoleSourceIdentity, allocationSha256: string, signal: AbortSignal) => {
		const sourceIdentity = parseZeropsRuntimeRoleSourceIdentity(identity)
		if (sourceIdentity.kind !== 'preview') throw new SourceMutationError('refused')
		const object = await sourceAbortable(options.blobs.get(key(sourceIdentity.preparedArtifactSha256)), signal)
		if (!object) throw new SourceMutationError('unavailable')
		const rawText = placementObject(await readJson(object.body, signal), ['text']), text = rawText['text']
		if (typeof text !== 'string' || hash(text) !== sourceIdentity.preparedArtifactSha256) throw new SourceMutationError('refused')
		const raw = placementObject(JSON.parse(text), ['request', 'compilation', 'allocation'])
		const request = parseZeropsPrepareArtifactRequest(raw['request']),
			evidence = parseZeropsCheckedCompilation(raw['compilation']),
			allocation = parseZeropsRuntimeAllocationReceipt(raw['allocation'])
		if (
			request.allocationSha256 !== allocationSha256 || request.revisionId !== sourceIdentity.revisionId
			|| request.compilationDigest !== sourceIdentity.compilationDigest
		) throw new SourceMutationError('forbidden')
		const row = await options.store.read(operation(request))
		if (row?.state !== 'complete' || row.receipt === null) throw new SourceMutationError('outcome-unknown')
		const receipt = parseZeropsPreparedArtifactReceipt(JSON.parse(row.receipt))
		if (!equal(receipt.sourceIdentity, sourceIdentity) || !equal(receipt.request, request)) throw new SourceMutationError('forbidden')
		const live = parseZeropsCheckedCompilation(await options.resolveCheckedCompilation({ ...request, checkId: receipt.checkId }, signal))
		const currentAllocation = parseZeropsRuntimeAllocationReceipt(await options.resolveAllocationReceipt(request, signal))
		if (!equal(live, evidence) || !equal(currentAllocation, allocation)) throw new SourceMutationError('forbidden')
		await verify(request, evidence, allocation)
		if (
			receipt.descriptorSha256 !== evidence.manifest.target.sourceDescriptor.sha256 || receipt.checkId !== evidence.check.checkId
			|| receipt.modelDigest !== evidence.check.modelDigest
		) throw new SourceMutationError('forbidden')
		const binding = finalizeZeropsRuntimePreviewPlacement(allocation, { sourceIdentity, sourceDescriptorSha256: receipt.descriptorSha256 })
		const plan = planZeropsRuntimePlacement(evidence.manifest, binding)
		return { request, evidence, allocation, receipt, binding, plan }
	}
	const forPlan = async (plan: ZeropsRuntimeRolePlacementPlan, signal: AbortSignal) => {
		const loaded = await load(plan.sourceIdentity, plan.runtimeRoles.allocationSha256, signal)
		if (!equal(loaded.plan, plan)) throw new SourceMutationError('forbidden')
		return loaded
	}
	async function upload(input: ZeropsRuntimeUploadInput & { readonly role: 'trusted' }): Promise<ZeropsTrustedRuntimeUploadReceipt>
	async function upload(input: ZeropsRuntimeUploadInput & { readonly role: 'generated' }): Promise<ZeropsRuntimeUploadReceipt>
	async function upload(input: ZeropsRuntimeUploadInput): Promise<ZeropsRuntimeUploadReceipt | ZeropsTrustedRuntimeUploadReceipt>
	async function upload(input: ZeropsRuntimeUploadInput): Promise<ZeropsRuntimeUploadReceipt | ZeropsTrustedRuntimeUploadReceipt> {
		const loaded = await forPlan(input.plan, input.signal)
		if (
			!equal(input.source.sourceIdentity, loaded.receipt.sourceIdentity) || !equal(input.source.repository, loaded.allocation.request.repository)
			|| input.source.githubInstallationId !== undefined || input.descriptorSha256 !== loaded.receipt.descriptorSha256
			|| input.state.trustedServiceId !== loaded.allocation.trustedServiceId || input.state.generatedServiceId !== loaded.allocation.generatedServiceId
			|| input.state.trustedProjectId !== loaded.binding.trustedProjectId || input.state.executionProjectId !== loaded.binding.executionProjectId
			|| !input.appVersionId || input.appVersionId !== (input.role === 'trusted' ? input.state.trustedVersionId : input.state.generatedVersionId)
		) throw new SourceMutationError('forbidden')
		validateUploadUrl(input.uploadUrl)
		const roles = validatePreparedRoleBuilds(loaded.evidence, loaded.allocation)
		const all = [...loaded.evidence.compiledFiles, ...loaded.evidence.revision.files]
		if (all.some(file => file.path === ZEROPS_TRUSTED_STARTUP_MANIFEST_PATH)) throw new SourceMutationError('refused')
		const selected = [...roles[input.role].files, { path: 'zerops.yaml', sha256: loaded.receipt.descriptorSha256 }].map(expected => {
			const file = all.find(file => file.path === expected.path)
			if (!file || hash(file.content) !== expected.sha256) throw new SourceMutationError('refused')
			return file
		})
		if (input.role === 'trusted') {
			if (!options.trustedInstallation) throw new SourceMutationError('unavailable')
			const environment = await resolveTrustedEnvironment(input.plan.sourceIdentity, input.plan.runtimeRoles.allocationSha256, input.signal)
			if (environment.formatVersion !== 2 || environment.mode !== 'full') throw new SourceMutationError('forbidden')
			const registration = await resolveDataRegistration(input.plan.sourceIdentity, input.plan.runtimeRoles.allocationSha256, input.signal)
			const installation = await options.trustedInstallation.prepare(input, {
				registration,
				preparedReceipt: loaded.receipt,
				probe: await resolveCandidateProbe(input.plan.sourceIdentity, input.plan.runtimeRoles.allocationSha256, input.signal),
			})
			const archive = createPreparedRoleArchive(selected, installation.manifest)
			try {
				const bytes = await materializeZeropsTrustedUpload(archive.body, input.signal)
				await archive.completed
				return await options.trustedInstallation.upload(input, installation, bytes, registration)
			} finally {
				archive.dispose()
			}
		}
		return runZeropsPreparedEffect({
			store: options.store,
			kind: 'upload',
			resource: `prepared-upload:${input.appVersionId}`,
			intent: {
				sourceIdentity: loaded.receipt.sourceIdentity,
				allocationSha256: loaded.request.allocationSha256,
				role: input.role,
				appVersionId: input.appVersionId,
				descriptorSha256: input.descriptorSha256,
			},
			signal: input.signal,
			parse(value) {
				const raw = placementObject(value, ['appVersionId', 'sourceIdentity', 'descriptorSha256'])
				if (
					raw['appVersionId'] !== input.appVersionId || !equal(raw['sourceIdentity'], loaded.receipt.sourceIdentity)
					|| raw['descriptorSha256'] !== loaded.receipt.descriptorSha256
				) throw new SourceMutationError('forbidden')
				return { appVersionId: input.appVersionId, sourceIdentity: loaded.receipt.sourceIdentity, descriptorSha256: loaded.receipt.descriptorSha256 }
			},
			async dispatch() {
				const archive = createPreparedRoleArchive(selected)
				try {
					const signal = AbortSignal.any([input.signal, AbortSignal.timeout(10 * 60_000)])
					const response = await sourceAbortable(
						(options.uploadFetch ?? fetch)(input.uploadUrl, {
							method: 'PUT',
							body: gzipStream(archive.body),
							redirect: 'error',
							duplex: 'half',
							signal,
							headers: { 'content-type': 'application/octet-stream' },
						}),
						signal,
					)
					void response.body?.cancel().catch(() => {})
					archive.dispose()
					await archive.completed
					if (!response.ok) throw new SourceMutationError('outcome-unknown')
					signal.throwIfAborted()
					return { appVersionId: input.appVersionId, sourceIdentity: loaded.receipt.sourceIdentity, descriptorSha256: loaded.receipt.descriptorSha256 }
				} catch {
					throw new SourceMutationError('outcome-unknown')
				} finally {
					archive.dispose()
				}
			},
		})
	}
	async function resolveCandidateProbe(identity: ZeropsRuntimeRoleSourceIdentity, allocationSha256: string, signal: AbortSignal) {
		const loaded = await load(identity, allocationSha256, signal)
		const metadata = loaded.evidence.compiledFiles.find(file => file.path === '.fabrika/placement.json')
		if (!metadata) throw new SourceMutationError('unavailable')
		const raw: unknown = JSON.parse(metadata.content)
		if (typeof raw !== 'object' || raw === null || !('candidateProbe' in raw)) throw new SourceMutationError('unavailable')
		const probe = parseZeropsCompiledCandidateProbe(raw.candidateProbe)
		if (!equal(probe.inspectionInput, authorityInspection(loaded.evidence, loaded.allocation))) throw new SourceMutationError('forbidden')
		return probe
	}
	async function resolveTrustedEnvironment(identity: ZeropsRuntimeRoleSourceIdentity, allocationSha256: string, signal: AbortSignal) {
		const loaded = await load(identity, allocationSha256, signal)
		const metadata = loaded.evidence.compiledFiles.find(file => file.path === '.fabrika/placement.json')
		if (!metadata) throw new SourceMutationError('unavailable')
		const raw: unknown = JSON.parse(metadata.content)
		if (typeof raw !== 'object' || raw === null || !('trustedEnvironment' in raw)) throw new SourceMutationError('unavailable')
		return parseZeropsTrustedEnvironmentContract(raw.trustedEnvironment)
	}
	async function resolveDataRegistration(
		identity: ZeropsRuntimeRoleSourceIdentity,
		allocationSha256: string,
		signal: AbortSignal,
	): Promise<ZeropsRegisteredData> {
		const loaded = await load(identity, allocationSha256, signal), evidence = loaded.evidence
		const migration = evidence.compiledFiles.find(file => file.path === evidence.data.migration.path)
		if (!migration) throw new SourceMutationError('refused')
		const roles = validatePreparedRoleBuilds(evidence, loaded.allocation)
		return {
			...evidence.data,
			placement: loaded.binding,
			schema: evidence.manifest.app.schema,
			migration: { ...evidence.data.migration, contents: migration.content },
			files: { trusted: roles.trusted.files, generated: roles.generated.files },
		}
	}
	return {
		upload,
		resolveCandidateProbe,
		resolveTrustedEnvironment,
		resolveDataRegistration,
		async resolvePreparedReceipt(identity, allocationSha256, signal) {
			return (await load(identity, allocationSha256, signal)).receipt
		},
		async inspect(raw, signal) {
			const request = parseZeropsPrepareArtifactRequest(raw)
			const row = await options.store.read(operation(request))
			signal.throwIfAborted()
			if (!row) return { state: 'not-found' }
			if (row.requestDigest !== hash(JSON.stringify({ kind: 'zerops-prepared-artifact', request }))) throw new SourceMutationError('conflict')
			if (row.state === 'intent') return { state: 'pending' }
			if (row.state !== 'complete' || row.receipt === null) return { state: 'unknown' }
			const receipt = parseZeropsPreparedArtifactReceipt(JSON.parse(row.receipt))
			await load(receipt.sourceIdentity, request.allocationSha256, signal)
			return { state: 'completed', receipt }
		},
		async prepare(raw, signal) {
			const request = parseZeropsPrepareArtifactRequest(raw)
			const prior = await options.store.read(operation(request))
			if (prior) {
				if (prior.requestDigest !== hash(JSON.stringify({ kind: 'zerops-prepared-artifact', request }))) throw new SourceMutationError('conflict')
				if (prior.state === 'complete' && prior.receipt !== null) {
					const receipt = parseZeropsPreparedArtifactReceipt(JSON.parse(prior.receipt))
					if (!equal(receipt.request, request)) throw new SourceMutationError('conflict')
					return (await load(receipt.sourceIdentity, request.allocationSha256, signal)).receipt
				}
				if (prior.state !== 'intent' || prior.workerId !== null) throw new SourceMutationError('outcome-unknown')
			}
			const evidence = parseZeropsCheckedCompilation(await options.resolveCheckedCompilation(request, signal))
			const allocation = parseZeropsRuntimeAllocationReceipt(await options.resolveAllocationReceipt(request, signal))
			await verify(request, evidence, allocation)
			const text = JSON.stringify({ request, compilation: evidence, allocation })
			if (Buffer.byteLength(text) > MAX_BYTES) throw new SourceMutationError('refused')
			const sourceIdentity: Extract<ZeropsRuntimeRoleSourceIdentity, { kind: 'preview' }> = {
				kind: 'preview',
				revisionId: request.revisionId,
				compilationDigest: request.compilationDigest,
				preparedArtifactSha256: hash(text),
			}
			const binding = finalizeZeropsRuntimePreviewPlacement(allocation, {
				sourceIdentity,
				sourceDescriptorSha256: evidence.manifest.target.sourceDescriptor.sha256,
			})
			planZeropsRuntimePlacement(evidence.manifest, binding)
			const reserved = await options.store.reserve(operation(request), `prepared:${request.appId}/${request.env}/${request.revisionId}`, {
				kind: 'zerops-prepared-artifact',
				request,
			})
			if (reserved.state === 'complete' && reserved.receipt !== null) {
				const receipt = parseZeropsPreparedArtifactReceipt(JSON.parse(reserved.receipt))
				if (!equal(receipt.request, request)) throw new SourceMutationError('conflict')
				const loaded = await load(receipt.sourceIdentity, request.allocationSha256, signal)
				return loaded.receipt
			}
			if (reserved.state !== 'intent' || reserved.workerId !== null) throw new SourceMutationError('outcome-unknown')
			const workerId = crypto.randomUUID()
			const claimed = await options.store.claim(operation(request), workerId)
			try {
				if (claimed.state !== 'intent') throw new SourceMutationError('outcome-unknown')
				await options.store.prepareDispatch(operation(request), workerId)
				signal.throwIfAborted()
				await sourceAbortable(options.blobs.put(key(sourceIdentity.preparedArtifactSha256), text), signal)
				const stored = await sourceAbortable(options.blobs.get(key(sourceIdentity.preparedArtifactSha256)), signal)
				if (!stored) throw new SourceMutationError('outcome-unknown')
				const storedText = placementObject(await readJson(stored.body, signal), ['text'])
				if (storedText['text'] !== text) throw new SourceMutationError('outcome-unknown')
				const receipt = {
					request,
					sourceIdentity,
					descriptorSha256: evidence.manifest.target.sourceDescriptor.sha256,
					checkId: evidence.check.checkId,
					modelDigest: evidence.check.modelDigest,
				}
				await options.store.save(operation(request), workerId, 'complete', null, receipt)
				return receipt
			} catch {
				throw new SourceMutationError('outcome-unknown')
			} finally {
				await options.store.release(operation(request), workerId)
			}
		},
		async resolveBinding(identity, allocationSha256, signal) {
			return (await load(identity, allocationSha256, signal)).binding
		},
		async resolveManifest(identity, allocationSha256, signal) {
			return (await load(identity, allocationSha256, signal)).evidence.manifest
		},
		async resolveAuthorityInspection(identity, allocationSha256, signal) {
			const loaded = await load(identity, allocationSha256, signal)
			return authorityInspection(loaded.evidence, loaded.allocation)
		},
		async resolveProxyArtifactBinding(identity, allocationSha256, signal) {
			const loaded = await load(identity, allocationSha256, signal)
			const metadata = loaded.evidence.compiledFiles.find(file => file.path === '.fabrika/placement.json')
			if (!metadata) throw new SourceMutationError('unavailable')
			const raw: unknown = JSON.parse(metadata.content)
			if (typeof raw !== 'object' || raw === null || !('proxyArtifactBinding' in raw)) throw new SourceMutationError('unavailable')
			const binding = parseZeropsProxyArtifactBinding(raw.proxyArtifactBinding)
			if (binding.projectId !== loaded.allocation.request.trustedProjectId || binding.proxyServiceId !== loaded.allocation.request.proxyServiceId) {
				throw new SourceMutationError('forbidden')
			}
			return binding
		},
		async installData(input) {
			const loaded = await forPlan(input.plan, input.signal), evidence = loaded.evidence
			const migration = evidence.compiledFiles.find(file => file.path === evidence.data.migration.path)
			if (!migration) throw new SourceMutationError('refused')
			const roles = validatePreparedRoleBuilds(evidence, loaded.allocation)
			const registration: ZeropsRegisteredData = {
				...evidence.data,
				placement: loaded.binding,
				schema: evidence.manifest.app.schema,
				migration: { ...evidence.data.migration, contents: migration.content },
				files: { trusted: roles.trusted.files, generated: roles.generated.files },
			}
			assertZeropsRegisteredDataPlacement(registration, input.state)
			if (!equal(input.schema, registration.schema)) throw new SourceMutationError('forbidden')
			return runZeropsPreparedEffect({
				store: options.store,
				kind: 'install',
				resource: `prepared-install:${loaded.allocation.postgresServiceId}`,
				intent: {
					sourceIdentity: loaded.receipt.sourceIdentity,
					allocationSha256: loaded.request.allocationSha256,
					postgresServiceId: loaded.allocation.postgresServiceId,
					migrationSha256: evidence.data.migration.sha256,
				},
				signal: input.signal,
				parse: parseZeropsPreparedDataInstallReceipt,
				dispatch: () => installZeropsRegisteredData(registration, input, options.openDatabase),
			})
		},
	}
}
