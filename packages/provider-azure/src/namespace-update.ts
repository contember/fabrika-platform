// The one change an operator makes to a namespace in place: its proxy's pin moves to the installation's own platform
// commit (ADR-0045). `fabrika control namespaces update --namespace=<id> --proxy-source=current` asks for it, and an
// upgrade of the platform never does, so a fix of the proxy reaches a namespace only this way.
//
// Planning and applying it calls nothing in Azure. The pin is stored without the image and the build of the old commit
// (`withAzureProxyPin`), and the reconcile Control queues then builds the new one. The revision that serves stays until
// the new one is ready. A build of the old commit still running is left alone: its image is recorded nowhere.
//
// Control finishes an update it could not confirm by asking again with the whole target it planned. So a request may
// also name the installation's own source as the pin, beside every other field as it is stored.

import {
	decodeEnvelope,
	type JsonValue,
	PROVIDER_NAMESPACE_IMMUTABLE,
	type ProviderDeploymentNamespace,
	type ProviderEnvelope,
	ProviderNamespaceError,
	type ProviderNamespaceUpdatePlan,
	type ProviderNamespaceUpdates,
} from '@fabrika/provider-contract'
import { AZURE_PROVIDER, type AzureAppTarget, azureNamespaceTargetCodec } from './codecs'
import { azureNamespaceTargetEnvelope, type AzureProxySource, checkAzureProvisionedNamespace } from './namespace'
import { withAzureProxyPin } from './proxy-attempt'

/** The field Control knows a re-pin by: it may repair a failed namespace, and queues the reconcile that builds it. */
const PROXY_SOURCE = 'proxySource'
const CURRENT = 'current'
const PIN_FIELDS: readonly string[] = ['proxyRepository', 'proxyCommitSha']

const fieldsOf = (payload: JsonValue): Record<string, JsonValue> => {
	if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
		throw new Error('azure: a namespace update is an object of its fields')
	}
	return Object.fromEntries(Object.entries(payload))
}

export function azureNamespaceUpdates(installation: AzureAppTarget, source: AzureProxySource): ProviderNamespaceUpdates {
	const plan = (namespace: ProviderDeploymentNamespace, requested: ProviderEnvelope): ProviderNamespaceUpdatePlan => {
		const stored = decodeEnvelope('namespace target', AZURE_PROVIDER, namespace.target, azureNamespaceTargetCodec)
		const { [PROXY_SOURCE]: proxySource, ...fields } = fieldsOf(requested.payload)
		if (proxySource !== undefined && proxySource !== CURRENT) {
			throw new Error('azure: a namespace takes only `proxySource: "current"`, the proxy source this installation pins new namespaces to')
		}
		const current = fieldsOf(azureNamespaceTargetCodec.encode(stored))
		// Decoded whole, so a misspelt field is refused and not taken for one that stays as it is.
		const merged = decodeEnvelope(
			'namespace update',
			AZURE_PROVIDER,
			{ ...requested, payload: { ...current, ...fields } },
			azureNamespaceTargetCodec,
		)
		const wanted = fieldsOf(azureNamespaceTargetCodec.encode(merged))
		const changed = Object.keys(wanted).filter((field) => JSON.stringify(wanted[field]) !== JSON.stringify(current[field]))
		const fixed = changed.filter((field) => !PIN_FIELDS.includes(field))
		if (fixed.length > 0) {
			throw new ProviderNamespaceError(
				`azure: namespace ${namespace.id} cannot change ${fixed.join(', ')} in place; only its proxy source can`,
				PROVIDER_NAMESPACE_IMMUTABLE,
				false,
			)
		}
		const named = wanted['proxyRepository'] === source.repository && wanted['proxyCommitSha'] === source.commitSha
		if (changed.length > 0 && !named) {
			throw new Error('azure: a namespace\'s proxy moves only to this installation\'s own source: `proxySource: "current"`')
		}
		const repinned = proxySource === CURRENT || changed.length > 0 ? withAzureProxyPin(stored, source) : stored
		const next = { ...namespace, target: azureNamespaceTargetEnvelope(repinned) }
		checkAzureProvisionedNamespace(next, installation, source)
		if (repinned === stored) return { namespace: next, change: null }
		return { namespace: next, change: { field: PROXY_SOURCE, from: stored.proxyCommitSha ?? null, to: source.commitSha } }
	}
	return { plan, apply: async ({ namespace, next }) => plan(namespace, next.target).namespace }
}
