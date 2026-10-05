import type { SqlDatabase } from '@fabrika/platform'
import { type ZeropsApi, zeropsRuntimePlacementSourceIdentity, type ZeropsRuntimeRoleSourceIdentity } from '@fabrika/provider-zerops'
import { parseZeropsProxyArtifactBinding, type ZeropsProxyArtifactBinding } from '@fabrika/provider-zerops/proxy-artifact-inspector'
import { mutationObject } from './mutation-codecs'
import { SourceMutationError } from './mutation-store'
import { type createZeropsRuntimeCandidateRegistry, parseZeropsPreparedSelectionCandidate } from './prepared-candidate'

export function createZeropsProxyArtifactInspectorCustody(options: {
	readonly database: SqlDatabase
	readonly api: Pick<ZeropsApi, 'getService' | 'getAppVersion'>
	readonly registry: ReturnType<typeof createZeropsRuntimeCandidateRegistry>
	readonly resolveCompiledBinding: (
		identity: ZeropsRuntimeRoleSourceIdentity,
		allocationSha256: string,
		signal: AbortSignal,
	) => Promise<ZeropsProxyArtifactBinding>
}) {
	return async (input: ZeropsProxyArtifactBinding, signal: AbortSignal) => {
		const binding = parseZeropsProxyArtifactBinding(input)
		signal.throwIfAborted()
		const rows = await options.database.prepare('SELECT candidate_json FROM source_zerops_prepared_candidates LIMIT 4097').all<unknown>()
		if (rows.results.length > 4096) throw new SourceMutationError('unavailable')
		const matches = []
		for (const row of rows.results) {
			const raw = mutationObject(row, ['candidate_json']), text = raw['candidate_json']
			if (typeof text !== 'string' || Buffer.byteLength(text) > 64 * 1024) throw new SourceMutationError('refused')
			const stored = parseZeropsPreparedSelectionCandidate(JSON.parse(text)), placement = stored.placement
			if (placement.trustedProjectId !== binding.projectId || placement.allocation.request.proxyServiceId !== binding.proxyServiceId) continue
			const trusted = await options.api.getService({ serviceId: placement.allocation.trustedServiceId, signal })
			if (
				trusted.id !== placement.allocation.trustedServiceId || trusted.projectId !== placement.trustedProjectId
				|| trusted.name !== placement.runtimeRoles.trusted
				|| trusted.subdomainAccess !== false
			) throw new SourceMutationError('forbidden')
			if (trusted.status !== 'ACTIVE' || trusted.activeAppVersionId !== stored.trustedVersionId) continue
			const version = await options.api.getAppVersion({ appVersionId: stored.trustedVersionId, signal })
			if (
				version.id !== stored.trustedVersionId || version.serviceStackId !== trusted.id || version.projectId !== placement.trustedProjectId
				|| version.status !== 'ACTIVE'
			) {
				throw new SourceMutationError('forbidden')
			}
			const compiled = await options.resolveCompiledBinding(
				zeropsRuntimePlacementSourceIdentity(placement),
				placement.runtimeRoles.allocationSha256,
				signal,
			)
			if (JSON.stringify(compiled) !== JSON.stringify(binding)) throw new SourceMutationError('forbidden')
			const recorded = await options.registry.resolveCandidate({
				appId: placement.appId,
				env: placement.env,
				revisionId: placement.runtimeRoles.revisionId,
				sourceGeneration: stored.sourceGeneration,
				migrationSha256: stored.migrationSha256,
			}, signal)
			if (JSON.stringify(recorded) !== JSON.stringify(stored)) throw new SourceMutationError('conflict')
			matches.push(recorded)
		}
		signal.throwIfAborted()
		if (matches.length !== 1 || matches[0] === undefined) throw new SourceMutationError('conflict')
		return matches[0]
	}
}
