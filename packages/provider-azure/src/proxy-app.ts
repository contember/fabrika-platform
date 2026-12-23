// A namespace proxy's container app: the image `followAzureProxyBuild` recorded, run in the namespace's managed
// environment as its one app with external ingress, which dials each application at the address its manifest names.
//
// - **Secrets.** The IAM key (`FABRIKA_IAM_KEY`) and each routed member's proxy secret (`proxySecretVariable(<app>@<env>)`,
//   ADR-0022 rule 5) are secrets of the app, written with its PUT and never answered back (ADR-0004). The IAM issuer is a
//   plain value. Nothing of a secret is logged or recorded. An app holds 100 secrets, so a namespace routes 99 members.
// - **One revision per content.** The fingerprint is the sha256 of the app but its hosts, secrets' values included. A new
//   one draws a token, which the revision's suffix derives from, and both are recorded before the PUT (ADR-0044). A
//   repeated PUT names the same revision, so an answer that was lost is settled by sending the same again. A new secret
//   with the same image is a new revision, because a running one does not read it.
// - **The verdict is that revision's own**, by the rule of an application's run (`revisionObservation`). The app runs one
//   revision, so the old one serves until the new one's probes pass. One that failed is forgotten: the pass fails, and
//   the next reconcile makes another.
// - **A PUT refused with a 409** meets an operation on the same app, most likely its last PUT's. It is waited for.
//
// The app stands outside what a namespace's provision makes, so an operator who removes the namespace deletes it first.
//
// The members' hosts and their certificates are `proxy-hosts.ts`'s, once a revision serves. Under Azure's generated name,
// which no manifest routes, every request gets a 404.
//
// UNVERIFIED, from Microsoft's reference and none deployed: that a PUT with the suffix of an existing revision and the same
// template changes nothing, that dropping a departed member's secret is accepted while the old revision still names it,
// and the 409.

import { appEnvironmentId, proxySecretVariable, sha256Hex } from '@fabrika/auth-core'
import { type ProviderDeploymentNamespace, ProviderNamespaceError, type ProviderNamespaceMember } from '@fabrika/provider-contract'
import { AzureError } from './azure/arm'
import { type AppHost, checkWorkloadSpecs, type ContainerAppsClient, type ContainerAppSpec } from './azure/container-apps'
import type { AzureAppTarget, AzureNamespaceTarget } from './codecs'
import { azureNamespaceFailure, azureNamespaceTargetEnvelope, checkAzureProvisionedNamespace } from './namespace'
import type { AzureProxyStepInput } from './proxy-attempt'
import { azureNamespaceMemberHosts } from './proxy-manifest'
import { azureImageReference, azureNamespaceResources, azureRevisionSuffix } from './resources'
import { revisionObservation } from './run-attempt'
import { azureSecretName } from './workloads'

/** The proxy image's public listener, and the one that answers its health route alone (`packages/proxy`). */
export const AZURE_PROXY_PORT = 8080
export const AZURE_PROXY_HEALTH_PORT = 8081
export const AZURE_PROXY_HEALTH_PATH = '/healthz'
/** vCPU, the smallest size: the proxy is Caddy and one Bun binary. */
export const AZURE_NAMESPACE_PROXY_CPU = 0.25
/** The stable code of a proxy revision that did not come up. */
export const AZURE_PROXY_ROLLOUT_FAILED = 'azureProxyRollout'

/** How many secrets one container app holds. */
const MAX_APP_SECRETS = 100
const IAM_ISSUER = 'FABRIKA_IAM_ISSUER'
const IAM_KEY = 'FABRIKA_IAM_KEY'
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]'])

/** The IAM the proxy asks: its issuer's origin, and the key IAM knows as the proxy's. */
export interface AzureProxyIam {
	readonly issuer: string
	/** A credential: never logged, never recorded. */
	readonly key: string
}

/** The proxies' IAM as Control's configuration names it. A malformed one is refused by its field, never with the key. */
export function checkAzureProxyIam(iam: AzureProxyIam): AzureProxyIam {
	let issuer: URL
	try {
		issuer = new URL(iam.issuer)
	} catch {
		throw new Error("azure: the proxies' IAM issuer is not an absolute URL")
	}
	// The proxies send their key to the issuer across the network: plain http only to a loopback host (a local stack).
	const encrypted = issuer.protocol === 'https:' || (issuer.protocol === 'http:' && LOOPBACK_HOSTS.has(issuer.hostname))
	if (!encrypted || issuer.username !== '' || issuer.password !== '') {
		throw new Error("azure: the proxies' IAM issuer is not an https URL without credentials")
	}
	if (iam.key.trim() === '') throw new Error("azure: the proxies' IAM key is empty")
	return { issuer: issuer.origin, key: iam.key }
}

/** The proxy's secrets by variable name: the IAM key, and the proxy secret of each member the manifest routes. */
export function azureProxySecrets(members: readonly ProviderNamespaceMember[], iamKey: string): ReadonlyMap<string, string> {
	const secrets = new Map([[IAM_KEY, iamKey]])
	for (const { access, appId, env, proxySecret } of members) {
		if (access === undefined || proxySecret === undefined || proxySecret === '') continue
		// The manifest's entry id, by the same function, so the variable is the one the proxy reads for that entry.
		secrets.set(proxySecretVariable(appEnvironmentId(appId, env)), proxySecret)
	}
	return new Map([...secrets].sort(([one], [other]) => (one < other ? -1 : 1)))
}

export interface AzureProxyAppInput {
	readonly namespace: Pick<ProviderDeploymentNamespace, 'id' | 'env'>
	readonly installation: AzureAppTarget
	/** The recorded image's digest. */
	readonly imageDigest: string
	readonly iam: AzureProxyIam
	readonly members: readonly ProviderNamespaceMember[]
}

/** The proxy's container app but for the suffix of its revision, pure. */
export function azureProxyApp(input: AzureProxyAppInput): Omit<ContainerAppSpec, 'revisionSuffix'> {
	const { installation } = input
	const resources = azureNamespaceResources(input.namespace.id, input.namespace.env)
	const secrets = azureProxySecrets(input.members, input.iam.key)
	// Caddy's health route alone, on its own listener: the public one answers only what the manifest routes.
	const probe = { path: AZURE_PROXY_HEALTH_PATH, port: AZURE_PROXY_HEALTH_PORT }
	return {
		location: installation.location,
		managedEnvironment: resources.managedEnvironment,
		identity: resources.proxyIdentity,
		registryServer: `${installation.registry}.azurecr.io`,
		secrets: [...secrets].map(([name, value]) => ({ name: azureSecretName(name), value })),
		containers: [{
			name: 'proxy',
			image: azureImageReference(installation.registry, resources.proxyRepository, input.imageDigest),
			env: [{ name: IAM_ISSUER, value: input.iam.issuer }, ...[...secrets.keys()].map((name) => ({ name, secret: azureSecretName(name) }))],
			cpu: AZURE_NAMESPACE_PROXY_CPU,
			probes: [
				{ ...probe, type: 'startup', periodSeconds: 12, failureThreshold: 10, timeoutSeconds: 3 },
				{ ...probe, type: 'readiness', periodSeconds: 5, failureThreshold: 3, timeoutSeconds: 3 },
				{ ...probe, type: 'liveness', periodSeconds: 10, failureThreshold: 3, timeoutSeconds: 5 },
			],
		}],
		ingress: { external: true, targetPort: AZURE_PROXY_PORT },
		// One replica, always: a proxy that scaled to none would answer its first caller late.
		minReplicas: 1,
		maxReplicas: 1,
	}
}

/**
 * What the proxy's app is put to but its hosts, so any change of it is a new revision; the secrets with their values too,
 * because a revision reads them only as it starts. The values are random credentials, so their digest names none of
 * them. The hosts are the ingress's and their change makes no revision: `proxy-hosts.ts` compares them with the app.
 */
export const azureProxyAppFingerprint = (app: ReturnType<typeof azureProxyApp>): string => sha256Hex(JSON.stringify(app))

/** The PUT of the proxy's app: the revision `token` names, and the hosts the app is to have. */
export const azureProxyAppSpec = (app: ReturnType<typeof azureProxyApp>, token: string, hosts: readonly AppHost[]): ContainerAppSpec => ({
	...app,
	revisionSuffix: azureRevisionSuffix(token),
	ingress: { ...app.ingress, hosts },
})

/** Refuses, before anything is built, what the client would refuse of the proxy's app once it is. */
export function checkAzureProxyApp(input: Omit<AzureProxyAppInput, 'imageDigest'>): void {
	const app = azureProxyApp({ ...input, imageDigest: `sha256:${'0'.repeat(64)}` })
	if (app.secrets.length > MAX_APP_SECRETS) {
		throw new Error(`azure: a namespace routes at most ${MAX_APP_SECRETS - 1} applications, because its proxy's app holds a secret for each`)
	}
	checkWorkloadSpecs({ ...app, revisionSuffix: 'r0' }, null)
}

export interface AzureProxyAppStepInput extends AzureProxyStepInput {
	/** The namespace's members, read under its lease: their proxy secrets are the proxy's. */
	readonly members: readonly ProviderNamespaceMember[]
	readonly iam: AzureProxyIam
	readonly clients: { readonly apps: Pick<ContainerAppsClient, 'putContainerApp' | 'getContainerApp' | 'getRevision'> }
	/** A revision's token: a lowercase UUID. */
	readonly newToken?: () => string
}

/** Where the proxy's app stands: its revision still coming up, or serving. */
export interface AzureProxyAppState {
	readonly namespace: ProviderDeploymentNamespace
	readonly state: 'pending' | 'serving'
}

/** `target` without a revision of the proxy, so the next pass makes one. */
function withoutRevision(target: AzureNamespaceTarget): AzureNamespaceTarget {
	const { proxyAppFingerprint: _fingerprint, proxyAppToken: _token, ...rest } = target
	return rest
}

/**
 * One step of the proxy's app towards the recorded image and the current members: the PUT of a revision nothing is
 * recorded of, or one look at the recorded one. A revision Azure does not show is put again under its own name, unless
 * the app is still at work.
 */
export async function ensureAzureProxyApp(input: AzureProxyAppStepInput): Promise<AzureProxyAppState> {
	const { namespace, signal } = input
	const { apps } = input.clients
	try {
		const stored = checkAzureProvisionedNamespace(namespace, input.installation, input.proxySource)
		if (stored.proxyImageDigest === undefined) throw new Error("azure: the namespace's proxy has no image built to run")
		const { proxyApp } = azureNamespaceResources(namespace.id, namespace.env)
		const { installation, iam, members } = input
		const app = azureProxyApp({ namespace, installation, imageDigest: stored.proxyImageDigest, iam, members })
		const record = async (target: AzureNamespaceTarget): Promise<ProviderDeploymentNamespace> => {
			const recorded = { ...namespace, target: azureNamespaceTargetEnvelope(target) }
			await input.events.checkpoint(recorded)
			return recorded
		}
		const put = async (token: string): Promise<void> => {
			// The members' hosts the app has now, certificates and all: a PUT without them would take them off
			// (`proxy-hosts.ts`). Any other leaves with it: one added by hand may be of a form the client refuses, and it
			// must not hold up a revision that takes a route away.
			const routed = new Set(members.flatMap((member) => azureNamespaceMemberHosts(member)))
			const hosts = ((await apps.getContainerApp(proxyApp, signal))?.hosts ?? []).filter(({ host }) => routed.has(host))
			await input.events.boundary()
			try {
				await apps.putContainerApp(proxyApp, azureProxyAppSpec(app, token, hosts), signal)
			} catch (error) {
				if (!(error instanceof AzureError) || error.status !== 409) throw error
			}
		}
		const failed = async (what: string, retryable: boolean): Promise<never> => {
			await record(withoutRevision(stored))
			throw new ProviderNamespaceError(what, AZURE_PROXY_ROLLOUT_FAILED, retryable)
		}

		const proxyAppFingerprint = azureProxyAppFingerprint(app)
		const token = stored.proxyAppToken
		if (token === undefined || stored.proxyAppFingerprint !== proxyAppFingerprint) {
			const proxyAppToken = (input.newToken ?? (() => crypto.randomUUID()))()
			const recorded = await record({ ...stored, proxyAppFingerprint, proxyAppToken })
			await put(proxyAppToken)
			return { namespace: recorded, state: 'pending' }
		}

		const suffix = azureRevisionSuffix(token)
		const revision = await apps.getRevision(proxyApp, suffix, signal)
		if (revision === null) {
			const state = (await apps.getContainerApp(proxyApp, signal))?.provisioningState
			// No revision and a failed app: Azure refused what the PUT asked for, for one an image it may not pull yet.
			if (state === 'failed' || state === 'canceled') {
				return await failed(`azure: the proxy's app ${proxyApp} ended as ${state} without its revision`, true)
			}
			if (state !== 'inProgress' && state !== 'deleting') await put(token)
			return { namespace, state: 'pending' }
		}
		const observed = revisionObservation(`${proxyApp}--${suffix}`, revision)
		// Not retryable: the same content would most likely fail again, so an operator looks first.
		if (observed.state === 'failed') return await failed(observed.reason, false)
		return { namespace, state: observed.state === 'active' ? 'serving' : 'pending' }
	} catch (error) {
		throw azureNamespaceFailure(error)
	}
}
