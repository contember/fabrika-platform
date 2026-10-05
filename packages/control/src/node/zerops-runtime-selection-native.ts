import type { SqlDatabase } from '@fabrika/platform'
import type { ZeropsApi } from '@fabrika/provider-zerops'
import { createZeropsProxyArtifactInspector } from '@fabrika/provider-zerops/proxy-artifact-inspector'
import type { HttpZeropsPreparedArtifactClient } from '@fabrika/source-zerops/prepared-transport'
import { createHttpZeropsSourceProbeBridge, createHttpZeropsSourceProxyArtifactBridge } from '@fabrika/source-zerops/probe-relay'
import { z } from 'zod'
import { privateRpcOrigin } from '../../../auth/src/private-rpc-http'
import { buildHostedDefaultCaddyConfigJson } from '../../../proxy/src/hosted-artifact'
import {
	createZeropsRuntimeSelection,
	parseZeropsRuntimeSelectionNamespace,
	type ZeropsRuntimeSelection,
	type ZeropsRuntimeSelectionApi,
	type ZeropsRuntimeSelectionNamespace,
	type ZeropsRuntimeSelectionOptions,
} from './zerops-runtime-selection'
import { createZeropsSelectionCandidateProbe } from './zerops-runtime-selection-probe'

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/)
const resourceId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/)
const key = z.string().min(32).max(1024).regex(/^[\x21-\x7e]+$/)
const bridgeSchema = z.object({
	namespaceId: id,
	projectId: resourceId,
	proxyServiceId: resourceId,
	sourceUrl: z.string().max(2048).transform(value => privateRpcOrigin(value, 'invalid private Source bridge origin')),
	sourceServiceId: resourceId,
	relayKey: key,
	candidateProbeKey: key,
}).strict()

export type ZeropsNativeRuntimeSelectionBridge = z.infer<typeof bridgeSchema>

export function parseZeropsNativeRuntimeSelectionBridges(value: unknown): readonly ZeropsNativeRuntimeSelectionBridge[] {
	const bridges = z.array(bridgeSchema).min(1).max(128).parse(value)
	const namespaces = new Set<string>(), proxies = new Set<string>()
	const candidateKeys = new Set(bridges.map(bridge => bridge.candidateProbeKey))
	const sourceProjects = new Map<string, string>()
	for (const bridge of bridges) {
		const sourceProject = sourceProjects.get(bridge.sourceServiceId)
		if (
			namespaces.has(bridge.namespaceId) || proxies.has(bridge.proxyServiceId) || candidateKeys.has(bridge.relayKey)
			|| (sourceProject !== undefined && sourceProject !== bridge.projectId)
		) {
			throw new Error('invalid private runtime bridge registration')
		}
		namespaces.add(bridge.namespaceId)
		proxies.add(bridge.proxyServiceId)
		sourceProjects.set(bridge.sourceServiceId, bridge.projectId)
	}
	return bridges
}

export interface ZeropsNativeRuntimeSelectionOptions {
	readonly sql: SqlDatabase
	readonly api: ZeropsRuntimeSelectionApi & Pick<ZeropsApi, 'getService'>
	readonly registry: ZeropsRuntimeSelectionOptions['registry']
	readonly source: HttpZeropsPreparedArtifactClient
	readonly iam: ZeropsRuntimeSelectionOptions['iam']
	readonly bridges: readonly ZeropsNativeRuntimeSelectionBridge[]
	readonly forbiddenKeys: readonly string[]
}

/** One native composition supplies both candidate selection and every cooperating namespace republish. */
export function createZeropsNativeRuntimeSelection(options: ZeropsNativeRuntimeSelectionOptions): ZeropsRuntimeSelection {
	const bridges = parseZeropsNativeRuntimeSelectionBridges(options.bridges)
	const forbiddenKeys = new Set([...options.forbiddenKeys, key.parse(options.iam.key)])
	if (bridges.some(bridge => forbiddenKeys.has(bridge.relayKey) || forbiddenKeys.has(bridge.candidateProbeKey))) {
		throw new Error('private runtime bridges require separate credentials')
	}
	function registeredBridge(namespace: ZeropsRuntimeSelectionNamespace): ZeropsNativeRuntimeSelectionBridge {
		const bridge = bridges.find(bridge =>
			bridge.namespaceId === namespace.namespaceId && bridge.projectId === namespace.projectId
			&& bridge.proxyServiceId === namespace.proxyServiceId
		)
		if (bridge === undefined) throw new Error('private proxy artifact bridge is unavailable')
		return bridge
	}
	const candidates = bridges.map(bridge => ({
		bridge,
		probe: createZeropsSelectionCandidateProbe({
			api: options.api,
			registry: options.source,
			privateProbeHttp: createHttpZeropsSourceProbeBridge({
				api: options.api,
				baseUrl: bridge.sourceUrl,
				projectId: bridge.projectId,
				sourceServiceId: bridge.sourceServiceId,
				relayKey: bridge.relayKey,
				candidateProbeKey: bridge.candidateProbeKey,
			}),
		}),
	}))
	return createZeropsRuntimeSelection({
		sql: options.sql,
		api: options.api,
		registry: {
			...options.registry,
			resolveNamespace: async (namespaceId, signal) => {
				const namespace = parseZeropsRuntimeSelectionNamespace(await options.registry.resolveNamespace(namespaceId, signal))
				registeredBridge(namespace)
				return namespace
			},
		},
		iam: options.iam,
		probe: {
			probe: async input => {
				const placement = input.candidate.placement
				const selected = candidates.find(entry =>
					entry.bridge.proxyServiceId === placement.proxyServiceId
					&& entry.bridge.projectId === placement.trustedProjectId
				)
				if (selected === undefined) throw new Error('private candidate bridge is unavailable')
				return selected.probe(input)
			},
			inspectProxy: async input => {
				const namespace = input.namespace
				const registered = registeredBridge(namespace)
				const bridge = createHttpZeropsSourceProxyArtifactBridge({
					api: options.api,
					baseUrl: registered.sourceUrl,
					projectId: registered.projectId,
					sourceServiceId: registered.sourceServiceId,
					relayKey: registered.relayKey,
					namespaceId: namespace.namespaceId,
					proxyServiceId: namespace.proxyServiceId,
					proxyVersionId: input.proxyVersionId,
				})
				return createZeropsProxyArtifactInspector({
					api: options.api,
					resolvePrivateOrigin: bridge.resolvePrivateOrigin,
					fetch: bridge.fetch,
					buildExpectedCaddyConfig: async expected => buildHostedDefaultCaddyConfigJson(expected.manifestJson),
				}).inspectProxy(input)
			},
		},
	})
}
