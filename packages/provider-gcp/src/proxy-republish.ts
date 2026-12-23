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
//   It is believed once two reads in a row say so: going back to a version whose ReplicaSet is still there, the
//   Deployment's controller keeps the earlier failure in its status until the failed version's pod is gone.
// - A poll that fails for a moment (`isPassing`) is asked again while the wait lasts, so one 503 fails no deploy.
// - Once a rollout completed, every other Secret of the proxy is deleted, those of kept versions too: nothing here goes
//   back to one, and a replaced IAM key or proxy secret must not stay in the cluster.
// - `wait: 'started'` answers unsettled once the build is submitted, and Control's reconcile carries on; `'active'` follows
//   to the end or for `GCP_PROXY_WAIT_MS`. A reconcile republishes too, because Control queues one for a change of members
//   it could not publish at once, and a changed IAM key reaches the proxy only so.
//
// - Every pass first claims the namespace's hosts and reads their certificates (`proxy-hosts.ts`). When Certificate Manager
//   fails, the proxy is published all the same and the failure is thrown after it: a member that lost its access must not
//   stay routed because a certificate could not be read.
//
// - A pass asks for the namespace's database before the proxy's work, where a member needs one, and waits after it for one
//   that is being made (`namespace-database.ts`): Control republishes before a deploy, whose migrations connect to it. The
//   proxy is done by then, and one that takes longer than the pass is recorded and leaves the namespace ready.
// - Once the rollout completed, the balancer's routes follow the hosts the namespace holds (`proxy-routes.ts`).
//
// UNVERIFIED: that an Autopilot cluster replaces the one pod without a gap (the surge and the drain) follows the
// Deployment's documentation; no cluster was used.

import {
	applyObject,
	deleteObject,
	deploymentAddress,
	type KubernetesAddress,
	KubernetesError,
	listIdentities,
	networkPolicyAddress,
	readDeployment,
	type RolloutState,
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
import { gcpNamespaceTargetCodec } from './codecs'
import { GoogleError } from './google/rest'
import { checkGcpProvisionedTarget, gcpNamespaceFailure, requireGcpKubernetesNamespace } from './namespace'
import { followGcpDatabase, type GcpDatabaseContext, giveUpGcpDatabase, startGcpDatabase } from './namespace-database'
import { GCP_PROXY_NAME, type GcpProxyIam, gcpProxyObjects, gcpProxySecretName, gcpProxySecrets } from './proxy'
import { followGcpProxyBuild, type GcpProxyBuildContext, gcpProxyBuildInputs, gcpProxyManifestFile, startGcpProxyBuild } from './proxy-attempt'
import { ensureGcpProxyHosts, type GcpProxyHostsContext, withGcpProxyHosts } from './proxy-hosts'
import { gcpNamespaceMemberHosts } from './proxy-manifest'
import { ensureGcpProxyRoutes, type GcpProxyRoutesContext } from './proxy-routes'
import { gcpKubernetesNamespace, gcpNamespaceLabels, gcpProxyImage, PROXY_SELECTOR } from './resources'

/** How often a build or a rollout is read while a republish waits for it. */
export const GCP_PROXY_POLL_MS = 10_000
/** How long a republish or a reconcile waits before it answers unsettled. */
export const GCP_PROXY_WAIT_MS = 15 * 60_000
/** The code of a rollout that made no progress within its deadline. */
export const GCP_PROXY_ROLLOUT_FAILED = 'gcpProxyRollout'
/** The code of a reconcile whose proxy was still moving when its wait ran out: a later one carries on. */
export const GCP_PROXY_PENDING = 'gcpProxyPending'

export interface GcpProxyRepublishContext extends GcpProxyBuildContext, GcpProxyHostsContext, GcpProxyRoutesContext, GcpDatabaseContext {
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
	// The Secret holds the IAM key and the members' proxy secrets: a namespace somebody else made under the name gets none.
	await requireGcpKubernetesNamespace(kubernetes, namespace, signal)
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
): Promise<RolloutState> {
	const within = gcpKubernetesNamespace(namespace.id, namespace.env)
	const deployment = await readDeployment(kubernetes, within, GCP_PROXY_NAME, signal)
	if (deployment === null) {
		throw new ProviderNamespaceError("gcp: the proxy's Deployment was deleted meanwhile; the next pass writes it again", GCP_PROXY_PENDING, true)
	}
	const state = rolloutState(deployment)
	if (state !== 'complete') return state
	const current = gcpProxySecretName(gcpProxySecrets(members, iam.key))
	const labels = { ...gcpNamespaceLabels(namespace.id, namespace.env), ...PROXY_SELECTOR }
	const earlier = (await listIdentities(kubernetes, 'Secrets.List', secretAddress(within), labels, signal))
		.filter(({ name }) => name !== current && name.startsWith(`${GCP_PROXY_NAME}-`))
	if (earlier.length > 0) await events.boundary()
	for (const { name } of earlier) await deleteObject(kubernetes, 'Secrets.Delete', secretAddress(within, name), signal)
	return state
}

/** Whether `error` is a call to Google or the API server that a repeat may answer. */
function isPassing(error: unknown): boolean {
	return (error instanceof GoogleError || error instanceof KubernetesError
		|| (error instanceof ProviderNamespaceError && (error.code === 'googleCall' || error.code === 'kubernetesCall'))) && error.retryable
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
	const hosts = await ensureGcpProxyHosts(context, input)
	const database = await startGcpDatabase(context, { namespace: hosts.namespace, members, events, signal })
	let namespace: ProviderDeploymentNamespace = database.namespace
	let { settled: databaseSettled } = database
	let applied = false
	let failedReads = 0
	/** What `read` answers, or `null` for a call that may answer later, while there is time to ask again. */
	const poll = async <T>(read: () => Promise<T>): Promise<T | null> => {
		try {
			return await read()
		} catch (error) {
			if (!isPassing(error) || now() >= giveUpAt) throw error
			return null
		}
	}
	for (;;) {
		const target = checkGcpProvisionedTarget(namespace, installation, proxySource)
		const inputs = gcpProxyBuildInputs(target, manifest, trustedProxies)
		const { proxyBuildToken, proxyBuildInputs, proxyBuildId, proxyImageDigest, proxyImageInputs } = target
		if (proxyBuildToken === undefined && proxyImageDigest !== undefined && proxyImageInputs === inputs) {
			if (!applied) await applyProxy(context, { ...input, namespace }, `${repository}@${proxyImageDigest}`)
			applied = true
			const following = { ...input, namespace }
			const state = await poll(async () => {
				const read = await followRollout(context, following)
				if (read === 'complete') await ensureGcpProxyRoutes(context, { ...following, target })
				return read
			})
			// The proxy is done; what is left to wait for is the database alone.
			if (state === 'complete') break
			if (state !== null) failedReads = state === 'failed' ? failedReads + 1 : 0
			if (failedReads > 1) {
				const message = "gcp: the proxy's new version did not become ready within its deadline; the earlier one, if any, serves on"
				throw new ProviderNamespaceError(message, GCP_PROXY_ROLLOUT_FAILED, false)
			}
		} else if (proxyBuildId !== undefined && proxyBuildInputs === inputs) {
			const following = { namespace, events, signal }
			const followed = await poll(() => followGcpProxyBuild(context, following))
			if (followed !== null) namespace = followed.namespace
			if (followed?.state === 'built') continue
		} else {
			namespace = await startGcpProxyBuild(context, { namespace, members, events, signal })
			continue
		}
		if (now() >= giveUpAt) return { namespace, settled: false }
		await context.sleep(GCP_PROXY_POLL_MS, signal)
	}
	while (!databaseSettled) {
		const following = { namespace, members, events, signal }
		;({ namespace, settled: databaseSettled } = await followGcpDatabase(context, following))
		if (databaseSettled) break
		if (now() >= giveUpAt) {
			// A pass that was not to wait says nothing of how long the instance takes.
			if (wait !== 'active') return { namespace, settled: false }
			namespace = await giveUpGcpDatabase(context, { ...following, namespace })
			break
		}
		await context.sleep(GCP_PROXY_POLL_MS, signal)
	}
	if (hosts.failure !== null) throw hosts.failure
	return { namespace, settled: true }
}

/**
 * The namespace capabilities with the proxy: `republish`, the hosts it routes a member on and what the operator sees of
 * them, and a reconcile that brings the proxy to the current members after the namespace itself. One without members and without a proxy has nothing to
 * publish; one whose last member left still does.
 */
export function withGcpProxyRepublish(base: ProviderNamespaceCapabilities, context: GcpProxyRepublishContext): ProviderNamespaceCapabilities {
	const { operator } = base
	return {
		...base,
		...(operator === undefined ? {} : {
			operator: {
				...operator,
				present: (namespace) => withGcpProxyHosts(operator.present(namespace), gcpNamespaceTargetCodec.decode(namespace.target.payload)),
			},
		}),
		memberHosts: gcpNamespaceMemberHosts,
		republish: (input) => republishGcpProxy(context, input),
		reconcile: async (input) => {
			const namespace = await base.reconcile(input)
			const { proxyBuildToken, proxyImageDigest, proxyHosts } = checkGcpProvisionedTarget(namespace, context.installation, context.proxySource)
			const recorded = proxyBuildToken !== undefined || proxyImageDigest !== undefined || proxyHosts !== undefined
			if (input.members.length === 0 && !recorded) return namespace
			const result = await republishGcpProxy(context, { ...input, namespace, wait: 'active' })
			if (result.settled) return result.namespace
			throw new ProviderNamespaceError(
				"gcp: the namespace's proxy or its database is still being made; a later reconcile carries on",
				GCP_PROXY_PENDING,
				true,
			)
		},
	}
}
