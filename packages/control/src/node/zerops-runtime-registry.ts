import type { SqlDatabase } from '@fabrika/platform'
import { parseFabrikaManifest, zeropsArtifactCodec } from '@fabrika/provider-zerops'
import type { HttpZeropsPreparedArtifactClient } from '@fabrika/source-zerops/prepared-transport'
import { z } from 'zod'
import type { ControlRegistryRepository } from '../db'
import { parseProviderEnvelope } from '../run-lifecycle'
import {
	createZeropsProxyHeadCustody,
	parseZeropsRuntimeSelectionNamespace,
	type ZeropsRuntimeSelectionNamespace,
	type ZeropsRuntimeSelectionOptions,
} from './zerops-runtime-selection'

export function zeropsRuntimeNamespaceConfig(source: Record<string, string | undefined>): readonly ZeropsRuntimeSelectionNamespace[] {
	const text = source['FABRIKA_CONTROL_ZEROPS_RUNTIME_NAMESPACES']
	if (text === undefined) return []
	const namespaces = z.array(z.unknown().transform(parseZeropsRuntimeSelectionNamespace)).max(128).parse(JSON.parse(text))
	const ids = new Set<string>(), proxies = new Set<string>()
	for (const namespace of namespaces) {
		if (ids.has(namespace.namespaceId) || proxies.has(namespace.proxyServiceId)) throw new Error('duplicate fixed runtime namespace')
		ids.add(namespace.namespaceId)
		proxies.add(namespace.proxyServiceId)
	}
	return namespaces
}

export function createZeropsRuntimeRegistry(options: {
	readonly sql: SqlDatabase
	readonly db: Pick<ControlRegistryRepository, 'listAppEnvsByNamespace'>
	readonly namespaces: readonly ZeropsRuntimeSelectionNamespace[]
	readonly source?: Pick<HttpZeropsPreparedArtifactClient, 'resolveCandidate' | 'resolveSelectedUpstream'>
}) {
	const initial = options.namespaces.map(namespace => parseZeropsRuntimeSelectionNamespace(namespace))
	const custody = createZeropsProxyHeadCustody(options.sql)
	function registration(namespaceId: string): ZeropsRuntimeSelectionNamespace {
		const found = initial.find(namespace => namespace.namespaceId === namespaceId)
		if (found === undefined) throw new Error('fixed runtime namespace is unavailable')
		return structuredClone(found)
	}
	const registry: ZeropsRuntimeSelectionOptions['registry'] = {
		async resolveNamespace(namespaceId, signal) {
			signal.throwIfAborted()
			return registration(namespaceId)
		},
		async resolveCandidate(request, signal) {
			registration(request.namespaceId)
			if (options.source === undefined) throw new Error('private runtime Source is unavailable')
			return options.source.resolveCandidate({
				appId: request.appId,
				env: request.env,
				revisionId: request.revisionId,
				sourceGeneration: request.sourceGeneration,
				migrationSha256: request.migrationSha256,
			}, signal)
		},
		async resolveSelectedCandidates(namespace, manifest, signal) {
			registration(namespace.namespaceId)
			const rows = await options.db.listAppEnvsByNamespace(namespace.namespaceId)
			const candidates = []
			for (const app of manifest.apps) {
				signal.throwIfAborted()
				const matches = rows.filter(row => row.app_id === app.id)
				const row = matches[0]
				if (matches.length !== 1 || row === undefined || row.provider !== 'zerops') throw new Error('selected runtime registration is unavailable')
				const artifact = parseProviderEnvelope(row.provider_artifact_json, 'selected runtime artifact')
				if (artifact.provider !== 'zerops' || artifact.version !== zeropsArtifactCodec.version) {
					throw new Error('selected runtime artifact is unsupported')
				}
				const declared = parseFabrikaManifest(zeropsArtifactCodec.decode(artifact.payload), { appId: row.app_id, env: row.env })
				if (declared.target.runtimeRoles === undefined) {
					if (declared.target.proxy?.upstream !== app.upstream) throw new Error('selected classic upstream changed')
					continue
				}
				if (options.source === undefined) throw new Error('private runtime Source is unavailable')
				candidates.push(await options.source.resolveSelectedUpstream({ appId: row.app_id, env: row.env, upstream: app.upstream }, signal))
			}
			return candidates
		},
	}
	return {
		registry,
		async enrollNamespaces(signal: AbortSignal): Promise<void> {
			for (const namespace of initial) await custody.enroll(namespace, signal)
		},
		async approvedHead(namespaceId: string, signal: AbortSignal) {
			const namespace = registration(namespaceId)
			await custody.resolveApprovedNamespace(namespace, signal)
			return custody.approvedHead(namespaceId, namespace.proxyServiceId, signal)
		},
	}
}
