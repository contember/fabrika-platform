// What the operator reads of a namespace's hosts (`proxy-hosts.ts`): where each stands, the DNS records it needs, and what
// to do about one that is not served. Pure, over what the namespace's target records.

import type { AzureNamespaceTarget, AzureProxyHost } from './codecs'
import { hostRecords } from './host-records'
import { azureNamespaceCertificateName } from './resources'

/** What the operator reads of the hosts: each with its state and DNS records, and what a host that is not served needs. */
export function azureProxyHostsPresentation(
	target: AzureNamespaceTarget,
	resources: { readonly managedEnvironment: string; readonly proxyApp: string },
): { readonly facts: readonly { readonly label: string; readonly value: string }[]; readonly instructions: readonly string[] } {
	const { proxyDomain: defaultDomain, proxyHosts: hosts = [], proxyVerificationId: verificationId } = target
	if (defaultDomain === undefined || verificationId === undefined) return { facts: [], instructions: [] }
	const need = ({ host, reason, state }: AzureProxyHost): readonly string[] => {
		switch (state) {
			case 'served':
				return []
			case 'records':
				return [
					`${host} needs both its DNS records. The CNAME must point straight at the proxy, not through a CDN, so ${host} cannot be the apex of its zone. Then reconcile the namespace.`,
				]
			case 'certificate':
				return [
					`${host} is waiting for its certificate, which Azure issues within minutes once both DNS records are public. Then reconcile the namespace.`,
				]
			case 'refused':
				return [`Azure refused ${host}${reason === undefined ? '' : ` (${reason})`}. The next reconcile tries again.`]
			case 'failed':
				return [
					`Azure could not issue the certificate of ${host}: check its DNS records and that a CAA record of the zone allows digicert.com, delete the managed certificate ${
						azureNamespaceCertificateName(host)
					} of ${resources.managedEnvironment}, then reconcile the namespace.`,
				]
		}
	}
	return {
		facts: hosts.flatMap(({ host, state }) => {
			const [points, owns] = hostRecords(host, resources.proxyApp, { defaultDomain, verificationId })
			return [
				{ label: `Host ${host}`, value: STATES[state] },
				...[points, owns].flatMap((record) => record === undefined ? [] : [{ label: `DNS ${record.type} ${record.name}`, value: record.value }]),
			]
		}),
		instructions: [
			...hosts.flatMap(need),
			...(hosts.length === 0 ? [] : ['Keep both DNS records of every host: Azure renews its certificate by them.']),
		],
	}
}

const STATES: Readonly<Record<AzureProxyHost['state'], string>> = {
	records: 'waiting for its DNS records',
	certificate: 'waiting for its certificate',
	served: 'served',
	refused: 'refused by Azure',
	failed: 'its certificate failed',
}
