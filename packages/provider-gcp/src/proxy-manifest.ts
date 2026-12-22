// The proxy manifest of one Google Cloud namespace (ADR-0022, ADR-0045): one contract entry per member Control approved
// a contract for, routed on the member's domain to its Service. The namespace's proxy is built with this manifest in its
// image, so a running proxy never reads a manifest newer than itself. Pure. The AWS provider's `proxy-manifest.ts` is its
// model.
//
// - The entry's id is the environment's IAM application id (`appEnvironmentId`, ADR-0022 rule 6), its table the approved
//   contract's alone (ADR-0050): a member without approved access is not routed.
// - Its upstream is its Service's name on the application's port, `e<n>-<app>-<env>:3000`: a Caddy dial address, derived
//   from the application id and environment, never read from a registration. A name without a namespace is the proxy's own
//   namespace's to resolve, so no entry reaches another one's Service.
// - The scheme is `https`: the installation's balancer terminates TLS and reaches the proxy over plain HTTP.
// - A member needs a domain to be routed; two members on one host, or a dev member, are refused. The proxy secrets are
//   not in the manifest: the proxy's pod holds them (`proxy.ts`).
//
// UNVERIFIED: that Caddy resolves a Service's short name through the pod's search domains; no cluster was used.

import { appEnvironmentId } from '@fabrika/auth-core'
import {
	decodeEnvelope,
	type ProviderApprovedAccess,
	type ProviderNamespaceMember,
	type ProviderNamespaceMemberRouting,
} from '@fabrika/provider-contract'
import { contractProxyEntry, contractProxyTable, type ProxyManifest } from '@fabrika/proxy-core/manifest'
import { GCP_PROVIDER, gcpAppArtifactCodec } from './codecs'
import { gcpEnvironmentResources } from './resources'
import { GCP_APPLICATION_PORT } from './workloads'

/** The dial address (`host:port`) the namespace's proxy reaches one environment's Service at. */
export function gcpProxyUpstream(appId: string, env: string): string {
	return `${gcpEnvironmentResources(appId, env).service}:${GCP_APPLICATION_PORT}`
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
export function gcpNamespaceProxyManifest(namespaceId: string, members: readonly ProviderNamespaceMember[]): ProxyManifest {
	const apps: ProxyManifest['apps'] = []
	const ids = new Set<string>()
	const hosts = new Set<string>()
	for (const member of members) {
		const entry = routed(member)
		if (entry === undefined) continue
		const id = appEnvironmentId(member.appId, member.env)
		if (ids.has(id)) throw new Error(`gcp: the namespace ${namespaceId} holds ${id} twice`)
		if (hosts.has(entry.host)) throw new Error(`gcp: two members of the namespace ${namespaceId} are routed on ${entry.host}`)
		ids.add(id)
		hosts.add(entry.host)
		apps.push(contractProxyEntry({
			id,
			hosts: [entry.host],
			upstream: gcpProxyUpstream(member.appId, member.env),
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
