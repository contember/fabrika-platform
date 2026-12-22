// The namespace capability on Google Cloud: a Fabrika namespace (ADR-0014) is one Kubernetes namespace of the
// installation's cluster, with the default-deny NetworkPolicy that makes it a boundary (ADR-0101). The Azure provider's
// `namespace.ts` is its model.
//
// - Its Kubernetes namespace is derived from its id and environment (`gcpKubernetesNamespace`), and the rest of its
//   target is the installation's own coordinates. A caller chooses nothing but the preset.
// - `provision` and `reconcile` are one idempotent pass: read the Kubernetes namespace, create it when it is absent,
//   write its labels and its policy, then read the policy back. The first write is a create, never an apply, so a
//   namespace somebody else made under that name is refused, not taken over: Fabrika's own is told by its labels. The
//   apply that follows names the `uid` whose labels were read, so it reaches no namespace made in between.
// - The policy is read back because an apply leaves what another writer added: a rule that admits traffic stays, and the
//   namespace is refused until it is gone. A deploy checks the same again (`deploy.ts`). That covers this one policy:
//   policies add up, and another one somebody adds beside it can admit traffic too. Whoever may write one may as well
//   start a pod under the proxy's labels, so the cluster's rights are what keeps both out, not a check here.
// - Control deletes nothing: `claimedResources` only reads whether an environment's objects are still there.
// - A registration needs nothing made for it: the cluster's nodes pull every image of the installation's repository, and
//   a deploy writes the environment's objects. So there is no `prepareRegistration`.
//
// NOT BUILT YET: the namespace's proxy (the one workload the balancer reaches), its hosts and certificates, its database
// and `republish`. A namespace made here has no entry point, so its applications are reachable by nobody.
//
// UNVERIFIED: that a create in a namespace right after its own create succeeds, that GKE Autopilot admits the
// `restricted` Pod Security label, and that the API server refuses an apply whose `uid` is not the stored one; no cluster
// was used.

import {
	applyObject,
	createObject,
	deniesAllIngress,
	denyIngressPolicy,
	deploymentAddress,
	isConflict,
	jobState,
	type KubernetesClient,
	KubernetesError,
	listIdentities,
	listJobs,
	namespaceAddress,
	namespaceObject,
	networkPolicyAddress,
	type ObjectIdentity,
	readIdentity,
	secretAddress,
	serviceAddress,
} from '@fabrika/kubernetes'
import {
	decodeEnvelope,
	type ProviderClaimedResource,
	type ProviderDeploymentNamespace,
	type ProviderNamespaceCapabilities,
	ProviderNamespaceError,
	type ProviderNamespaceMutationInput,
	type ProviderNamespacePresentation,
} from '@fabrika/provider-contract'
import { GCP_PROVIDER, type GcpAppTarget, type GcpNamespaceTarget, gcpNamespaceTargetCodec } from './codecs'
import { GCP_DENY_POLICY, gcpEnvironmentOf, gcpEnvironmentResources, gcpKubernetesNamespace, gcpNamespaceLabels } from './resources'

export const GCP_CHEAP_PRESET = 'cheap'

const NAMESPACE_CLAIM = 'namespace:'
/** The Secrets of an environment's runs, claimed as one: each run names its own, and they hold the application's values. */
const SECRETS_CLAIM = 'secrets:'
/**
 * The Jobs of an environment's runs that still run, claimed as one. Nothing stops a migration once it started, a
 * cancelled run neither, so the names are held until it ends; a finished Job holds nothing and goes a day later.
 */
const JOBS_CLAIM = 'jobs:'
/** An environment's objects with one name for every run, by the claim's prefix. */
const NAMED_CLAIMS: readonly { readonly prefix: string; readonly operation: string; readonly address: typeof deploymentAddress }[] = [
	{ prefix: 'deployment:', operation: 'Deployments.Get', address: deploymentAddress },
	{ prefix: 'service:', operation: 'Services.Get', address: serviceAddress },
	{ prefix: 'networkpolicy:', operation: 'NetworkPolicies.Get', address: networkPolicyAddress },
]

export interface GcpNamespaceOptions {
	/** The installation's coordinates: Control's configuration, which every namespace is checked against. */
	readonly installation: GcpAppTarget
	readonly kubernetes: KubernetesClient
}

/** The fields a namespace shares with the installation it belongs to. */
const NAMESPACE_FIELDS: readonly ('projectId' | 'region' | 'cluster')[] = ['projectId', 'region', 'cluster']

/**
 * A namespace as Control stored it: its Kubernetes namespace is where its applications run. One of another project,
 * region or cluster than the installation's is refused, and so is a Kubernetes namespace other than the one derived from
 * the Fabrika namespace itself, so a stored placement cannot send a deploy elsewhere.
 */
export function checkGcpNamespaceTarget(namespace: ProviderDeploymentNamespace, installation: GcpAppTarget): GcpNamespaceTarget {
	const target = decodeEnvelope('namespace target', GCP_PROVIDER, namespace.target, gcpNamespaceTargetCodec)
	const differs = NAMESPACE_FIELDS.filter((field) => target[field] !== installation[field])
	if (differs.length > 0) throw new Error(`gcp: the namespace's target names another ${differs.join(', ')} than this installation's`)
	if (target.kubernetesNamespace !== gcpKubernetesNamespace(namespace.id, namespace.env)) {
		throw new Error("gcp: the namespace's target names a Kubernetes namespace that is not its own")
	}
	return target
}

/** The canonical target of a namespace of this installation. */
function targetOf(namespace: Pick<ProviderDeploymentNamespace, 'id' | 'env'>, installation: GcpAppTarget): ProviderDeploymentNamespace['target'] {
	const target: GcpNamespaceTarget = {
		projectId: installation.projectId,
		region: installation.region,
		cluster: installation.cluster,
		kubernetesNamespace: gcpKubernetesNamespace(namespace.id, namespace.env),
		sizing: GCP_CHEAP_PRESET,
	}
	return { provider: GCP_PROVIDER, version: gcpNamespaceTargetCodec.version, payload: gcpNamespaceTargetCodec.encode(target) }
}

/** A target this version provisions, or an error naming what differs. */
function checkProvisioned(namespace: ProviderDeploymentNamespace, installation: GcpAppTarget): GcpNamespaceTarget {
	const target = checkGcpNamespaceTarget(namespace, installation)
	if (target.sizing !== GCP_CHEAP_PRESET) throw new Error('gcp: only a cheap namespace is provisioned on Google Cloud yet')
	return target
}

/** A lifecycle failure as Control records it: a stable code and a summary, never an error object. */
export function gcpNamespaceFailure(error: unknown): ProviderNamespaceError {
	if (error instanceof ProviderNamespaceError) return error
	if (error instanceof KubernetesError) {
		return new ProviderNamespaceError(`gcp: ${error.operation} failed (${error.reason})`, 'kubernetesCall', error.retryable)
	}
	return new ProviderNamespaceError(error instanceof Error ? error.message : 'gcp: the namespace could not be applied', 'gcpNamespace', false)
}

/** The namespace capabilities over this installation's cluster. */
export function gcpNamespaceCapabilities({ installation, kubernetes }: GcpNamespaceOptions): ProviderNamespaceCapabilities {
	const present = (namespace: ProviderDeploymentNamespace): ProviderNamespacePresentation => {
		const name = gcpKubernetesNamespace(namespace.id, namespace.env)
		return {
			preset: GCP_CHEAP_PRESET,
			title: `Google Cloud namespace ${namespace.id}`,
			facts: [
				{ label: 'Project', value: installation.projectId },
				{ label: 'Region', value: installation.region },
				{ label: 'Cluster', value: installation.cluster },
				{ label: 'Kubernetes namespace', value: name, resource: true },
			],
			instructions: [
				'Control creates the Kubernetes namespace and the network policy that closes it. Removing the namespace leaves both in place.',
				`When no environment uses it, delete the Kubernetes namespace ${name}, which deletes everything in it.`,
				'The namespace has no public entry point yet: its applications are reachable by nobody.',
			],
		}
	}

	const readNamespace = (name: string, signal: AbortSignal): Promise<ObjectIdentity | null> =>
		readIdentity(kubernetes, 'Namespaces.Get', namespaceAddress(name), signal)

	const apply = async (input: ProviderNamespaceMutationInput): Promise<ProviderDeploymentNamespace> => {
		const { namespace, signal } = input
		let name: string
		try {
			name = checkProvisioned(namespace, installation).kubernetesNamespace
		} catch (error) {
			throw new ProviderNamespaceError(error instanceof Error ? error.message : 'gcp: the namespace target is refused', 'gcpTarget', false)
		}
		const refused = (message: string): ProviderNamespaceError => new ProviderNamespaceError(message, 'gcpNamespace', false)
		try {
			const labels = gcpNamespaceLabels(namespace.id, namespace.env)
			let found = await readNamespace(name, signal)
			if (found === null) {
				await createObject(kubernetes, 'Namespaces.Create', namespaceAddress(), namespaceObject({ name, labels }), signal)
				// Read again whoever created it: a namespace made in between is told by its labels like any other.
				found = await readNamespace(name, signal)
			}
			if (found === null || found.deleting === true) {
				const message = `gcp: the Kubernetes namespace ${name} is being deleted; the next reconcile makes it again once it is gone`
				throw new ProviderNamespaceError(message, 'gcpNamespaceDeleting', true)
			}
			const { labels: carried, uid } = found
			if (Object.entries(labels).some(([key, value]) => carried[key] !== value)) {
				throw refused(`gcp: the Kubernetes namespace ${name} exists and was not made for this namespace`)
			}
			try {
				await applyObject(kubernetes, 'Namespaces.Apply', namespaceAddress(name), namespaceObject({ name, labels, uid }), signal)
			} catch (error) {
				if (!isConflict(error)) throw error
				const message = `gcp: the Kubernetes namespace ${name} was deleted or replaced meanwhile; the next reconcile reads it again`
				throw new ProviderNamespaceError(message, 'gcpNamespaceReplaced', true)
			}
			const policy = denyIngressPolicy({ namespace: name, name: GCP_DENY_POLICY })
			await applyObject(kubernetes, 'NetworkPolicies.Apply', networkPolicyAddress(name, GCP_DENY_POLICY), policy, signal)
			if (!(await deniesAllIngress(kubernetes, name, GCP_DENY_POLICY, signal))) {
				// Never "delete it": until the next pass nothing would close the namespace.
				throw refused(`gcp: the network policy ${GCP_DENY_POLICY} of ${name} was changed to admit traffic; remove what was added to it, then reconcile`)
			}
		} catch (error) {
			throw gcpNamespaceFailure(error)
		}
		return { ...namespace, target: targetOf(namespace, installation) }
	}

	/** Whether what `key` claims in the Kubernetes namespace `within` is still there. */
	const claimExists = async (within: string, key: string, signal: AbortSignal): Promise<boolean> => {
		const unknown = (): Error => new Error('gcp: a claim of a kind this provider does not make')
		if (key.startsWith(NAMESPACE_CLAIM)) {
			if (key.slice(NAMESPACE_CLAIM.length) !== within) throw unknown()
			return (await readNamespace(within, signal)) !== null
		}
		const name = key.slice(key.indexOf(':') + 1)
		const environment = gcpEnvironmentOf(name)
		if (environment === null) throw unknown()
		const kind = NAMED_CLAIMS.find(({ prefix }) => key.startsWith(prefix))
		if (kind !== undefined) return (await readIdentity(kubernetes, kind.operation, kind.address(within, name), signal)) !== null
		const { labels } = gcpEnvironmentResources(environment.appId, environment.env)
		if (key.startsWith(JOBS_CLAIM)) return (await listJobs(kubernetes, within, labels, signal)).some((job) => jobState(job) === 'running')
		if (!key.startsWith(SECRETS_CLAIM)) throw unknown()
		return (await listIdentities(kubernetes, 'Secrets.List', secretAddress(within), labels, signal)).length > 0
	}

	return {
		// Control normalizes only what a caller submits: once checked, the target is the installation's.
		normalize: (namespace) => {
			checkProvisioned(namespace, installation)
			return { ...namespace, target: targetOf(namespace, installation) }
		},
		namespaceResourceClaims: (namespace) => [`${NAMESPACE_CLAIM}${gcpKubernetesNamespace(namespace.id, namespace.env)}`],
		registrationResourceClaims: ({ environment }) => {
			// The Deployment, its Service and its policy share one name (`gcpEnvironmentResources`).
			const { deployment } = gcpEnvironmentResources(environment.appId, environment.env)
			return [...NAMED_CLAIMS.map(({ prefix }) => prefix), SECRETS_CLAIM, JOBS_CLAIM].map((prefix) => `${prefix}${deployment}`)
		},
		provision: apply,
		reconcile: apply,
		claimedResources: async ({ namespace, resourceKeys, signal }): Promise<readonly ProviderClaimedResource[]> => {
			const within = checkGcpNamespaceTarget(namespace, installation).kubernetesNamespace
			const answers: ProviderClaimedResource[] = []
			for (const resourceKey of resourceKeys) answers.push({ resourceKey, exists: await claimExists(within, resourceKey, signal) })
			return answers
		},
		operator: {
			presets: [{
				id: GCP_CHEAP_PRESET,
				label: 'Cheap',
				description: "A shared namespace: one Kubernetes namespace for its applications in the installation's cluster.",
				requiresExclusiveApp: false,
			}],
			plan: (input) => {
				if (input.preset !== GCP_CHEAP_PRESET) throw new Error('gcp: only the cheap preset is offered on Google Cloud yet')
				const { options } = input
				const none = options === undefined || (typeof options === 'object' && options !== null && Object.keys(options).length === 0)
				if (!none) throw new Error('gcp: a namespace on Google Cloud takes no options')
				const namespace: ProviderDeploymentNamespace = {
					id: input.id,
					env: input.env,
					...(input.exclusiveAppId === undefined ? {} : { exclusiveAppId: input.exclusiveAppId }),
					target: targetOf(input, installation),
				}
				return { namespace, presentation: present(namespace) }
			},
			present,
		},
	}
}
