import type { HttpService, SqlDatabase } from '@fabrika/platform'
import type { HttpZeropsPreparedArtifactClient } from '@fabrika/source-zerops/prepared-transport'
import { z } from 'zod'
import { parsePublishedDeploymentCallers } from '../published-deployment-transport'
import { zeropsControlApi, zeropsNamespaceProcessConfig } from './provider'
import type { ZeropsRuntimeSelection, ZeropsRuntimeSelectionOptions } from './zerops-runtime-selection'
import { createZeropsNativeRuntimeSelection, parseZeropsNativeRuntimeSelectionBridges } from './zerops-runtime-selection-native'
import { createZeropsRuntimeSelectionHandler } from './zerops-runtime-selection-transport'

const callerSchema = z.object({
	key: z.string().min(32).max(1024).regex(/^\S+$/),
	namespaceId: z.string().min(1).max(128),
	appId: z.string().min(1).max(128),
	env: z.string().min(1).max(128),
}).strict()

export function runtimeSelectionConfig(options: {
	readonly sql: SqlDatabase
	readonly registry: ZeropsRuntimeSelectionOptions['registry']
	readonly preparedSource?: HttpZeropsPreparedArtifactClient
	readonly source: Record<string, string | undefined>
}): { readonly selection?: ZeropsRuntimeSelection; readonly handler?: HttpService } {
	const { source } = options
	const bridgesText = source.FABRIKA_CONTROL_ZEROPS_RUNTIME_PROBE_BRIDGES
	const callersText = source.FABRIKA_CONTROL_ZEROPS_RUNTIME_SELECTION_CALLERS
	if (bridgesText === undefined && callersText === undefined) {
		if (source.FABRIKA_CONTROL_ZEROPS_RUNTIME_NAMESPACES !== undefined) throw new Error('fixed runtime namespaces require private probe bridges')
		return {}
	}
	if (
		bridgesText === undefined || callersText === undefined || options.preparedSource === undefined
		|| source.FABRIKA_CONTROL_ZEROPS_RUNTIME_NAMESPACES === undefined
	) throw new Error('incomplete private runtime selection configuration')
	const bridges = parseZeropsNativeRuntimeSelectionBridges(JSON.parse(bridgesText))
	const callers = z.array(callerSchema).min(1).max(128).parse(JSON.parse(callersText))
	const forbidden = Object.entries(source)
		.filter(([name, value]) => /(?:KEY|SECRET|TOKEN)$/.test(name) && value !== undefined)
		.map(([, value]) => value)
		.filter((value): value is string => value !== undefined)
	for (
		const name of [
			'FABRIKA_CONTROL_PUBLISHED_DEPLOYMENT_CALLERS',
			'FABRIKA_CONTROL_RUNTIME_PUBLISHED_REGISTRATION_CALLERS',
			'FABRIKA_CONTROL_RUNTIME_PREVIEW_CALLERS',
		]
	) {
		const text = source[name]
		if (text !== undefined) forbidden.push(...parsePublishedDeploymentCallers(text, []).map(caller => caller.key))
	}
	const bridgeKeys = bridges.flatMap(bridge => [bridge.relayKey, bridge.candidateProbeKey])
	if (
		callers.some(caller =>
			!bridges.some(bridge => bridge.namespaceId === caller.namespaceId)
			|| forbidden.includes(caller.key) || bridgeKeys.includes(caller.key)
		)
	) throw new Error('invalid private runtime selection caller')
	const namespaces = zeropsNamespaceProcessConfig(source)
	const selection = createZeropsNativeRuntimeSelection({
		sql: options.sql,
		api: zeropsControlApi(source),
		registry: options.registry,
		source: options.preparedSource,
		iam: { issuer: namespaces.iamUrl, key: namespaces.iamKey },
		bridges,
		forbiddenKeys: [...forbidden, ...callers.map(caller => caller.key)],
	})
	return { selection, handler: createZeropsRuntimeSelectionHandler({ selection, callers, forbiddenKeys: [...forbidden, ...bridgeKeys] }) }
}
