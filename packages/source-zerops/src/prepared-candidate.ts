import type { SqlDatabase } from '@fabrika/platform'
import {
	parseZeropsCandidateEnrollment,
	parseZeropsRuntimeRolePlacementBinding,
	planZeropsRuntimePlacement,
	zeropsRuntimePlacementSourceIdentity,
} from '@fabrika/provider-zerops'
import type {
	FabrikaManifest,
	ZeropsApi,
	ZeropsCandidateEnrollment,
	ZeropsCandidateRegistration,
	ZeropsRuntimePlacementOptions,
	ZeropsRuntimeRolePlacementBinding,
	ZeropsRuntimeRoleSourceIdentity,
} from '@fabrika/provider-zerops'
import { mutationIdentifier, mutationObject } from './mutation-codecs'
import { SourceMutationError } from './mutation-store'
import type { ZeropsPreparedArtifactPort } from './prepared-artifact'
import type { ZeropsTrustedInstallationPort } from './trusted-installation'
import type { ZeropsRegisteredData } from './trusted-preview'

export const ZEROPS_PREPARED_CANDIDATE_MIGRATIONS = Object.freeze([{
	bundle: 'source-zerops-prepared-candidates',
	filename: '0001_prepared_candidates.sql',
	statements: [`CREATE TABLE IF NOT EXISTS source_zerops_prepared_candidates (
		app_id TEXT NOT NULL, env TEXT NOT NULL, revision_id TEXT NOT NULL, source_generation TEXT NOT NULL,
		candidate_json TEXT NOT NULL, PRIMARY KEY(app_id, env, revision_id, source_generation)
	)`],
}, {
	bundle: 'source-zerops-prepared-candidates',
	filename: '0002_candidate_upstreams.sql',
	statements: [
		`CREATE TABLE IF NOT EXISTS source_zerops_candidate_upstreams (
		app_id TEXT NOT NULL, env TEXT NOT NULL, upstream TEXT NOT NULL, revision_id TEXT NOT NULL, source_generation TEXT NOT NULL,
		PRIMARY KEY(app_id, env, upstream, revision_id, source_generation)
	)`,
	],
}])

export interface ZeropsSelectedUpstreamLookup {
	readonly appId: string
	readonly env: string
	readonly upstream: string
}

export interface ZeropsPreparedCandidateLookup {
	readonly appId: string
	readonly env: string
	readonly revisionId: string
	readonly sourceGeneration: string
	readonly migrationSha256: string
}

export interface ZeropsPreparedSelectionCandidate {
	readonly placement: ZeropsRuntimeRolePlacementBinding
	readonly trustedVersionId: string
	readonly generatedVersionId: string
	readonly datasetId: string
	readonly generation: string
	readonly sourceGeneration: string
	readonly executionFence: number
	readonly definitionSha256: string
	readonly migrationSha256: string
}

function digest(value: unknown): string {
	if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw new SourceMutationError('refused')
	return value
}
export function parseZeropsPreparedSelectionCandidate(value: unknown): ZeropsPreparedSelectionCandidate {
	const raw = mutationObject(value, [
		'placement',
		'trustedVersionId',
		'generatedVersionId',
		'datasetId',
		'generation',
		'sourceGeneration',
		'executionFence',
		'definitionSha256',
		'migrationSha256',
	])
	const placement = parseZeropsRuntimeRolePlacementBinding(raw['placement']), executionFence = raw['executionFence']
	const identity = zeropsRuntimePlacementSourceIdentity(placement)
	if (
		typeof executionFence !== 'number' || !Number.isSafeInteger(executionFence) || executionFence < 1 || executionFence > 2147483647
		|| (identity.kind === 'preview' && raw['sourceGeneration'] !== identity.preparedArtifactSha256)
	) throw new SourceMutationError('refused')
	return {
		placement,
		executionFence,
		trustedVersionId: mutationIdentifier(raw['trustedVersionId']),
		generatedVersionId: mutationIdentifier(raw['generatedVersionId']),
		datasetId: mutationIdentifier(raw['datasetId']),
		generation: digest(raw['generation']),
		sourceGeneration: digest(raw['sourceGeneration']),
		definitionSha256: digest(raw['definitionSha256']),
		migrationSha256: digest(raw['migrationSha256']),
	}
}

export function createZeropsPreparedCandidateRegistry(options: {
	readonly database: SqlDatabase
	readonly artifacts: ZeropsPreparedArtifactPort
	readonly api: Pick<ZeropsApi, 'getService' | 'getAppVersion'>
	readonly trustedInstallation?: ZeropsTrustedInstallationPort
	readonly resolveEnrollment: (registration: ZeropsRegisteredData, signal: AbortSignal) => Promise<ZeropsCandidateEnrollment>
	/** Published lookup must bind actual Git archive, compiler revision and recorded allocation in private custody. */
	readonly resolvePublishedRegistration?: (
		identity: Extract<ZeropsRuntimeRoleSourceIdentity, { kind: 'published' }>,
		allocationSha256: string,
		signal: AbortSignal,
	) => Promise<{
		readonly registration: ZeropsRegisteredData
		readonly manifest: FabrikaManifest
		readonly sourceGeneration: string
		readonly preparedSourceIdentity?: Extract<ZeropsRuntimeRoleSourceIdentity, { kind: 'preview' }>
	}>
}): {
	readonly recordCandidate: NonNullable<ZeropsRuntimePlacementOptions['recordCandidate']>
	resolveCandidate(request: ZeropsPreparedCandidateLookup, signal: AbortSignal): Promise<ZeropsPreparedSelectionCandidate>
	resolveSelectedUpstream(request: ZeropsSelectedUpstreamLookup, signal: AbortSignal): Promise<ZeropsPreparedSelectionCandidate>
	resolveProbeInput(request: ZeropsPreparedCandidateLookup, signal: AbortSignal): Promise<Parameters<ZeropsRuntimePlacementOptions['probe']>[0]>
	resolveProbeInputForSource(
		identity: ZeropsRuntimeRoleSourceIdentity,
		allocationSha256: string,
		signal: AbortSignal,
	): Promise<Parameters<ZeropsRuntimePlacementOptions['probe']>[0]>
	resolveProbeRegistration(input: Parameters<ZeropsRuntimePlacementOptions['probe']>[0]): Promise<ZeropsCandidateRegistration>
	resolveManifest(identity: ZeropsRuntimeRoleSourceIdentity, allocationSha256: string, signal: AbortSignal): Promise<FabrikaManifest>
	resolvePlan(
		identity: ZeropsRuntimeRoleSourceIdentity,
		allocationSha256: string,
		signal: AbortSignal,
	): Promise<Parameters<ZeropsRuntimePlacementOptions['probe']>[0]['plan']>
} {
	const registrationFor = async (identity: ZeropsRuntimeRoleSourceIdentity, allocationSha256: string, signal: AbortSignal) => {
		if (identity.kind === 'preview') {
			return {
				registration: await options.artifacts.resolveDataRegistration(identity, allocationSha256, signal),
				manifest: await options.artifacts.resolveManifest(identity, allocationSha256, signal),
				sourceGeneration: identity.preparedArtifactSha256,
			}
		}
		if (!options.resolvePublishedRegistration) throw new SourceMutationError('unavailable')
		const resolved = await options.resolvePublishedRegistration(identity, allocationSha256, signal)
		const placement = parseZeropsRuntimeRolePlacementBinding(resolved.registration.placement)
		if (
			JSON.stringify(zeropsRuntimePlacementSourceIdentity(placement)) !== JSON.stringify(identity)
			|| placement.runtimeRoles.allocationSha256 !== allocationSha256
		) throw new SourceMutationError('forbidden')
		digest(resolved.sourceGeneration)
		return resolved
	}
	const dataFor = async (recorded: ZeropsPreparedSelectionCandidate, signal: AbortSignal) => {
		const resolved = await registrationFor(
			zeropsRuntimePlacementSourceIdentity(recorded.placement),
			recorded.placement.runtimeRoles.allocationSha256,
			signal,
		)
		const data = resolved.registration
		if (
			JSON.stringify(data.placement) !== JSON.stringify(recorded.placement) || data.datasetId !== recorded.datasetId
			|| data.generation !== recorded.generation
			|| data.executionFence !== recorded.executionFence || data.definitionSha256 !== recorded.definitionSha256
			|| data.migration.sha256 !== recorded.migrationSha256
			|| resolved.sourceGeneration !== recorded.sourceGeneration
		) throw new SourceMutationError('conflict')
		return data
	}
	const resolveCandidate = async (request: ZeropsPreparedCandidateLookup, signal: AbortSignal) => {
		const row = await options.database.prepare(
			'SELECT candidate_json FROM source_zerops_prepared_candidates WHERE app_id = ? AND env = ? AND revision_id = ? AND source_generation = ?',
		)
			.bind(mutationIdentifier(request.appId), mutationIdentifier(request.env), mutationIdentifier(request.revisionId), digest(request.sourceGeneration))
			.first<unknown>()
		signal.throwIfAborted()
		const value = mutationObject(row, ['candidate_json']), text = value['candidate_json']
		if (typeof text !== 'string' || Buffer.byteLength(text) > 64 * 1024) throw new SourceMutationError('unavailable')
		const recorded = parseZeropsPreparedSelectionCandidate(JSON.parse(text))
		if (
			recorded.placement.appId !== request.appId || recorded.placement.env !== request.env
			|| recorded.placement.runtimeRoles.revisionId !== request.revisionId
			|| recorded.sourceGeneration !== request.sourceGeneration || recorded.migrationSha256 !== digest(request.migrationSha256)
		) throw new SourceMutationError('conflict')
		await dataFor(recorded, signal)
		return recorded
	}
	const resolveProbeInput = async (request: ZeropsPreparedCandidateLookup, signal: AbortSignal) => {
		const recorded = await resolveCandidate(request, signal)
		const { manifest } = await registrationFor(
			zeropsRuntimePlacementSourceIdentity(recorded.placement),
			recorded.placement.runtimeRoles.allocationSha256,
			signal,
		)
		const placement = recorded.placement, allocation = placement.allocation
		return {
			plan: planZeropsRuntimePlacement(manifest, placement),
			state: {
				attemptId: `candidate-${allocation.request.allocationId}`,
				trustedProjectId: placement.trustedProjectId,
				executionProjectId: placement.executionProjectId,
				trustedServiceId: allocation.trustedServiceId,
				postgresServiceId: allocation.postgresServiceId,
				generatedServiceId: allocation.generatedServiceId,
				trustedVersionId: recorded.trustedVersionId,
				generatedVersionId: recorded.generatedVersionId,
				processIds: [],
				userDataProcesses: [],
			},
			signal,
		}
	}
	return {
		async recordCandidate(input) {
			const identity = input.plan.sourceIdentity
			const resolved = await registrationFor(identity, input.plan.runtimeRoles.allocationSha256, input.signal), data = resolved.registration
			if (JSON.stringify(planZeropsRuntimePlacement(resolved.manifest, data.placement)) !== JSON.stringify(input.plan)) {
				throw new SourceMutationError('conflict')
			}
			const placement = data.placement, allocation = placement.allocation, selected = input.state
			if (
				selected.trustedServiceId !== allocation.trustedServiceId || selected.generatedServiceId !== allocation.generatedServiceId
				|| selected.postgresServiceId !== allocation.postgresServiceId
				|| selected.trustedProjectId !== placement.trustedProjectId || selected.executionProjectId !== placement.executionProjectId
				|| !selected.trustedVersionId || !selected.generatedVersionId || selected.trustedVersionId === allocation.trustedEmptyVersionId
				|| selected.generatedVersionId === allocation.bootstrapVersionId
			) throw new SourceMutationError('forbidden')
			if (!options.trustedInstallation) throw new SourceMutationError('unavailable')
			const preparedIdentity = identity.kind === 'preview' ? identity : resolved.preparedSourceIdentity
			if (preparedIdentity === undefined) throw new SourceMutationError('unavailable')
			const sha = input.plan.runtimeRoles.allocationSha256
			const installed = await options.trustedInstallation.inspect(input, {
				registration: data,
				preparedReceipt: await options.artifacts.resolvePreparedReceipt(preparedIdentity, sha, input.signal),
				probe: await options.artifacts.resolveCandidateProbe(preparedIdentity, sha, input.signal),
			})
			if (JSON.stringify(installed.enrollment) !== JSON.stringify(await options.resolveEnrollment(data, input.signal))) {
				throw new SourceMutationError('conflict')
			}
			for (const role of ['trusted', 'generated']) {
				const trusted = role === 'trusted', serviceId = trusted ? allocation.trustedServiceId : allocation.generatedServiceId
				const versionId = trusted ? selected.trustedVersionId : selected.generatedVersionId,
					projectId = trusted ? placement.trustedProjectId : placement.executionProjectId
				const service = await options.api.getService({ serviceId, signal: input.signal }),
					version = await options.api.getAppVersion({ appVersionId: versionId, signal: input.signal })
				if (
					service.id !== serviceId || service.projectId !== projectId
					|| service.name !== (trusted ? placement.runtimeRoles.trusted : placement.runtimeRoles.generated)
					|| service.status !== 'ACTIVE' || service.activeAppVersionId !== versionId || (trusted && service.subdomainAccess !== false)
					|| version.id !== versionId || version.projectId !== projectId || version.serviceStackId !== serviceId || version.status !== 'ACTIVE'
				) throw new SourceMutationError('forbidden')
			}
			const recorded = parseZeropsPreparedSelectionCandidate({
				placement,
				trustedVersionId: selected.trustedVersionId,
				generatedVersionId: selected.generatedVersionId,
				datasetId: data.datasetId,
				generation: data.generation,
				sourceGeneration: resolved.sourceGeneration,
				executionFence: data.executionFence,
				definitionSha256: data.definitionSha256,
				migrationSha256: data.migration.sha256,
			})
			input.signal.throwIfAborted()
			await options.database.batch([
				options.database.prepare(
					'INSERT INTO source_zerops_prepared_candidates (app_id, env, revision_id, source_generation, candidate_json) VALUES (?, ?, ?, ?, ?) ON CONFLICT(app_id, env, revision_id, source_generation) DO NOTHING',
				)
					.bind(placement.appId, placement.env, placement.runtimeRoles.revisionId, recorded.sourceGeneration, JSON.stringify(recorded)),
				options.database.prepare(
					'INSERT INTO source_zerops_candidate_upstreams (app_id, env, upstream, revision_id, source_generation) VALUES (?, ?, ?, ?, ?) ON CONFLICT(app_id, env, upstream, revision_id, source_generation) DO NOTHING',
				)
					.bind(placement.appId, placement.env, `${placement.runtimeRoles.trusted}:8080`, placement.runtimeRoles.revisionId, recorded.sourceGeneration),
			])
			const observed = await resolveCandidate({
				appId: placement.appId,
				env: placement.env,
				revisionId: placement.runtimeRoles.revisionId,
				sourceGeneration: recorded.sourceGeneration,
				migrationSha256: recorded.migrationSha256,
			}, input.signal)
			if (JSON.stringify(observed) !== JSON.stringify(recorded)) throw new SourceMutationError('conflict')
		},
		resolveCandidate,
		async resolveSelectedUpstream(request, signal) {
			if (!/^[a-z0-9]{1,25}:8080$/.test(request.upstream)) throw new SourceMutationError('refused')
			const rows = await options.database.prepare(`SELECT c.candidate_json FROM source_zerops_candidate_upstreams u
				JOIN source_zerops_prepared_candidates c ON c.app_id = u.app_id AND c.env = u.env
				AND c.revision_id = u.revision_id AND c.source_generation = u.source_generation
				WHERE u.app_id = ? AND u.env = ? AND u.upstream = ? LIMIT 17`)
				.bind(mutationIdentifier(request.appId), mutationIdentifier(request.env), request.upstream).all<unknown>()
			if (rows.results.length === 0 || rows.results.length > 16) throw new SourceMutationError('unavailable')
			const selected: ZeropsPreparedSelectionCandidate[] = []
			for (const row of rows.results) {
				const raw = mutationObject(row, ['candidate_json']), text = raw['candidate_json']
				if (typeof text !== 'string' || Buffer.byteLength(text) > 64 * 1024) throw new SourceMutationError('refused')
				const recorded = parseZeropsPreparedSelectionCandidate(JSON.parse(text)), placement = recorded.placement
				if (placement.appId !== request.appId || placement.env !== request.env || `${placement.runtimeRoles.trusted}:8080` !== request.upstream) {
					throw new SourceMutationError('forbidden')
				}
				const trusted = await options.api.getService({ serviceId: placement.allocation.trustedServiceId, signal })
				const generated = await options.api.getService({ serviceId: placement.allocation.generatedServiceId, signal })
				if (trusted.activeAppVersionId !== recorded.trustedVersionId || generated.activeAppVersionId !== recorded.generatedVersionId) continue
				if (
					trusted.id !== placement.allocation.trustedServiceId || generated.id !== placement.allocation.generatedServiceId
					|| trusted.projectId !== placement.trustedProjectId || generated.projectId !== placement.executionProjectId || trusted.status !== 'ACTIVE'
					|| generated.status !== 'ACTIVE' || trusted.name !== placement.runtimeRoles.trusted || generated.name !== placement.runtimeRoles.generated
					|| trusted.subdomainAccess !== false
				) throw new SourceMutationError('forbidden')
				const trustedVersion = await options.api.getAppVersion({ appVersionId: recorded.trustedVersionId, signal })
				const generatedVersion = await options.api.getAppVersion({ appVersionId: recorded.generatedVersionId, signal })
				if (
					trustedVersion.id !== recorded.trustedVersionId || generatedVersion.id !== recorded.generatedVersionId
					|| trustedVersion.serviceStackId !== trusted.id || generatedVersion.serviceStackId !== generated.id
					|| trustedVersion.projectId !== placement.trustedProjectId || generatedVersion.projectId !== placement.executionProjectId
					|| trustedVersion.status !== 'ACTIVE' || generatedVersion.status !== 'ACTIVE'
				) throw new SourceMutationError('forbidden')
				await dataFor(recorded, signal)
				selected.push(recorded)
			}
			if (selected.length !== 1 || !selected[0]) throw new SourceMutationError('conflict')
			return selected[0]
		},
		resolveProbeInput,
		async resolveProbeInputForSource(identity, allocationSha256, signal) {
			const resolved = await registrationFor(identity, allocationSha256, signal)
			return resolveProbeInput({
				appId: resolved.registration.placement.appId,
				env: resolved.registration.placement.env,
				revisionId: resolved.registration.placement.runtimeRoles.revisionId,
				sourceGeneration: resolved.sourceGeneration,
				migrationSha256: resolved.registration.migration.sha256,
			}, signal)
		},
		async resolveManifest(identity, allocationSha256, signal) {
			return (await registrationFor(identity, allocationSha256, signal)).manifest
		},
		async resolvePlan(identity, allocationSha256, signal) {
			const resolved = await registrationFor(identity, allocationSha256, signal)
			return planZeropsRuntimePlacement(resolved.manifest, resolved.registration.placement)
		},
		async resolveProbeRegistration(input) {
			const identity = input.plan.sourceIdentity
			const resolved = await registrationFor(identity, input.plan.runtimeRoles.allocationSha256, input.signal), data = resolved.registration
			const recorded = await resolveCandidate({
				appId: input.plan.appId,
				env: input.plan.env,
				revisionId: input.plan.runtimeRoles.revisionId,
				sourceGeneration: resolved.sourceGeneration,
				migrationSha256: data.migration.sha256,
			}, input.signal)
			if (input.state.trustedVersionId !== recorded.trustedVersionId || input.state.generatedVersionId !== recorded.generatedVersionId) {
				throw new SourceMutationError('conflict')
			}
			return {
				placement: recorded.placement,
				kernel: {
					datasetId: data.datasetId,
					revisionId: input.plan.runtimeRoles.revisionId,
					generation: data.generation,
					executionFence: data.executionFence,
					definitionDigest: data.definitionSha256,
				},
				enrollment: parseZeropsCandidateEnrollment(await options.resolveEnrollment(data, input.signal)),
			}
		},
	}
}

export const createZeropsRuntimeCandidateRegistry = createZeropsPreparedCandidateRegistry
export type ZeropsRuntimeCandidateLookup = ZeropsPreparedCandidateLookup
export type ZeropsRuntimeSelectionCandidate = ZeropsPreparedSelectionCandidate
