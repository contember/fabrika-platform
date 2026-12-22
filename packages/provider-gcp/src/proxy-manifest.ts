// The proxy manifest of one Google Cloud namespace (ADR-0022, ADR-0045): one contract entry per member Control approved
// a contract for, routed on the member's domain to its Service. The namespace's proxy is built with this manifest in its
// image, so a running proxy never reads a manifest newer than itself. Pure. The AWS provider's `proxy-manifest.ts` is its
// model.
//
// - The entry's id is the environment's IAM application id (`appEnvironmentId`, ADR-0022 rule 6), its table the approved
//   contract's alone (ADR-0050): a member without approved access is not routed.
// - Its upstream is its Service's whole name in this namespace, on the application's port: a Caddy dial address, derived
//   from the ids, never read from a registration. The final dot ends the name, so the resolver tries no search domain: a
//   short name of a Service that is not there yet would go on to the project's own domain, where a virtual machine of
//   that name would be sent the caller's token and the proxy secret.
// - The scheme is `https`: the installation's balancer terminates TLS and reaches the proxy over plain HTTP.
// - A member needs a domain to be routed; two members on one host, or a dev member, are refused. The proxy secrets are
//   not in the manifest: the proxy's pod holds them (`proxy.ts`).
//
// UNVERIFIED: that an Autopilot cluster's domain is `cluster.local` and that Caddy dials a name with its final dot; no
// cluster was used.

import { appEnvironmentId } from '@fabrika/auth-core'
import {
	decodeEnvelope,
	type ProviderApprovedAccess,
	type ProviderDeploymentNamespace,
	type ProviderNamespaceMember,
	type ProviderNamespaceMemberRouting,
} from '@fabrika/provider-contract'
import { contractProxyEntry, contractProxyTable, type ProxyManifest } from '@fabrika/proxy-core/manifest'
import { GCP_PROVIDER, gcpAppArtifactCodec } from './codecs'
import { gcpEnvironmentResources, gcpKubernetesNamespace } from './resources'
import { GCP_APPLICATION_PORT } from './workloads'

/** The Kubernetes DNS domain of the installation's cluster. */
const CLUSTER_DOMAIN = 'cluster.local'

/** The dial address (`host:port`) of one environment's Service in the Kubernetes namespace `within`. */
export function gcpProxyUpstream(within: string, appId: string, env: string): string {
	return `${gcpEnvironmentResources(appId, env).service}.${within}.svc.${CLUSTER_DOMAIN}.:${GCP_APPLICATION_PORT}`
}

/** A member the proxy routes: on its domain, lower-cased, with its approved access; undefined for one it does not. */
function routed(member: ProviderNamespaceMemberRouting): { readonly host: string; readonly access: ProviderApprovedAccess } | undefined {
	if (member.devSandboxes !== undefined) throw new Error(`gcp: ${member.appId}/${member.env} is a dev environment, which Google Cloud does not route`)
	// Only Control decides what routes a member (ADR-0050): its approved contract's endpoint table.
	const { access } = member
	if (access === undefined) return undefined
	// The artifact is the provider's own; one of another provider is no member of this namespace.
	decodeEnvelope('artifact', GCP_PROVIDER, member.artifact, gcpAppArtifactCodec)
	if (member.domain === undefined || member.domain === '') throw new Error(`gcp: ${member.appId}/${member.env} has no domain for its proxy to route`)
	return { host: member.domain.toLowerCase(), access }
}

/** Compiles every routed member of one namespace into its strict proxy manifest. */
export function gcpNamespaceProxyManifest(
	namespace: Pick<ProviderDeploymentNamespace, 'id' | 'env'>,
	members: readonly ProviderNamespaceMember[],
): ProxyManifest {
	const within = gcpKubernetesNamespace(namespace.id, namespace.env)
	const apps: ProxyManifest['apps'] = []
	const ids = new Set<string>()
	const hosts = new Set<string>()
	for (const member of members) {
		const entry = routed(member)
		if (entry === undefined) continue
		const id = appEnvironmentId(member.appId, member.env)
		if (ids.has(id)) throw new Error(`gcp: the namespace ${namespace.id} holds ${id} twice`)
		if (hosts.has(entry.host)) throw new Error(`gcp: two members of the namespace ${namespace.id} are routed on ${entry.host}`)
		ids.add(id)
		hosts.add(entry.host)
		apps.push(contractProxyEntry({
			id,
			hosts: [entry.host],
			upstream: gcpProxyUpstream(within, member.appId, member.env),
			scheme: 'https',
			suspended: member.suspended === true,
			table: contractProxyTable(entry.access.contract, entry.access.contractDigest),
			...(member.operationsOrigin === undefined ? {} : { operationsOrigin: member.operationsOrigin }),
			...(member.crossOrigins === undefined ? {} : { crossOrigins: member.crossOrigins }),
		}))
	}
	return { apps }
}

/** The hosts the namespace's proxy routes one member on, by the compiler's rule: its domain once it has approved access. */
export function gcpNamespaceMemberHosts(member: ProviderNamespaceMemberRouting): readonly string[] {
	const entry = routed(member)
	return entry === undefined ? [] : [entry.host]
}
