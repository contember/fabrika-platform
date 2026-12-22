// The certificates of the installation's three hosts, in Certificate Manager like every namespace's (`proxy-hosts.ts`): a
// DNS authorization, a certificate and an entry in the installation's map for each, all named after the host. The
// operator's command makes them, not the OpenTofu module, because the hosts are an install's choice (`platform-credentials.ts`).
//
// - **A resource is the installation's by its labels.** One of the same name with others is a namespace's or somebody
//   else's, and stops the run: the installation takes no host from an application.
// - **Nothing is changed or deleted.** An installation that moves to another host leaves the old one's three resources and
//   its DNS record to the operator.
// - **One look, no waiting.** Google issues a certificate once the host's CNAME is in DNS, which the operator adds after
//   the first look names it. The command looks again until every host is `active`.

import type { PlatformHosts } from '@fabrika/installation-init'
import type { CertificateManagerClient, HostResource } from '../google/certificate-manager'
import { GCP_INSTALLATION_LABELS, gcpHostResource } from '../resources'
import { gcpPlatformHosts } from './platform-proxy'

export interface GcpPlatformHost {
	readonly host: string
	/** `requested` until Google shows all three resources, `active` once the balancer serves the certificate. */
	readonly state: 'requested' | 'provisioning' | 'active' | 'failed'
	/** The CNAME the operator adds and keeps; `null` until Google names it. */
	readonly record: { readonly name: string; readonly value: string } | null
	/** Why the certificate is not issued, in Google's own word. */
	readonly issue: string | null
}

/** Makes what the certificates of the installation's hosts lack, and answers where each one is. */
export async function ensureGcpPlatformHosts(
	certificates: CertificateManagerClient,
	hosts: PlatformHosts,
	signal?: AbortSignal,
): Promise<readonly GcpPlatformHost[]> {
	/** The resource `read` finds, made when there is none; `null` when Google does not show the new one yet. */
	const ensure = async <T extends HostResource>(host: string, read: () => Promise<T | null>, create: () => Promise<void>): Promise<T | null> => {
		let found = await read()
		if (found === null) {
			await create()
			found = await read()
		}
		if (found === null) return null
		const { labels } = found
		if (found.host !== host || Object.entries(GCP_INSTALLATION_LABELS).some(([key, value]) => labels[key] !== value)) {
			throw new Error(
				`gcp: ${host} is held in Certificate Manager by ${
					gcpHostResource(host)
				}, which is not the installation's: a namespace's application may be routed on it`,
			)
		}
		return found
	}
	const states: GcpPlatformHost[] = []
	for (const host of gcpPlatformHosts(hosts)) {
		const name = gcpHostResource(host)
		const request = { name, host, labels: GCP_INSTALLATION_LABELS }
		const requested = { host, state: 'requested', record: null, issue: null } as const
		const authorization = await ensure(
			host,
			() => certificates.getAuthorization(name, signal),
			() => certificates.createAuthorization(request, signal),
		)
		if (authorization === null) {
			states.push(requested)
			continue
		}
		const { record } = authorization
		const certificate = await ensure(host, () => certificates.getCertificate(name, signal), () => certificates.createCertificate(request, signal))
		const entry = certificate === null
			? null
			: await ensure(host, () => certificates.getMapEntry(name, signal), () => certificates.createMapEntry(request, signal))
		if (certificate === null || entry === null) {
			states.push({ ...requested, record })
			continue
		}
		if (!entry.certificates.includes(name)) throw new Error(`gcp: the certificate map's entry ${name} serves another certificate than ${host}'s`)
		const state = certificate.state === 'active' && !entry.active ? 'provisioning' : certificate.state
		states.push({ host, state, record, issue: state === 'active' ? null : certificate.issue })
	}
	return states
}
