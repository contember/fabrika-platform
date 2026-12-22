// The hosts of a namespace's proxy and their certificates (the Google Cloud idea's checklist, step 9): on every republish
// and reconcile, each host a member is routed on is claimed and given a certificate the installation's balancer serves.
// The AWS provider's `proxy-certificates.ts` is its model.
//
// - A host's three resources (`google/certificate-manager.ts`) carry one name derived from the host alone, so the name is
//   the claim: the first namespace to create them holds the host in the whole installation, told by their labels. A host
//   another namespace holds is `taken`, never taken over, and so is one of the installation's own.
// - Nothing is recorded before a create: a lost one is found by its name. The target keeps what the last pass read, for
//   the operator, written once per pass and only when it changed.
// - Nothing waits for a certificate and nothing fails on one: it waits for a DNS record the operator adds, which can take
//   days. The next reconcile reads it again.
// - Nothing is deleted. A member leaves its proxy for as long as its contract waits for approval, too, and a deleted
//   authorization would cost it a new DNS record. A host that left is marked `departed` and shown; the pass after the
//   operator deleted its authorization, the last of the three, forgets it.
// - One host never stops the others or the proxy. One no certificate is issued for is `refused`, and one Google answers
//   for in a way this provider does not read keeps what was recorded: both are shown, neither is a failure. Any other
//   failed call leaves its host as it was recorded and is answered beside what the pass read of the rest.
// - At most `GCP_MAX_PROXY_HOSTS` hosts, departed ones counted: one over it gets no certificate until another is gone.
//
// UNVERIFIED: that Google keeps trying a certificate for the days its DNS record may take (the operator is told what to
// do with one it gave up), and that it answers a create for a name it issues nothing for with `INVALID_ARGUMENT`; nothing
// was checked against a project.

import type {
	ProviderDeploymentNamespace,
	ProviderNamespaceEvents,
	ProviderNamespaceMember,
	ProviderNamespacePresentation,
} from '@fabrika/provider-contract'
import { GCP_MAX_PROXY_HOSTS, type GcpAppTarget, type GcpNamespaceTarget, type GcpProxyHost } from './codecs'
import type { CertificateManagerClient, HostResource } from './google/certificate-manager'
import { HOST } from './google/forms'
import { GoogleError, isThrottled } from './google/rest'
import { checkGcpProvisionedTarget, gcpNamespaceTargetEnvelope, type GcpProxySource } from './namespace'
import { gcpNamespaceMemberHosts } from './proxy-manifest'
import { gcpHostLabels, gcpHostResource } from './resources'

export interface GcpProxyHostsContext {
	readonly installation: GcpAppTarget
	readonly proxySource: GcpProxySource
	readonly certificates: CertificateManagerClient
	/** The installation's own hosts, lower-cased (IAM's, the console's): no namespace is given one. */
	readonly installationHosts: readonly string[]
}

export interface GcpProxyHostsInput {
	readonly namespace: ProviderDeploymentNamespace
	readonly members: readonly ProviderNamespaceMember[]
	readonly events: ProviderNamespaceEvents
	readonly signal: AbortSignal
}

export interface GcpProxyHostsResult {
	readonly namespace: ProviderDeploymentNamespace
	/** What the pass fails with once the proxy is published: a call a repeat may answer before one it may not. */
	readonly failure: GoogleError | null
}

/** The issue of a host whose resources Google answers in a form this provider does not read. */
const UNREADABLE = 'UNREADABLE'
/** The failures of a call that no other call would escape: the rest of the pass is left to the next one. */
const NO_ANSWER: ReadonlySet<string> = new Set(['timeout', 'unreachable', 'credentials'])

/** Claims the namespace's hosts, creates what their certificates lack, and answers the namespace with what was read. */
export async function ensureGcpProxyHosts(context: GcpProxyHostsContext, input: GcpProxyHostsInput): Promise<GcpProxyHostsResult> {
	const { certificates, installationHosts } = context
	const { namespace, events, signal } = input
	const target = checkGcpProvisionedTarget(namespace, context.installation, context.proxySource)
	const recorded = target.proxyHosts ?? []
	const labels = gcpHostLabels(namespace.id, namespace.env)
	const hosts = [...new Set(input.members.flatMap((member) => gcpNamespaceMemberHosts(member)))].sort()
	let failure: GoogleError | null = null
	let stopped = false

	/**
	 * What `read` answers of one host, or what `otherwise` keeps of it when the call fails: the failure is remembered,
	 * unless it is an answer about this host that this provider does not read, which `otherwise` is told to show.
	 */
	const held = async <T>(read: () => Promise<T>, otherwise: (unreadable: boolean) => T): Promise<T> => {
		try {
			return await read()
		} catch (error) {
			// Google's own failure alone: an abort, or a lease that is lost, ends the pass here.
			if (!(error instanceof GoogleError) || signal.aborted) throw error
			const unreadable = error.code === 'invalid_answer'
			if (!unreadable && (failure === null || (error.retryable && !failure.retryable))) failure = error
			stopped ||= NO_ANSWER.has(error.code) || isThrottled(error)
			return otherwise(unreadable)
		}
	}

	const isHeld = (resource: HostResource, host: string): boolean =>
		resource.host === host && Object.entries(labels).every(([key, value]) => resource.labels[key] === value)

	/**
	 * The resource `read` finds, created when there is none: `requested` when Google does not show the new one yet,
	 * `refused` when it creates none for this name.
	 */
	const ensure = async <T extends HostResource>(
		read: () => Promise<T | null>,
		create: () => Promise<void>,
	): Promise<T | 'requested' | 'refused'> => {
		const found = await read()
		if (found !== null) return found
		await events.boundary()
		try {
			await create()
		} catch (error) {
			if (error instanceof GoogleError && error.code === 'INVALID_ARGUMENT') return 'refused'
			throw error
		}
		// Whoever created it: one another namespace made in between is told by its labels.
		return (await read()) ?? 'requested'
	}

	const claim = async (host: string, current: GcpProxyHost | undefined): Promise<GcpProxyHost> => {
		if (installationHosts.includes(host)) return { host, state: 'taken' }
		if (!HOST.test(host)) return { host, state: 'refused' }
		const name = gcpHostResource(host)
		const request = { name, host, labels }
		// What the pass knows of the host so far: its DNS record is shown also when a later call fails.
		let known: Pick<GcpProxyHost, 'host' | 'recordName' | 'recordValue'> = { host }
		const read = async (): Promise<GcpProxyHost> => {
			const authorization = await ensure(
				() => certificates.getAuthorization(name, signal),
				() => certificates.createAuthorization(request, signal),
			)
			if (typeof authorization === 'string') return { host, state: authorization }
			// The authorization is the claim: without it, nothing else of the host is created.
			if (!isHeld(authorization, host)) return { host, state: 'taken' }
			const { record } = authorization
			if (record !== null) known = { host, recordName: record.name, recordValue: record.value }
			const certificate = await ensure(() => certificates.getCertificate(name, signal), () => certificates.createCertificate(request, signal))
			if (typeof certificate === 'string') return { ...known, state: certificate }
			if (!isHeld(certificate, host)) return { host, state: 'taken' }
			const entry = await ensure(() => certificates.getMapEntry(name, signal), () => certificates.createMapEntry(request, signal))
			if (typeof entry === 'string') return { ...known, state: entry }
			if (!isHeld(entry, host) || !entry.certificates.includes(name)) return { host, state: 'taken' }
			const state = certificate.state === 'active' && !entry.active ? 'provisioning' : certificate.state
			return { ...known, state, ...(state === 'active' || certificate.issue === null ? {} : { issue: certificate.issue }) }
		}
		return held(read, (unreadable) => ({
			...(current === undefined || (current.state === 'requested' && known.recordName !== undefined)
				? { ...known, state: 'requested' }
				: currentAgain(current)),
			...(unreadable ? { issue: UNREADABLE } : {}),
		}))
	}

	const next: GcpProxyHost[] = []
	// The hosts that left: read again, so one the operator deleted is forgotten and frees its place. A `taken` one too: its
	// authorization can be this namespace's and only its certificate or entry somebody else's.
	for (const current of recorded) {
		if (hosts.includes(current.host) || !HOST.test(current.host)) continue
		const left: GcpProxyHost = { ...current, departed: true }
		const keeps = async (): Promise<boolean> => {
			const authorization = await certificates.getAuthorization(gcpHostResource(current.host), signal)
			if (authorization !== null) return isHeld(authorization, current.host)
			// One just created that no pass has read yet: asked for once more.
			return current.state === 'requested' && current.recordName === undefined && current.departed !== true
		}
		if (stopped || (await held(keeps, () => true))) next.push(left)
	}
	// The recorded ones first: a new host never takes the place of one that has it.
	const recordOf = (host: string): GcpProxyHost | undefined => recorded.find((entry) => entry.host === host)
	const candidates = [...hosts.filter((host) => recordOf(host) !== undefined), ...hosts.filter((host) => recordOf(host) === undefined)]
	for (const host of candidates.slice(0, Math.max(0, GCP_MAX_PROXY_HOSTS - next.length))) {
		const current = recordOf(host)
		if (!stopped) next.push(await claim(host, current))
		else if (current !== undefined) next.push(currentAgain(current))
	}
	next.sort((a, b) => (a.host < b.host ? -1 : 1))

	const { proxyHosts: _previous, ...rest } = target
	const changed: GcpNamespaceTarget = next.length === 0 ? rest : { ...rest, proxyHosts: next }
	const envelope = gcpNamespaceTargetEnvelope(changed)
	if (JSON.stringify(envelope.payload) === JSON.stringify(gcpNamespaceTargetEnvelope(target).payload)) return { namespace, failure }
	const written = { ...namespace, target: envelope }
	await events.checkpoint(written)
	return { namespace: written, failure }
}

/** `entry` as recorded, of a host a member is routed on. */
function currentAgain({ departed: _departed, ...entry }: GcpProxyHost): GcpProxyHost {
	return entry
}

/** What the operator does about one host, or `null` when there is nothing to do. */
function instructionOf(entry: GcpProxyHost): string | null {
	const { host, state, recordName, recordValue } = entry
	const name = gcpHostResource(host)
	const three = `its entry in the certificate map, then its certificate, then its DNS authorization in Certificate Manager, all named ${name}`
	if (entry.departed === true && state === 'taken') {
		return `No application is routed on ${host} any more, and this namespace still holds its DNS authorization ${name} in Certificate Manager. When it is not coming back, delete the authorization; the certificate or map entry of that name is somebody else's. The next reconcile forgets the host.`
	}
	if (entry.departed !== true && entry.issue === UNREADABLE) {
		return `Google's answer about ${host} is not one this version of Fabrika reads: look at the resources named ${name} in Certificate Manager.`
	}
	if (entry.departed === true) {
		return `No application is routed on ${host} any more. When it is not coming back, delete ${three}, and its DNS record; the next reconcile forgets it.`
	}
	switch (state) {
		case 'active':
			return null
		case 'refused':
			return `No certificate is issued for ${host}: only a public DNS name gets one. Give its application another host.`
		case 'taken':
			return `${host} is held by the installation, another namespace or somebody else, so this namespace does not get it. To move it here from another namespace, delete the HTTPRoute ${name} in that one's Kubernetes namespace (the balancer follows the oldest route of a host), then ${three}, then reconcile this one.`
		case 'failed':
			return `Google gave up on the certificate of ${host}. Check its DNS record, delete its entry in the certificate map and then its certificate in Certificate Manager, both named ${name}, and reconcile the namespace to request a new one.`
		case 'requested':
			return `The certificate of ${host} was just requested: reconcile the namespace in a minute. If that does not help, look for another entry of ${host} in the certificate map.`
		case 'provisioning':
			return recordName === undefined || recordValue === undefined
				? `Google has not named the DNS record of ${host} yet: reconcile the namespace in a minute.`
				: `${host} needs the DNS record ${recordName} CNAME ${recordValue}. Add it, keep it in place (the certificate is renewed with it), and reconcile the namespace.`
	}
}

/** `presentation` with the namespace's hosts: each one's state and DNS record, and what the operator does about it. */
export function withGcpProxyHosts(presentation: ProviderNamespacePresentation, target: GcpNamespaceTarget): ProviderNamespacePresentation {
	const hosts = target.proxyHosts ?? []
	const full = hosts.length < GCP_MAX_PROXY_HOSTS
		? []
		: [`The namespace holds ${GCP_MAX_PROXY_HOSTS} hosts, the most it can: a new one gets a certificate only once one that left is deleted.`]
	return {
		...presentation,
		facts: [
			...presentation.facts,
			...hosts.flatMap(({ host, state, issue, recordName, recordValue }) => [
				{ label: `Certificate for ${host}`, value: issue === undefined ? state : `${state} (${issue})` },
				...(recordName === undefined || recordValue === undefined
					? []
					: [{ label: `DNS record for ${host}`, value: `${recordName} CNAME ${recordValue}` }]),
			]),
		],
		instructions: [...presentation.instructions, ...hosts.flatMap((entry) => instructionOf(entry) ?? []), ...full],
	}
}
