// The hosts of a namespace's proxy: each routed member's domain on the proxy's app, with a certificate Azure manages.
//
// - **A host goes through three steps**, as the platform's own do (`installation/platform-proxy.ts`): its two DNS records
//   are in place, it is put on the app without a certificate, and once Azure issued one it is bound. The records are the
//   operator's, so they are shown from the first pass on, and a host whose records are missing is not put on the app:
//   Azure would refuse it. Validation and every renewal need both records, so they stay for good.
// - **The app itself says which hosts it has.** Nothing is decided by what the target records: that is for the operator
//   to read. A host that is bound is left as it is, so a certificate an operator uploaded and bound by hand stays.
// - **One change, one PUT**, each repeating the hosts that are there, since a PUT sets them whole. So a host Azure refuses
//   is known by its own PUT, is recorded with Azure's code and left out until the next pass, and holds up no other.
//   The PUT names the revision that serves, so it makes none.
// - **No host fails a pass.** The proxy serves without it. `wait: 'active'` gives the hosts `AZURE_HOSTS_WAIT_MS`, for a
//   certificate only one this pass asked for: an older one still pending waits on DNS or on Azure, maybe for days. The
//   operator reconciles the namespace once the records are there.
// - **A certificate that failed stays**, because another would fail for the same reason (a CAA record that does not allow
//   DigiCert, a record gone). The operator deletes it, and the next pass asks anew.
// - **A host that left is taken off the app.** Its certificate stays in the managed environment: Control deletes nothing.
//
// UNVERIFIED, from Microsoft's reference and none deployed: what `installation/platform-proxy.ts` lists of hosts and
// certificates, that Azure refuses a host in the PUT's own answer, and that a PUT which changes the hosts alone makes no
// revision.

import type { ProviderDeploymentNamespace, ProviderNamespaceMember } from '@fabrika/provider-contract'
import { armResourcePath, AzureError } from './azure/arm'
import type { AppHost } from './azure/container-apps'
import type { PlatformEdgeClient } from './azure/platform-edge'
import type { AzureNamespaceTarget, AzureProxyHost } from './codecs'
import { type HostRecordLookup, hostRecords, lenientLookup, missingHostRecords } from './host-records'
import { azureNamespaceTargetEnvelope, checkAzureProvisionedNamespace } from './namespace'
import { azureProxyApp, azureProxyAppSpec, type AzureProxyAppStepInput } from './proxy-app'
import type { AzureProxyStepInput } from './proxy-attempt'
import { azureNamespaceMemberHosts } from './proxy-manifest'
import { azureNamespaceCertificateName, azureNamespaceResources } from './resources'

/** How often the app and its certificates are read while a pass waits for them. */
const POLL_MS = 10_000
/** How long a pass may take over the hosts once the proxy serves. */
export const AZURE_HOSTS_WAIT_MS = 5 * 60_000

/** The routed hosts, sorted. */
const routedHosts = (members: readonly ProviderNamespaceMember[]): readonly string[] =>
	[...new Set(members.flatMap((member) => azureNamespaceMemberHosts(member)))].sort()

/** Records `change` of the target, or nothing where the target says so already. */
async function recorded(input: AzureProxyStepInput, change: Partial<AzureNamespaceTarget>): Promise<ProviderDeploymentNamespace> {
	const stored = checkAzureProvisionedNamespace(input.namespace, input.installation, input.proxySource)
	const target = azureNamespaceTargetEnvelope({ ...stored, ...change })
	if (JSON.stringify(target) === JSON.stringify(azureNamespaceTargetEnvelope(stored))) return input.namespace
	const namespace = { ...input.namespace, target }
	await input.events.checkpoint(namespace)
	return namespace
}

const hostsOf = (hosts: readonly AzureProxyHost[]): Pick<AzureNamespaceTarget, 'proxyHosts'> => ({
	proxyHosts: hosts.length === 0 ? undefined : hosts,
})

export interface AzureProxyRecordsInput extends AzureProxyStepInput {
	readonly members: readonly ProviderNamespaceMember[]
	readonly clients: { readonly edge: Pick<PlatformEdgeClient, 'getEdge'> }
}

/**
 * Records what the DNS records of the members' hosts hold, and each host nothing is known of yet, before anything is
 * built: the operator can make the records while the proxy is.
 */
export async function recordAzureProxyRecords(input: AzureProxyRecordsInput): Promise<ProviderDeploymentNamespace> {
	const hosts = routedHosts(input.members)
	const known = checkAzureProvisionedNamespace(input.namespace, input.installation, input.proxySource).proxyHosts ?? []
	if (hosts.length === 0) return recorded(input, hostsOf([]))
	const { managedEnvironment } = azureNamespaceResources(input.namespace.id, input.namespace.env)
	const edge = await input.clients.edge.getEdge(managedEnvironment, input.signal)
	if (edge === null) throw new Error(`azure: the managed environment ${managedEnvironment} is gone; reconcile the namespace`)
	return recorded(input, {
		proxyDomain: edge.defaultDomain,
		proxyVerificationId: edge.verificationId,
		...hostsOf(hosts.map((host): AzureProxyHost => known.find((entry) => entry.host === host) ?? { host, state: 'records' })),
	})
}

export interface AzureProxyHostsInput extends AzureProxyAppStepInput {
	readonly clients: AzureProxyAppStepInput['clients'] & { readonly edge: Pick<PlatformEdgeClient, 'getCertificate' | 'putCertificate'> }
	/** DNS as Control sees it. */
	readonly lookup: HostRecordLookup
	readonly wait: 'started' | 'active'
	readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>
	readonly now: () => number
}

/** One PUT of the hosts. `host` is the one it adds or binds; `null` where it takes off those that left. */
interface HostsChange {
	readonly host: string | null
	readonly hosts: readonly AppHost[]
}

/**
 * Brings the app that serves to its members' hosts, one change at a time. `settled` is false while a change or a
 * certificate this call asked for is still under way when the wait ends.
 */
export async function settleAzureProxyHosts(
	input: AzureProxyHostsInput,
): Promise<{ readonly namespace: ProviderDeploymentNamespace; readonly settled: boolean }> {
	const { installation, members, now, signal } = input
	const { apps, edge } = input.clients
	const giveUpAt = now() + (input.wait === 'active' ? AZURE_HOSTS_WAIT_MS : 0)
	const lookup = lenientLookup(input.lookup)
	const hosts = routedHosts(members)
	let { namespace } = input
	const stored = checkAzureProvisionedNamespace(namespace, installation, input.proxySource)
	const { proxyAppToken: token, proxyDomain: defaultDomain, proxyImageDigest: imageDigest, proxyVerificationId: verificationId } = stored
	if (token === undefined || imageDigest === undefined) throw new Error("azure: the namespace's proxy has no revision to give hosts to")
	const { managedEnvironment, proxyApp } = azureNamespaceResources(namespace.id, namespace.env)
	const app = azureProxyApp({ namespace, installation, imageDigest, iam: input.iam, members })

	/** What Azure refused in this call, each host with its code; `null` stands for the removal. */
	const refused = new Map<string | null, string>()
	const requested = new Set<string>()
	const inDns = new Map<string, boolean>()
	let asked: string | undefined

	const hasRecords = async (host: string): Promise<boolean> => {
		if (defaultDomain === undefined || verificationId === undefined) return false
		const known = inDns.get(host)
		if (known !== undefined) return known
		const found = (await missingHostRecords(hostRecords(host, proxyApp, { defaultDomain, verificationId }), lookup)).length === 0
		inDns.set(host, found)
		return found
	}
	/** Runs a call about `host`. One Azure refuses for good is remembered, one it may take later is left to a later look. */
	const attempt = async <T>(host: string | null, call: () => Promise<T>): Promise<T | undefined> => {
		try {
			return await call()
		} catch (error) {
			// A pass that was cut off says nothing of the host.
			if (!(error instanceof AzureError) || signal.aborted) throw error
			if (!error.retryable && error.status !== 409) refused.set(host, error.code)
			return undefined
		}
	}
	/** A host that is on the app without a certificate: the certificate's state, or the one to bind it with. */
	const certificate = async (host: string): Promise<{ readonly bind: string } | 'certificate' | 'failed'> => {
		const name = azureNamespaceCertificateName(host)
		const found = await attempt(host, () => edge.getCertificate(managedEnvironment, name, signal))
		if (found === null) {
			await attempt(host, () => edge.putCertificate(managedEnvironment, name, { host, location: installation.location }, signal))
			requested.add(host)
		}
		if (found?.state === 'failed') return 'failed'
		if (found?.state !== 'issued') return 'certificate'
		return { bind: armResourcePath(installation, 'Microsoft.App', ['managedEnvironments', managedEnvironment, 'managedCertificates', name]) }
	}
	/** Where each host stands, and the first change the app still needs. */
	const look = async (live: readonly AppHost[]): Promise<{ readonly states: readonly AzureProxyHost[]; readonly change: HostsChange | undefined }> => {
		const kept = live.filter(({ host }) => hosts.includes(host))
		let change: HostsChange | undefined = kept.length < live.length && !refused.has(null) ? { host: null, hosts: kept } : undefined
		const states: AzureProxyHost[] = []
		for (const host of hosts) {
			const on = kept.find((entry) => entry.host === host)
			let state: AzureProxyHost['state'] = 'served'
			if (on === undefined) {
				state = (await hasRecords(host)) ? 'certificate' : 'records'
				if (state === 'certificate' && !refused.has(host)) change ??= { host, hosts: [...kept, { host }] }
			} else if (on.certificateId === undefined && on.auto !== true && !refused.has(host)) {
				const found = await certificate(host)
				state = typeof found === 'string' ? found : 'certificate'
				if (typeof found !== 'string') {
					change ??= { host, hosts: kept.map((entry) => (entry.host === host ? { host, certificateId: found.bind } : entry)) }
				}
			}
			const reason = refused.get(host)
			states.push(reason === undefined ? { host, state } : { host, state: 'refused', reason })
		}
		return { states, change }
	}

	for (;;) {
		const current = await apps.getContainerApp(proxyApp, signal)
		if (current === null) return { namespace, settled: true }
		let working = current.provisioningState === 'inProgress'
		if (!working) {
			const { states, change } = await look(current.hosts ?? [])
			namespace = await recorded({ ...input, namespace }, hostsOf(states))
			working = states.some(({ host, state }) => state === 'certificate' && requested.has(host))
			if (change !== undefined) {
				const key = JSON.stringify(change)
				// Azure took this very PUT, has ended its work, and the app is not as the PUT asked.
				if (key === asked) refused.set(change.host, 'NotApplied')
				else {
					await input.events.boundary()
					if ((await attempt(change.host, () => apps.putContainerApp(proxyApp, azureProxyAppSpec(app, token, change.hosts), signal))) !== undefined) {
						asked = key
					}
				}
				// A refusal changes what is next, so it is looked at again at once.
				if (refused.has(change.host)) continue
				working = true
			}
		}
		if (!working) return { namespace, settled: true }
		if (now() >= giveUpAt) return { namespace, settled: false }
		await input.sleep(POLL_MS, signal)
	}
}
