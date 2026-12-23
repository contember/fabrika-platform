// The way from the installation's balancer to a namespace's proxy (the Google Cloud idea's checklist, step 9): one
// HTTPRoute per host on the installation's Gateway, and the two policies that say how Google's balancer treats the
// proxy's Service.
//
// - A host is routed only while this namespace holds it (`proxy-hosts.ts`): its three Certificate Manager resources were
//   read and carry the namespace's labels. A route is a claim of its own on the shared Gateway, where the oldest one of a
//   host wins, so one for a host of another namespace, or of the installation, must never be written.
// - The routes are written once the proxy's rollout completed, so a new host reaches a proxy that knows it. Every other
//   route of the namespace's proxy is deleted, by its labels: a host that left, or is no longer held. Until then the
//   proxy itself answers for it, by the manifest it was built with.
// - A route attaches to the Gateway's HTTPS listener alone. The answer to plain HTTP is the installation's.
// - The balancer's health check asks the proxy's health port. Its default would ask `/` on the public port, where the
//   proxy answers no unknown host with a 200, and nothing would be served.
// - The balancer's timeout is for a whole response, streamed ones included, and 30 seconds unless it is set.
//
// Nothing here opens the installation's Gateway to a namespace: its listener admits routes by the labels of the
// Kubernetes namespace they are in, which the installation writes.
//
// UNVERIFIED: the two policies' fields, their effect on `gke-l7-global-external-managed`, and that a route is served as
// soon as its Gateway accepted it follow Google's published references. Whether the Gateway accepted a route is not read
// yet. No cluster was used.

import {
	applyObject,
	deleteObject,
	httpRouteAddress,
	httpRouteObject,
	type KubernetesAddress,
	type KubernetesClient,
	listIdentities,
} from '@fabrika/kubernetes'
import type { ProviderDeploymentNamespace, ProviderNamespaceEvents, ProviderNamespaceMember } from '@fabrika/provider-contract'
import type { GcpNamespaceTarget } from './codecs'
import { GCP_PROXY_DRAIN_SECONDS, GCP_PROXY_HEALTH_PATH, GCP_PROXY_HEALTH_PORT, GCP_PROXY_NAME, GCP_PROXY_PORT } from './proxy'
import { gcpNamespaceMemberHosts } from './proxy-manifest'
import { gcpHostResource, gcpKubernetesNamespace, gcpNamespaceLabels, PROXY_SELECTOR } from './resources'

/** The Gateway's HTTPS listener, as the installation names it. */
export const GCP_GATEWAY_LISTENER = 'https'
/** The longest a response may take, a streamed one included. An idle WebSocket is closed after it, too. */
export const GCP_BACKEND_TIMEOUT_SECONDS = 3600

/** The installation's Gateway: the one the balancer was made for. */
export interface GcpGateway {
	readonly namespace: string
	readonly name: string
}

export interface GcpProxyRoutesContext {
	readonly kubernetes: KubernetesClient
	readonly gateway: GcpGateway
}

export interface GcpProxyRoutesInput {
	readonly namespace: Pick<ProviderDeploymentNamespace, 'id' | 'env'>
	readonly target: GcpNamespaceTarget
	readonly members: readonly ProviderNamespaceMember[]
	readonly events: Pick<ProviderNamespaceEvents, 'boundary'>
	readonly signal: AbortSignal
}

/** The states of a host whose three resources were read as this namespace's. */
const HELD: ReadonlySet<string> = new Set(['provisioning', 'active', 'failed'])

/** The hosts the balancer is to send to the namespace's proxy: its members', of those it holds. */
export function gcpRoutedHosts(target: GcpNamespaceTarget, members: readonly ProviderNamespaceMember[]): readonly string[] {
	const wanted = new Set(members.flatMap((member) => gcpNamespaceMemberHosts(member)))
	return (target.proxyHosts ?? []).filter(({ host, state, departed }) => departed !== true && HELD.has(state) && wanted.has(host)).map(({ host }) =>
		host
	)
}

/** A policy of Google's for the proxy's Service: its address and its object. */
function servicePolicy(
	within: string,
	kind: string,
	resource: string,
	labels: Readonly<Record<string, string>>,
	config: Readonly<Record<string, unknown>>,
) {
	const address: KubernetesAddress = { group: 'networking.gke.io', version: 'v1', resource, namespace: within, name: GCP_PROXY_NAME }
	const object = {
		apiVersion: 'networking.gke.io/v1',
		kind,
		metadata: { name: GCP_PROXY_NAME, namespace: within, labels },
		spec: { default: config, targetRef: { group: '', kind: 'Service', name: GCP_PROXY_NAME } },
	}
	return { address, object }
}

/** How Google's balancer treats the proxy's Service in `within`: a namespace's proxy and the platform's alike. */
export function gcpProxyServicePolicies(within: string, labels: Readonly<Record<string, string>>) {
	const healthCheck = servicePolicy(within, 'HealthCheckPolicy', 'healthcheckpolicies', labels, {
		checkIntervalSec: 5,
		timeoutSec: 5,
		healthyThreshold: 1,
		unhealthyThreshold: 3,
		config: {
			type: 'HTTP',
			httpHealthCheck: { portSpecification: 'USE_FIXED_PORT', port: GCP_PROXY_HEALTH_PORT, requestPath: GCP_PROXY_HEALTH_PATH },
		},
	})
	const backend = servicePolicy(within, 'GCPBackendPolicy', 'gcpbackendpolicies', labels, {
		timeoutSec: GCP_BACKEND_TIMEOUT_SECONDS,
		// As long as a stopping proxy goes on serving.
		connectionDraining: { drainingTimeoutSec: GCP_PROXY_DRAIN_SECONDS },
	})
	return [{ operation: 'HealthCheckPolicies.Apply', ...healthCheck }, { operation: 'GCPBackendPolicies.Apply', ...backend }]
}

/** The route of `host` from the installation's Gateway to the proxy's Service in `within`. */
export function gcpProxyRoute(within: string, labels: Readonly<Record<string, string>>, gateway: GcpGateway, host: string) {
	const name = gcpHostResource(host)
	return {
		operation: 'HTTPRoutes.Apply',
		address: httpRouteAddress(within, name),
		object: httpRouteObject({
			namespace: within,
			name,
			labels,
			host,
			gateway: { ...gateway, listener: GCP_GATEWAY_LISTENER },
			service: { name: GCP_PROXY_NAME, port: GCP_PROXY_PORT },
		}),
	}
}

/** Brings the balancer's routes to the hosts the namespace holds: the policies first, then its routes, then the ones too many. */
export async function ensureGcpProxyRoutes({ kubernetes, gateway }: GcpProxyRoutesContext, input: GcpProxyRoutesInput): Promise<void> {
	const { events, signal } = input
	const { id, env } = input.namespace
	const within = gcpKubernetesNamespace(id, env)
	const labels = { ...gcpNamespaceLabels(id, env), ...PROXY_SELECTOR }
	const hosts = gcpRoutedHosts(input.target, input.members)
	await events.boundary()
	const policies = hosts.length > 0 ? gcpProxyServicePolicies(within, labels) : []
	for (const { operation, address, object } of [...policies, ...hosts.map((host) => gcpProxyRoute(within, labels, gateway, host))]) {
		await applyObject(kubernetes, operation, address, object, signal)
	}
	const names = new Set(hosts.map((host) => gcpHostResource(host)))
	const surplus = (await listIdentities(kubernetes, 'HTTPRoutes.List', httpRouteAddress(within), labels, signal)).filter(({ name }) =>
		!names.has(name)
	)
	if (surplus.length > 0) await events.boundary()
	for (const { name } of surplus) await deleteObject(kubernetes, 'HTTPRoutes.Delete', httpRouteAddress(within, name), signal)
}
