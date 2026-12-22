// A namespace proxy's republish: its image built for the current members (`proxy-attempt.ts`), its objects written
// (`proxy.ts`) and its rollout followed, each step resumable from what the namespace's target and the cluster record. The
// AWS provider's `proxy-republish.ts` is its model.
//
// - One pass does the step that is next: no image of the current inputs, start its build or follow the one in flight;
//   an image, apply the proxy's objects and read the rollout.
// - The rollout needs no marker of its own (ADR-0044): every object is applied, the Secret is named after its content and
//   the Deployment names it and the image, so applying again what is there changes nothing and starts no rollout. The
//   Deployment is the record of where it stands.
// - A failed rollout is not reverted: the earlier version's pods serve on while the new one's are not ready. It fails with
//   `GCP_PROXY_ROLLOUT_FAILED`; a pod that becomes ready later completes it, and a new image or Secret starts another.
// - Once a rollout completed, every other Secret of the proxy is deleted, those of kept versions too: nothing here goes
//   back to one, and a replaced IAM key or proxy secret must not stay in the cluster.
// - `wait: 'started'` answers unsettled once the build is submitted, and Control's reconcile carries on; `'active'` follows
//   to the end or for `GCP_PROXY_WAIT_MS`. A reconcile republishes too, because Control queues one for a change of members
//   it could not publish at once, and a changed IAM key reaches the proxy only so.
//
// NOT BUILT YET: the balancer's route, health check policy and certificates, so nothing outside reaches the proxy.
//
// UNVERIFIED: that an Autopilot cluster replaces the one pod without a gap (the surge and the drain) follows the
// Deployment's documentation; no cluster was used.

import {
	applyObject,
	deleteObject,
	deploymentAddress,
	type KubernetesAddress,
	type KubernetesClient,
	listIdentities,
	networkPolicyAddress,
	readDeployment,
	rolloutState,
	secretAddress,
	serviceAddress,
} from '@fabrika/kubernetes'
import {
	type ProviderDeploymentNamespace,
	type ProviderNamespaceCapabilities,
	ProviderNamespaceError,
	type ProviderNamespaceRepublishInput,
	type ProviderNamespaceRepublishResult,
} from '@fabrika/provider-contract'
import { gcpImageRepository } from './build'
import { checkGcpProvisionedTarget, gcpNamespaceFailure } from './namespace'
import { GCP_PROXY_NAME, type GcpProxyIam, gcpProxyObjects, gcpProxySecretName, gcpProxySecrets } from './proxy'
import { followGcpProxyBuild, type GcpProxyBuildContext, gcpProxyBuildInputs, gcpProxyManifestFile, startGcpProxyBuild } from './proxy-attempt'
import { gcpNamespaceMemberHosts } from './proxy-manifest'
import { gcpKubernetesNamespace, gcpNamespaceLabels, gcpProxyImage, PROXY_SELECTOR } from './resources'

/** How often a build or a rollout is read while a republish waits for it. */
export const GCP_PROXY_POLL_MS = 10_000
/** How long a republish or a reconcile waits before it answers unsettled. */
export const GCP_PROXY_WAIT_MS = 15 * 60_000
/** The code of a rollout that made no progress within its deadline. */
export const GCP_PROXY_ROLLOUT_FAILED = 'gcpProxyRollout'
/** The code of a reconcile whose proxy was still moving when its wait ran out: a later one carries on. */
export const GCP_PROXY_PENDING = 'gcpProxyPending'

export interface GcpProxyRepublishContext extends GcpProxyBuildContext {
	readonly kubernetes: KubernetesClient
	readonly iam: GcpProxyIam
	readonly now?: () => number
}

type RepublishInput = Pick<ProviderNamespaceRepublishInput, 'namespace' | 'members' | 'events' | 'signal' | 'wait'>

/** Writes the proxy's objects of `image` for the current members: what a pod needs before the Deployment. */
async function applyProxy(
	{ kubernetes, iam }: GcpProxyRepublishContext,
	{ namespace, members, events, signal }: RepublishInput,
	image: string,
): Promise<void> {
	const within = gcpKubernetesNamespace(namespace.id, namespace.env)
	const objects = gcpProxyObjects({ namespace, image, members, iam })
	const secretName = gcpProxySecretName(gcpProxySecrets(members, iam.key))
	const apply = (kind: string, address: KubernetesAddress, object: Readonly<Record<string, unknown>>) =>
		applyObject(kubernetes, `${kind}.Apply`, address, object, signal)
	await events.boundary()
	await apply('Secrets', secretAddress(within, secretName), objects.secret)
	await apply('NetworkPolicies', networkPolicyAddress(within, GCP_PROXY_NAME), objects.policy)
	await apply('Services', serviceAddress(within, GCP_PROXY_NAME), objects.service)
	await events.boundary()
	await apply('Deployments', deploymentAddress(within, GCP_PROXY_NAME), objects.deployment)
}

/** Reads the proxy's rollout once. Complete, the Secrets of its earlier versions are deleted before it is answered. */
async function followRollout(
	{ kubernetes, iam }: GcpProxyRepublishContext,
	{ namespace, members, events, signal }: RepublishInput,
): Promise<boolean> {
	const within = gcpKubernetesNamespace(namespace.id, namespace.env)
	const deployment = await readDeployment(kubernetes, within, GCP_PROXY_NAME, signal)
	if (deployment === null) {
		throw new ProviderNamespaceError("gcp: the proxy's Deployment was deleted meanwhile; the next pass writes it again", GCP_PROXY_PENDING, true)
	}
	const state = rolloutState(deployment)
	if (state === 'failed') {
		const message = "gcp: the proxy's new version did not become ready within its deadline; the earlier one, if any, serves on"
		throw new ProviderNamespaceError(message, GCP_PROXY_ROLLOUT_FAILED, false)
	}
	if (state !== 'complete') return false
	const current = gcpProxySecretName(gcpProxySecrets(members, iam.key))
	const labels = { ...gcpNamespaceLabels(namespace.id, namespace.env), ...PROXY_SELECTOR }
	const earlier = (await listIdentities(kubernetes, 'Secrets.List', secretAddress(within), labels, signal))
		.filter(({ name }) => name !== current && name.startsWith(`${GCP_PROXY_NAME}-`))
	if (earlier.length > 0) await events.boundary()
	for (const { name } of earlier) await deleteObject(kubernetes, 'Secrets.Delete', secretAddress(within, name), signal)
	return true
}

/** Brings the namespace's proxy to its members; settled once the version of them serves. */
export async function republishGcpProxy(context: GcpProxyRepublishContext, input: RepublishInput): Promise<ProviderNamespaceRepublishResult> {
	try {
		return await republish(context, input)
	} catch (error) {
		throw gcpNamespaceFailure(error)
	}
}

async function republish(context: GcpProxyRepublishContext, input: RepublishInput): Promise<ProviderNamespaceRepublishResult> {
	const { installation, proxySource, trustedProxies } = context
	const { members, events, signal, wait } = input
	const now = context.now ?? Date.now
	const giveUpAt = now() + (wait === 'active' ? GCP_PROXY_WAIT_MS : 0)
	const manifest = gcpProxyManifestFile(input.namespace, members)
	const repository = gcpImageRepository(installation, gcpProxyImage(input.namespace.id, input.namespace.env))
	let namespace: ProviderDeploymentNamespace = input.namespace
	let applied = false
	for (;;) {
		const target = checkGcpProvisionedTarget(namespace, installation, proxySource)
		const inputs = gcpProxyBuildInputs(target, manifest, trustedProxies)
		const { proxyBuildToken, proxyBuildInputs, proxyBuildId, proxyImageDigest, proxyImageInputs } = target
		if (proxyBuildToken === undefined && proxyImageDigest !== undefined && proxyImageInputs === inputs) {
			if (!applied) await applyProxy(context, { ...input, namespace }, `${repository}@${proxyImageDigest}`)
			applied = true
			if (await followRollout(context, { ...input, namespace })) return { namespace, settled: true }
		} else if (proxyBuildId !== undefined && proxyBuildInputs === inputs) {
			const followed = await followGcpProxyBuild(context, { namespace, events, signal })
			namespace = followed.namespace
			if (followed.state === 'built') continue
		} else {
			namespace = await startGcpProxyBuild(context, { namespace, members, events, signal })
			continue
		}
		if (now() >= giveUpAt) return { namespace, settled: false }
		await context.sleep(GCP_PROXY_POLL_MS, signal)
	}
}

/**
 * The namespace capabilities with the proxy: `republish`, the hosts it routes a member on, and a reconcile that brings
 * the proxy to the current members after the namespace itself. One without members and without a proxy has nothing to
 * publish; one whose last member left still does.
 */
export function withGcpProxyRepublish(base: ProviderNamespaceCapabilities, context: GcpProxyRepublishContext): ProviderNamespaceCapabilities {
	return {
		...base,
		memberHosts: gcpNamespaceMemberHosts,
		republish: (input) => republishGcpProxy(context, input),
		reconcile: async (input) => {
			const namespace = await base.reconcile(input)
			const { proxyBuildToken, proxyImageDigest } = checkGcpProvisionedTarget(namespace, context.installation, context.proxySource)
			if (input.members.length === 0 && proxyBuildToken === undefined && proxyImageDigest === undefined) return namespace
			const result = await republishGcpProxy(context, { ...input, namespace, wait: 'active' })
			if (result.settled) return result.namespace
			throw new ProviderNamespaceError("gcp: the namespace's proxy is still being published; a later reconcile carries on", GCP_PROXY_PENDING, true)
		},
	}
}
