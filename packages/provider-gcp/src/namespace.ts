// The namespace capability on Google Cloud: a Fabrika namespace (ADR-0014) is one Kubernetes namespace of the
// installation's cluster, with the default-deny NetworkPolicy that makes it a boundary (ADR-0101). The Azure provider's
// `namespace.ts` is its model.
//
// - Its Kubernetes namespace is derived from its id and environment (`gcpKubernetesNamespace`), and the rest of its
//   target is the installation's own coordinates and release, the pin its proxy is built from (ADR-0045). A caller
//   chooses nothing but the preset.
// - `provision` and `reconcile` are one idempotent pass: read the Kubernetes namespace, create it when it is absent,
//   write its labels, Control's right to work in it and its policy, then read the policy back. The first write is a create, never an apply, so a
//   namespace somebody else made under that name is refused, not taken over: Fabrika's own is told by its labels. The
//   apply that follows names the `uid` whose labels were read, so it reaches no namespace made in between.
// - Control holds no right in a namespace until it binds its role there (`installation/cluster.ts`), and the right goes
//   with the namespace. So whatever is asked about a namespace's objects asks for the namespace first: in one that is
//   gone the API server answers `Forbidden`, not that there is nothing. A run whose namespace was deleted under it is
//   unobservable for the same reason, and ends at its deadline.
// - The policy is read back because an apply leaves what another writer added: a rule that admits traffic stays, and the
//   namespace is refused until it is gone. A deploy checks the same again (`deploy.ts`). That covers this one policy:
//   policies add up, and another one somebody adds beside it can admit traffic too. Whoever may write one may as well
//   start a pod under the proxy's labels, so the cluster's rights are what keeps both out, not a check here.
// - A second policy keeps its pods out of the range every database's endpoint is in, the platform's own among them: a
//   password stops a stranger from reading, but not from using up the server's connections. A deploy lets them through to
//   the namespace's own database alone (`deploy.ts`). Everything else outside the cluster stays open to them.
// - Control deletes nothing: `claimedResources` only reads whether an environment's objects are still there.
// - A registration needs nothing made for it: the cluster's nodes pull every image of the installation's repository, and
//   a deploy writes the environment's objects. So there is no `prepareRegistration`.
//
// The namespace's proxy, the one workload the balancer reaches, its hosts' certificates and the balancer's routes are
// `proxy-republish.ts`'s, which wraps these capabilities, and so is its database (`namespace-database.ts`), which is only
// presented and looked for here. The database's claim holds the namespace's name for as long as its data is there.
//
// UNVERIFIED: that a create in a namespace right after its own create succeeds, that the API server knows a new binding
// within the ten seconds a pass waits for it (every replica of it, before the proxy's objects are written), that GKE Autopilot admits the
// `restricted` Pod Security label, that its dataplane keeps a pod out of the block an egress policy excepts, and that the
// API server refuses an apply whose `uid` is not the stored one; no cluster was used.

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
	limitEgressPolicy,
	listIdentities,
	listJobs,
	namespaceAddress,
	namespaceObject,
	networkPolicyAddress,
	type ObjectIdentity,
	readIdentity,
	roleBindingAddress,
	roleBindingObject,
	secretAddress,
	type ServiceAccountName,
	serviceAddress,
} from '@fabrika/kubernetes'
import {
	abortableWait,
	decodeEnvelope,
	type ProviderClaimedResource,
	type ProviderDeploymentNamespace,
	type ProviderNamespaceCapabilities,
	ProviderNamespaceError,
	type ProviderNamespaceMutationInput,
	type ProviderNamespacePresentation,
} from '@fabrika/provider-contract'
import { GCP_PROVIDER, type GcpAppTarget, type GcpNamespaceTarget, gcpNamespaceTargetCodec } from './codecs'
import { type CloudSqlClient, NAMESPACE_DATABASE_TIER } from './google/cloud-sql'
import { GoogleError } from './google/rest'
import { EXCEPT_PRIVATE_SERVICES } from './private-service'
import {
	GCP_CONTROL_NAMESPACE_ROLE,
	GCP_DENY_POLICY,
	GCP_EGRESS_POLICY,
	gcpDatabaseInstance,
	gcpEnvironmentOf,
	gcpEnvironmentResources,
	gcpKubernetesNamespace,
	gcpNamespaceLabels,
} from './resources'

export const GCP_CHEAP_PRESET = 'cheap'

const NAMESPACE_CLAIM = 'namespace:'
/** The namespace's database instance, named like its Kubernetes namespace. */
const DATABASE_CLAIM = 'database:'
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

/** The installation's public platform repository, lowercased, and the commit of its release: what a proxy is built from. */
export interface GcpProxySource {
	readonly repository: { readonly owner: string; readonly name: string }
	readonly commitSha: string
}

export interface GcpNamespaceOptions {
	/** The installation's coordinates: Control's configuration, which every namespace is checked against. */
	readonly installation: GcpAppTarget
	/** A new namespace's pin, and the only repository any pin may name. */
	readonly proxySource: GcpProxySource
	readonly kubernetes: KubernetesClient
	/** The service account Control's own pods run as: the one its role in a namespace is bound to. */
	readonly controlAccount: ServiceAccountName
	readonly databases: Pick<CloudSqlClient, 'getInstance'>
	/** The IPv4 block every database of the installation has its endpoint in: the namespace's pods are kept out of it. */
	readonly databaseRange: string
	readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}

/** How often a write in a namespace is sent while the API server does not know Control's new right there yet, and the wait between. */
export const GCP_RIGHT_ATTEMPTS = 10
const GCP_RIGHT_WAIT_MS = 1000

/** What the provider alone records in a namespace's target: its proxy's build and image, its hosts' certificates, its database. */
const PROVIDER_STATE = [
	'proxyBuildToken',
	'proxyBuildInputs',
	'proxyBuildId',
	'proxyImageDigest',
	'proxyImageInputs',
	'proxyHosts',
	'databaseState',
	'databaseRefusal',
] as const satisfies readonly (keyof GcpNamespaceTarget)[]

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

/** `<owner>/<name>` of the installation's platform repository, as a namespace's target records it. */
export function gcpProxyRepositoryName({ repository }: GcpProxySource): string {
	return `${repository.owner}/${repository.name}`
}

/** A namespace's target as Control stores it. */
export function gcpNamespaceTargetEnvelope(target: GcpNamespaceTarget): ProviderDeploymentNamespace['target'] {
	return { provider: GCP_PROVIDER, version: gcpNamespaceTargetCodec.version, payload: gcpNamespaceTargetCodec.encode(target) }
}

/** The target of a new namespace of this installation: its proxy pinned to the installation's release. */
function targetOf(
	namespace: Pick<ProviderDeploymentNamespace, 'id' | 'env'>,
	installation: GcpAppTarget,
	proxySource: GcpProxySource,
): ProviderDeploymentNamespace['target'] {
	return gcpNamespaceTargetEnvelope({
		projectId: installation.projectId,
		region: installation.region,
		cluster: installation.cluster,
		kubernetesNamespace: gcpKubernetesNamespace(namespace.id, namespace.env),
		sizing: GCP_CHEAP_PRESET,
		proxyRepository: gcpProxyRepositoryName(proxySource),
		proxyCommitSha: proxySource.commitSha,
	})
}

/**
 * A target this version provisions, or an error naming what differs. Its proxy is the namespace's enforcement point, so
 * it is built from the installation's platform repository alone; the commit may be an older one, because a pin outlives
 * an upgrade (ADR-0045).
 */
export function checkGcpProvisionedTarget(
	namespace: ProviderDeploymentNamespace,
	installation: GcpAppTarget,
	proxySource: GcpProxySource,
): GcpNamespaceTarget {
	const target = checkGcpNamespaceTarget(namespace, installation)
	if (target.sizing !== GCP_CHEAP_PRESET) throw new Error('gcp: only a cheap namespace is provisioned on Google Cloud yet')
	if (target.proxyRepository !== gcpProxyRepositoryName(proxySource)) {
		throw new Error("gcp: the namespace's proxy is pinned to another repository than this installation's platform repository")
	}
	return target
}

/** A lifecycle failure as Control records it: a stable code and a summary, never an error object. */
export function gcpNamespaceFailure(error: unknown): ProviderNamespaceError {
	if (error instanceof ProviderNamespaceError) return error
	if (error instanceof GoogleError) return new ProviderNamespaceError(`gcp: ${error.operation} failed (${error.code})`, 'googleCall', error.retryable)
	if (error instanceof KubernetesError) {
		return new ProviderNamespaceError(`gcp: ${error.operation} failed (${error.reason})`, 'kubernetesCall', error.retryable)
	}
	return new ProviderNamespaceError(error instanceof Error ? error.message : 'gcp: the namespace could not be applied', 'gcpNamespace', false)
}

/** Reads the Kubernetes namespace of `namespace`; `null` when there is none. */
function readKubernetesNamespace(
	kubernetes: KubernetesClient,
	namespace: Pick<ProviderDeploymentNamespace, 'id' | 'env'>,
	signal: AbortSignal,
): Promise<ObjectIdentity | null> {
	return readIdentity(kubernetes, 'Namespaces.Get', namespaceAddress(gcpKubernetesNamespace(namespace.id, namespace.env)), signal)
}

/**
 * The `uid` of the Kubernetes namespace that was made for `namespace`. One that is absent or being deleted is refused for
 * now, and one without the namespace's labels, which somebody else made under its name, for good: nothing is written there.
 */
function checkKubernetesNamespace(found: ObjectIdentity | null, namespace: Pick<ProviderDeploymentNamespace, 'id' | 'env'>): string {
	const name = gcpKubernetesNamespace(namespace.id, namespace.env)
	if (found === null || found.deleting === true) {
		const message = `gcp: the Kubernetes namespace ${name} is gone or being deleted; the next reconcile makes it again once it is gone`
		throw new ProviderNamespaceError(message, 'gcpNamespaceDeleting', true)
	}
	const labels = gcpNamespaceLabels(namespace.id, namespace.env)
	if (Object.entries(labels).some(([key, value]) => found.labels[key] !== value)) {
		throw new ProviderNamespaceError(`gcp: the Kubernetes namespace ${name} exists and was not made for this namespace`, 'gcpNamespace', false)
	}
	return found.uid
}

/** Refuses to go on unless the Kubernetes namespace of `namespace` is there and was made for it. */
export async function requireGcpKubernetesNamespace(
	kubernetes: KubernetesClient,
	namespace: Pick<ProviderDeploymentNamespace, 'id' | 'env'>,
	signal: AbortSignal,
): Promise<void> {
	checkKubernetesNamespace(await readKubernetesNamespace(kubernetes, namespace, signal), namespace)
}

/** What the operator is told of a namespace's database `instance`, by the reason the last pass left it unusable for. */
export function gcpDatabaseRefusalText(instance: string, reason: string): string {
	switch (reason) {
		case 'InstanceGone':
			return `the Cloud SQL instance ${instance} served and is gone. Control makes no empty one in its place: restore it from a backup under that name.`
		case 'InstanceOfOther':
			return `a Cloud SQL instance ${instance} exists and was not made for this namespace.`
		case 'InstanceInOtherRegion':
			return `the Cloud SQL instance ${instance} is in another region than the installation.`
		case 'InstanceDown':
			return `the Cloud SQL instance ${instance} is stopped, suspended, being deleted, or could not be made. Google Cloud says which; start it, or delete one that was never made.`
		case 'InstanceLate':
			return `the Cloud SQL instance ${instance} did not come up in the time Control waits for a new one. Look at it in Google Cloud; once it serves, reconcile the namespace.`
		case 'InstanceNotConnected':
			return `the Cloud SQL instance ${instance} has no endpoint in the installation's network. If that lasts, check the network's service connection policy for Cloud SQL.`
		default:
			return `Google refused the Cloud SQL instance ${instance} (${reason}).`
	}
}

/** The namespace capabilities over this installation's cluster. */
export function gcpNamespaceCapabilities(options: GcpNamespaceOptions): ProviderNamespaceCapabilities {
	const { installation, proxySource, kubernetes, controlAccount, databases, databaseRange, sleep = abortableWait } = options

	/**
	 * `call`, sent again while it is forbidden: the API server learns of a new binding a moment after it took it, and each
	 * of its replicas for itself, so every call right after the binding goes through here.
	 */
	const withNewRight = async <T>(call: () => Promise<T>, signal: AbortSignal): Promise<T> => {
		for (let sent = 1;; sent += 1) {
			try {
				return await call()
			} catch (error) {
				if (!(error instanceof KubernetesError) || error.status !== 403 || sent >= GCP_RIGHT_ATTEMPTS) throw error
				await sleep(GCP_RIGHT_WAIT_MS, signal)
			}
		}
	}

	const present = (namespace: ProviderDeploymentNamespace): ProviderNamespacePresentation => {
		const name = gcpKubernetesNamespace(namespace.id, namespace.env)
		const target = decodeEnvelope('namespace target', GCP_PROVIDER, namespace.target, gcpNamespaceTargetCodec)
		const { proxyRepository, proxyCommitSha, databaseState, databaseRefusal } = target
		const instance = gcpDatabaseInstance(namespace.id, namespace.env)
		return {
			preset: GCP_CHEAP_PRESET,
			title: `Google Cloud namespace ${namespace.id}`,
			facts: [
				{ label: 'Project', value: installation.projectId },
				{ label: 'Region', value: installation.region },
				{ label: 'Cluster', value: installation.cluster },
				{ label: 'Kubernetes namespace', value: name, resource: true },
				{ label: 'Proxy source', value: `${proxyRepository}@${proxyCommitSha}` },
				...(databaseState === undefined ? [] : [{ label: 'Database instance', value: instance, resource: true } as const]),
			],
			instructions: [
				'Control creates the Kubernetes namespace, the network policy that closes it and its proxy. Removing the namespace leaves them in place.',
				`When no environment uses it, delete the Kubernetes namespace ${name}, which deletes everything in it.`,
				databaseState === undefined
					? `The first application here that needs a database makes a Cloud SQL instance ${instance} (${NAMESPACE_DATABASE_TIER}) for all of them, billed from then on.`
					: `The Cloud SQL instance ${instance} is billed for as long as it exists and holds the data of every application here. Its size can be changed in Google Cloud: Control leaves it as it is, and never deletes it.`,
				...(databaseRefusal === undefined
					? []
					: [`No application with a database can be deployed here: ${gcpDatabaseRefusalText(instance, databaseRefusal)}`]),
			],
		}
	}

	const apply = async (input: ProviderNamespaceMutationInput): Promise<ProviderDeploymentNamespace> => {
		const { namespace, signal } = input
		let name: string
		try {
			name = checkGcpProvisionedTarget(namespace, installation, proxySource).kubernetesNamespace
		} catch (error) {
			throw new ProviderNamespaceError(error instanceof Error ? error.message : 'gcp: the namespace target is refused', 'gcpTarget', false)
		}
		try {
			const labels = gcpNamespaceLabels(namespace.id, namespace.env)
			let found = await readKubernetesNamespace(kubernetes, namespace, signal)
			if (found === null) {
				await createObject(kubernetes, 'Namespaces.Create', namespaceAddress(), namespaceObject({ name, labels }), signal)
				// Read again whoever created it: a namespace made in between is told by its labels like any other.
				found = await readKubernetesNamespace(kubernetes, namespace, signal)
			}
			const uid = checkKubernetesNamespace(found, namespace)
			try {
				await applyObject(kubernetes, 'Namespaces.Apply', namespaceAddress(name), namespaceObject({ name, labels, uid }), signal)
			} catch (error) {
				if (!isConflict(error)) throw error
				const message = `gcp: the Kubernetes namespace ${name} was deleted or replaced meanwhile; the next reconcile reads it again`
				throw new ProviderNamespaceError(message, 'gcpNamespaceReplaced', true)
			}
			const role = roleBindingObject(name, GCP_CONTROL_NAMESPACE_ROLE, labels, controlAccount)
			await applyObject(kubernetes, 'RoleBindings.Apply', roleBindingAddress(name, GCP_CONTROL_NAMESPACE_ROLE), role, signal)
			const policy = denyIngressPolicy({ namespace: name, name: GCP_DENY_POLICY })
			await withNewRight(
				() => applyObject(kubernetes, 'NetworkPolicies.Apply', networkPolicyAddress(name, GCP_DENY_POLICY), policy, signal),
				signal,
			)
			if (!(await withNewRight(() => deniesAllIngress(kubernetes, name, GCP_DENY_POLICY, signal), signal))) {
				// Never "delete it": until the next pass nothing would close the namespace.
				const message = `gcp: the network policy ${GCP_DENY_POLICY} of ${name} was changed to admit traffic; remove what was added to it, then reconcile`
				throw new ProviderNamespaceError(message, 'gcpNamespace', false)
			}
			const egress = limitEgressPolicy({ namespace: name, name: GCP_EGRESS_POLICY, except: databaseRange, exceptPods: EXCEPT_PRIVATE_SERVICES })
			await withNewRight(
				() => applyObject(kubernetes, 'NetworkPolicies.Apply', networkPolicyAddress(name, GCP_EGRESS_POLICY), egress, signal),
				signal,
			)
		} catch (error) {
			throw gcpNamespaceFailure(error)
		}
		// Its target as it is: checked above, and its pin and its proxy's build are kept through every pass.
		return namespace
	}

	/** Whether what `key` claims in the Kubernetes namespace `within` is still there. */
	const claimExists = async (within: string, key: string, signal: AbortSignal): Promise<boolean> => {
		const unknown = (): Error => new Error('gcp: a claim of a kind this provider does not make')
		if (key.startsWith(NAMESPACE_CLAIM)) {
			if (key.slice(NAMESPACE_CLAIM.length) !== within) throw unknown()
			return (await readIdentity(kubernetes, 'Namespaces.Get', namespaceAddress(within), signal)) !== null
		}
		if (key.startsWith(DATABASE_CLAIM)) {
			if (key.slice(DATABASE_CLAIM.length) !== within) throw unknown()
			return (await databases.getInstance(within, signal)) !== null
		}
		const name = key.slice(key.indexOf(':') + 1)
		const environment = gcpEnvironmentOf(name)
		if (environment === null) throw unknown()
		const kind = NAMED_CLAIMS.find(({ prefix }) => key.startsWith(prefix))
		if (kind === undefined && !key.startsWith(JOBS_CLAIM) && !key.startsWith(SECRETS_CLAIM)) throw unknown()
		if ((await readIdentity(kubernetes, 'Namespaces.Get', namespaceAddress(within), signal)) === null) return false
		if (kind !== undefined) return (await readIdentity(kubernetes, kind.operation, kind.address(within, name), signal)) !== null
		const { labels } = gcpEnvironmentResources(environment.appId, environment.env)
		if (key.startsWith(JOBS_CLAIM)) return (await listJobs(kubernetes, within, labels, signal)).some((job) => jobState(job) === 'running')
		return (await listIdentities(kubernetes, 'Secrets.List', secretAddress(within), labels, signal)).length > 0
	}

	return {
		// Control normalizes only what a caller submits, never a stored namespace: the pin is the installation's, not one a
		// caller chooses, and what the provider records is not submitted.
		normalize: (namespace) => {
			const submitted = checkGcpProvisionedTarget(namespace, installation, proxySource)
			if (submitted.proxyCommitSha !== proxySource.commitSha) {
				throw new Error("gcp: a namespace is pinned to the installation's proxy commit; another commit is not one a caller chooses")
			}
			if (PROVIDER_STATE.some((field) => submitted[field] !== undefined)) {
				throw new Error("gcp: a namespace's proxy build, image, hosts and database are recorded by its provider, never submitted")
			}
			return { ...namespace, target: targetOf(namespace, installation, proxySource) }
		},
		namespaceResourceClaims: (namespace) => [
			`${NAMESPACE_CLAIM}${gcpKubernetesNamespace(namespace.id, namespace.env)}`,
			`${DATABASE_CLAIM}${gcpDatabaseInstance(namespace.id, namespace.env)}`,
		],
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
					target: targetOf(input, installation, proxySource),
				}
				return { namespace, presentation: present(namespace) }
			},
			present,
		},
	}
}
