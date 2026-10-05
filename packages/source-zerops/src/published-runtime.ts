import {
	parseFabrikaManifest,
	parseZeropsRuntimePlacementBinding,
	parseZeropsRuntimeRoleSourceIdentity,
	planZeropsRuntimePlacement,
} from '@fabrika/provider-zerops'
import type {
	FabrikaManifest,
	ZeropsRuntimePlacementBinding,
	ZeropsRuntimePlacementOptions,
	ZeropsRuntimeRoleSourceIdentity,
	ZeropsRuntimeUploadInput,
	ZeropsRuntimeUploadReceipt,
	ZeropsTrustedRuntimeUploadReceipt,
} from '@fabrika/provider-zerops'
import { ZEROPS_TRUSTED_STARTUP_MANIFEST_PATH } from '@fabrika/provider-zerops/trusted-startup'
import { mutationIdentifier, mutationObject } from './mutation-codecs'
import { SourceMutationError } from './mutation-store'
import type { SourceMutationStore } from './mutation-store'
import type { ZeropsPreparedArtifactPort } from './prepared-artifact'
import { runZeropsPreparedEffect } from './prepared-effect'
import { validateUploadUrl } from './service'
import { safeRepositoryPath } from './tar'
import { materializeZeropsTrustedUpload, type ZeropsTrustedInstallationPort } from './trusted-installation'
import {
	assertZeropsRegisteredDataPlacement,
	createZeropsTrustedPreviewCollaborators,
	inspectZeropsRegisteredData,
	parseZeropsPreparedDataInstallReceipt,
} from './trusted-preview'
import type { ZeropsTrustedPreviewOptions, ZeropsTrustedPreviewRegistration } from './trusted-preview'

export interface ZeropsPublishedRuntimeRegistration {
	readonly registration: ZeropsTrustedPreviewRegistration
	readonly manifest: FabrikaManifest
	readonly sourceGeneration: string
	readonly preparedSourceIdentity: Extract<ZeropsRuntimeRoleSourceIdentity, { kind: 'preview' }>
}

export interface ZeropsPublishedRuntimeArtifactPort
	extends Pick<ZeropsPreparedArtifactPort, 'resolveManifest' | 'resolveDataRegistration' | 'installData' | 'upload'>
{
	resolveBinding(identity: ZeropsRuntimeRoleSourceIdentity, allocationSha256: string, signal: AbortSignal): Promise<ZeropsRuntimePlacementBinding>
	resolveRegistration(
		identity: ZeropsRuntimeRoleSourceIdentity,
		allocationSha256: string,
		signal: AbortSignal,
	): Promise<ZeropsPublishedRuntimeRegistration>
}

function digest(value: unknown): string {
	if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw new SourceMutationError('refused')
	return value
}

export function parseZeropsPublishedRuntimeRegistration(value: unknown): ZeropsPublishedRuntimeRegistration {
	const raw = mutationObject(value, ['registration', 'manifest', 'sourceGeneration', 'preparedSourceIdentity'])
	const preparedSourceIdentity = parseZeropsRuntimeRoleSourceIdentity(raw['preparedSourceIdentity'])
	if (preparedSourceIdentity.kind !== 'preview') throw new SourceMutationError('refused')
	const registration = mutationObject(raw['registration'], [
		'placement',
		'schema',
		'datasetId',
		'generation',
		'executionFence',
		'definitionSha256',
		'migration',
		'files',
		'privateSourceBinding',
	])
	const placement = parseZeropsRuntimePlacementBinding(registration['placement']), manifest = parseFabrikaManifest(raw['manifest'])
	const migration = mutationObject(registration['migration'], ['path', 'contents', 'sha256']),
		listed = mutationObject(registration['files'], ['trusted', 'generated'])
	const path = migration['path'], contents = migration['contents'], executionFence = registration['executionFence']
	if (
		typeof path !== 'string' || !safeRepositoryPath(path) || typeof contents !== 'string' || Buffer.byteLength(contents) > 256 * 1024
		|| typeof executionFence !== 'number' || !Number.isSafeInteger(executionFence) || executionFence < 1 || executionFence > 2147483647
		|| JSON.stringify(registration['schema'] ?? null) !== JSON.stringify(manifest.app.schema ?? null)
	) throw new SourceMutationError('refused')
	const parseFiles = (value: unknown) => {
		if (!Array.isArray(value) || value.length === 0 || value.length > 256) throw new SourceMutationError('refused')
		return value.map((value: unknown) => {
			const raw = mutationObject(value, ['path', 'sha256']), path = raw['path']
			if (typeof path !== 'string' || !safeRepositoryPath(path)) throw new SourceMutationError('refused')
			return { path, sha256: digest(raw['sha256']) }
		})
	}
	const privateBinding = mutationObject(registration['privateSourceBinding'], ['connectionId', 'installationId']),
		installationId = privateBinding['installationId']
	if (typeof installationId !== 'number' || !Number.isSafeInteger(installationId) || installationId < 1) throw new SourceMutationError('refused')
	planZeropsRuntimePlacement(manifest, placement)
	if (preparedSourceIdentity.revisionId !== placement.runtimeRoles.revisionId) throw new SourceMutationError('forbidden')
	return {
		manifest,
		sourceGeneration: digest(raw['sourceGeneration']),
		preparedSourceIdentity,
		registration: {
			placement,
			schema: manifest.app.schema,
			datasetId: mutationIdentifier(registration['datasetId']),
			generation: digest(registration['generation']),
			executionFence,
			definitionSha256: digest(registration['definitionSha256']),
			migration: { path, contents, sha256: digest(migration['sha256']) },
			files: { trusted: parseFiles(listed['trusted']), generated: parseFiles(listed['generated']) },
			privateSourceBinding: { connectionId: mutationIdentifier(privateBinding['connectionId']), installationId },
		},
	}
}

export function createZeropsPublishedRuntimeArtifactPort(options: {
	readonly store: SourceMutationStore
	readonly preparedArtifacts: ZeropsPreparedArtifactPort
	readonly resolveRegistration: (
		identity: Extract<ZeropsRuntimeRoleSourceIdentity, { kind: 'published' }>,
		allocationSha256: string,
		signal: AbortSignal,
	) => Promise<ZeropsPublishedRuntimeRegistration>
	readonly repository: ZeropsTrustedPreviewOptions['repository']
	readonly openDatabase: ZeropsTrustedPreviewOptions['openDatabase']
	readonly uploadFetch?: ZeropsTrustedPreviewOptions['uploadFetch']
	readonly trustedInstallation?: ZeropsTrustedInstallationPort
}): ZeropsPublishedRuntimeArtifactPort {
	const load = async (identity: ZeropsRuntimeRoleSourceIdentity, allocationSha256: string, signal: AbortSignal) => {
		if (identity.kind !== 'published') throw new SourceMutationError('refused')
		const result = await options.resolveRegistration(identity, allocationSha256, signal)
		const placement = parseZeropsRuntimePlacementBinding(result.registration.placement)
		if (placement.commitSha !== identity.commitSha || placement.runtimeRoles.allocationSha256 !== allocationSha256) {
			throw new SourceMutationError('forbidden')
		}
		const manifest = parseFabrikaManifest(result.manifest)
		planZeropsRuntimePlacement(manifest, placement)
		digest(result.sourceGeneration)
		return { ...result, manifest }
	}
	const collaborators = (registration: ZeropsTrustedPreviewRegistration) =>
		createZeropsTrustedPreviewCollaborators({
			resolveRegistration: async () => registration,
			repository: options.repository,
			openDatabase: options.openDatabase,
			...(options.uploadFetch === undefined ? {} : { uploadFetch: options.uploadFetch }),
		})
	const forInput = async (input: Pick<Parameters<ZeropsRuntimePlacementOptions['installData']>[0], 'plan' | 'state' | 'signal'>) => {
		const result = await load(input.plan.sourceIdentity, input.plan.runtimeRoles.allocationSha256, input.signal)
		if (JSON.stringify(planZeropsRuntimePlacement(result.manifest, result.registration.placement)) !== JSON.stringify(input.plan)) {
			throw new SourceMutationError('forbidden')
		}
		assertZeropsRegisteredDataPlacement(result.registration, input.state)
		return result.registration
	}
	async function upload(input: ZeropsRuntimeUploadInput & { readonly role: 'trusted' }): Promise<ZeropsTrustedRuntimeUploadReceipt>
	async function upload(input: ZeropsRuntimeUploadInput & { readonly role: 'generated' }): Promise<ZeropsRuntimeUploadReceipt>
	async function upload(input: ZeropsRuntimeUploadInput): Promise<ZeropsRuntimeUploadReceipt | ZeropsTrustedRuntimeUploadReceipt>
	async function upload(input: ZeropsRuntimeUploadInput): Promise<ZeropsRuntimeUploadReceipt | ZeropsTrustedRuntimeUploadReceipt> {
		const registration = await forInput(input)
		const installationId = registration.privateSourceBinding?.installationId ?? registration.githubInstallationId
		if (
			JSON.stringify(input.source.sourceIdentity) !== JSON.stringify(input.plan.sourceIdentity)
			|| JSON.stringify(input.source.repository) !== JSON.stringify(input.plan.repository)
			|| input.descriptorSha256 !== input.plan.sourceDescriptorSha256
			|| (input.role !== 'trusted' && input.role !== 'generated')
			|| !input.appVersionId || input.appVersionId !== (input.role === 'trusted' ? input.state.trustedVersionId : input.state.generatedVersionId)
			|| (input.source.githubInstallationId !== undefined && input.source.githubInstallationId !== installationId)
			|| [...registration.files.trusted, ...registration.files.generated].some(file => file.path === ZEROPS_TRUSTED_STARTUP_MANIFEST_PATH)
		) throw new SourceMutationError('forbidden')
		validateUploadUrl(input.uploadUrl)
		if (input.role === 'trusted') {
			if (!options.trustedInstallation || input.plan.sourceIdentity.kind !== 'published') throw new SourceMutationError('unavailable')
			const resolved = await load(input.plan.sourceIdentity, input.plan.runtimeRoles.allocationSha256, input.signal)
			const preparedIdentity = resolved.preparedSourceIdentity, sha = input.plan.runtimeRoles.allocationSha256
			const environment = await options.preparedArtifacts.resolveTrustedEnvironment(preparedIdentity, sha, input.signal)
			if (environment.mode !== 'full' || environment.formatVersion !== 2) throw new SourceMutationError('forbidden')
			const preparedData = await options.preparedArtifacts.resolveDataRegistration(preparedIdentity, sha, input.signal)
			if (
				preparedData.datasetId !== registration.datasetId || preparedData.generation !== registration.generation
				|| preparedData.executionFence !== registration.executionFence || preparedData.definitionSha256 !== registration.definitionSha256
				|| JSON.stringify(preparedData.files) !== JSON.stringify(registration.files)
				|| JSON.stringify(preparedData.placement.allocation) !== JSON.stringify(registration.placement.allocation)
				|| JSON.stringify(preparedData.migration) !== JSON.stringify(registration.migration)
			) throw new SourceMutationError('forbidden')
			const installation = await options.trustedInstallation.prepare(input, {
				registration,
				preparedReceipt: await options.preparedArtifacts.resolvePreparedReceipt(preparedIdentity, sha, input.signal),
				probe: await options.preparedArtifacts.resolveCandidateProbe(preparedIdentity, sha, input.signal),
			})
			const signal = AbortSignal.any([input.signal, AbortSignal.timeout(10 * 60_000)])
			const archive = await options.repository.archive({
				repository: input.plan.repository,
				commitSha: input.plan.sourceIdentity.commitSha,
				descriptorSha256: input.descriptorSha256,
				files: registration.files.trusted,
				trustedStartupManifest: JSON.stringify(installation.manifest),
				...(registration.privateSourceBinding === undefined
					? installationId === undefined ? {} : { githubInstallationId: installationId }
					: { privateBinding: registration.privateSourceBinding }),
				signal,
			})
			try {
				const bytes = await materializeZeropsTrustedUpload(archive.body, signal)
				const summary = await archive.completed
				if (summary.commitSha !== input.plan.sourceIdentity.commitSha || summary.descriptorSha256 !== input.descriptorSha256) {
					throw new SourceMutationError('forbidden')
				}
				return await options.trustedInstallation.upload(input, installation, bytes, registration)
			} finally {
				archive.dispose()
			}
		}
		return runZeropsPreparedEffect({
			store: options.store,
			kind: 'upload',
			resource: `published-upload:${input.appVersionId}`,
			intent: {
				sourceIdentity: input.plan.sourceIdentity,
				allocationSha256: input.plan.runtimeRoles.allocationSha256,
				appVersionId: input.appVersionId,
				role: input.role,
				descriptorSha256: input.descriptorSha256,
			},
			signal: input.signal,
			parse(value) {
				const raw = mutationObject(value, ['appVersionId', 'sourceIdentity', 'descriptorSha256'])
				if (
					raw['appVersionId'] !== input.appVersionId || raw['descriptorSha256'] !== input.descriptorSha256
					|| JSON.stringify(raw['sourceIdentity']) !== JSON.stringify(input.plan.sourceIdentity)
				) throw new SourceMutationError('forbidden')
				return { appVersionId: input.appVersionId, descriptorSha256: input.descriptorSha256, sourceIdentity: input.plan.sourceIdentity }
			},
			dispatch: () =>
				collaborators(registration).upload({
					...input,
					source: { ...input.source, ...(installationId === undefined ? {} : { githubInstallationId: installationId }) },
				}),
		})
	}
	return {
		upload,
		resolveRegistration: load,
		async resolveBinding(identity, allocationSha256, signal) {
			return (await load(identity, allocationSha256, signal)).registration.placement
		},
		async resolveManifest(identity, allocationSha256, signal) {
			return (await load(identity, allocationSha256, signal)).manifest
		},
		async resolveDataRegistration(identity, allocationSha256, signal) {
			return (await load(identity, allocationSha256, signal)).registration
		},
		async installData(input) {
			const registration = await forInput(input)
			if (JSON.stringify(input.schema) !== JSON.stringify(registration.schema)) throw new SourceMutationError('forbidden')
			const resolved = await load(input.plan.sourceIdentity, input.plan.runtimeRoles.allocationSha256, input.signal)
			const prepared = await options.preparedArtifacts.resolveDataRegistration(
				resolved.preparedSourceIdentity,
				input.plan.runtimeRoles.allocationSha256,
				input.signal,
			)
			if (
				prepared.datasetId !== registration.datasetId || prepared.generation !== registration.generation
				|| prepared.executionFence !== registration.executionFence
				|| prepared.definitionSha256 !== registration.definitionSha256 || JSON.stringify(prepared.migration) !== JSON.stringify(registration.migration)
				|| JSON.stringify(prepared.files) !== JSON.stringify(registration.files)
				|| JSON.stringify(prepared.placement.allocation) !== JSON.stringify(registration.placement.allocation)
			) throw new SourceMutationError('forbidden')
			return runZeropsPreparedEffect({
				store: options.store,
				kind: 'install',
				resource: `published-install:${registration.placement.allocation.postgresServiceId}`,
				intent: {
					sourceIdentity: input.plan.sourceIdentity,
					allocationSha256: input.plan.runtimeRoles.allocationSha256,
					migrationSha256: registration.migration.sha256,
				},
				signal: input.signal,
				parse: parseZeropsPreparedDataInstallReceipt,
				async dispatch() {
					const receipt = await inspectZeropsRegisteredData(prepared, input.signal, options.openDatabase)
					return { ...receipt, sourceIdentity: input.plan.sourceIdentity }
				},
			})
		},
	}
}
