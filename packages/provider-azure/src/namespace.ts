// The namespace capability on Azure: a namespace is one Container Apps managed environment in a subnet of its own in
// the installation's network, and an application environment registered into the installation gets the identity its
// image is pulled with.
//
// - A namespace's names are derived from its id and environment (`azureNamespaceResources`), and its target is the
//   installation's own coordinates: a caller chooses the subnet's address prefix and, if they want another than the
//   smallest, the size of the database server (`namespace-database.ts`), at the plan. Azure itself refuses a prefix that
//   overlaps another subnet's, so nothing here allocates addresses.
// - `provision` and `reconcile` are one idempotent pass: read the subnet and make it when it is absent, read the
//   managed environment and make it when it is absent, wait for it, then send its logs to the applications' workspace.
//   But for that setting, a resource that exists is never written again
//   (a second PUT on an environment Azure is still setting up may be refused), and one that exists with another prefix,
//   subnet or location is refused, never moved. An environment still being set up when the wait ends is a retryable
//   failure (`azureEnvironmentPending`): Control leaves the namespace provisioning and a later reconcile settles it.
// - `prepareRegistration` makes the environment's pull identity and lets it read the environment's own repository, by
//   a role assignment under a condition that names that repository. It needs a registry in the `rbac-abac` role
//   assignment mode (the installation's template sets it); in another mode the role grants nothing and a pull fails.
// - The namespace's proxy is pinned to the installation's own platform commit when the namespace is planned, and keeps
//   that commit through an upgrade of the platform (ADR-0045). NOT BUILT YET: the operator's move of a pin, so a fix of
//   the proxy reaches no namespace that exists.
// - Control deletes nothing: `claimedResources` only reads whether a claimed resource is still there.
//
// The proxy itself, the one app with external ingress, and its hosts are `withAzureProxyRepublish`'s
// (`proxy-republish.ts`), over these capabilities.

import {
	decodeEnvelope,
	type ProviderClaimedResource,
	type ProviderDeploymentNamespace,
	type ProviderNamespaceCapabilities,
	ProviderNamespaceError,
	type ProviderNamespaceMutationInput,
	type ProviderNamespacePresentation,
} from '@fabrika/provider-contract'
import { AzureError } from './azure/arm'
import type { ContainerAppsClient } from './azure/container-apps'
import { APPLICATIONS_WORKSPACE, isNetworkAddress, type PlacementClient } from './azure/placement'
import { DATABASE_SKU, DEFAULT_DATABASE_SKU, type PostgresClient } from './azure/postgres'
import { AZURE_PROVIDER, type AzureAppTarget, type AzureNamespaceTarget, azureNamespaceTargetCodec, COMMIT_SHA, GITHUB_REPOSITORY } from './codecs'
import { azureDatabaseRefusalText } from './namespace-database-refusal'
import { azureProxyHostsPresentation } from './proxy-hosts-presentation'
import { azureEnvironmentResources, azureNamespaceDatabaseServer, azureNamespaceResources } from './resources'

export const AZURE_CHEAP_PRESET = 'cheap'
/** How often, and how many times, a pass reads a managed environment Azure is setting up before it hands over to a reconcile. */
export const AZURE_ENVIRONMENT_POLL_MS = 10_000
export const AZURE_ENVIRONMENT_POLLS = 30
/** How many times a pass reads a subnet Azure is still writing: a subnet settles in seconds, not minutes. */
export const AZURE_SUBNET_POLLS = 6
const BUSY_NETWORK = 'AnotherOperationInProgress'

const SUBNET_CLAIM = 'subnet:'
const ENVIRONMENT_CLAIM = 'environment:'
const APP_CLAIM = 'app:'
const JOB_CLAIM = 'job:'
const IDENTITY_CLAIM = 'identity:'
const DATABASE_CLAIM = 'database:'

export interface AzureNamespaceClients {
	readonly placement: PlacementClient
	readonly apps: Pick<ContainerAppsClient, 'getContainerApp' | 'getJob'>
	readonly databases: Pick<PostgresClient, 'getServer'>
}

export interface AzureNamespaceOptions {
	/** The installation's coordinates: Control's configuration, which every namespace is checked against. */
	readonly installation: AzureAppTarget
	/** The installation's virtual network, by name: every namespace's subnet is made in it. */
	readonly virtualNetwork: string
	readonly clients: AzureNamespaceClients
	/** What a new namespace's proxy is pinned to (ADR-0045). */
	readonly proxySource: AzureProxySource
	readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>
}

/** The installation's proxy source: its public platform repository, and the commit of its release. */
export interface AzureProxySource {
	/** `<owner>/<name>` on GitHub, lowercased. */
	readonly repository: string
	/** A full commit. */
	readonly commitSha: string
}

/** The proxy source as Control's configuration names it; a repository or commit of another form is refused. */
export function checkAzureProxySource({ repository, commitSha }: AzureProxySource): AzureProxySource {
	if (!GITHUB_REPOSITORY.test(repository)) throw new Error("azure: the installation's proxy repository is not a GitHub repository this provider names")
	if (!COMMIT_SHA.test(commitSha)) throw new Error("azure: the installation's proxy commit is not a full commit")
	return { repository, commitSha }
}

/** A target the namespace step made: its subnet's prefix and its proxy's pin are there. */
export type AzureProvisionedTarget =
	& AzureNamespaceTarget
	& Required<Pick<AzureNamespaceTarget, 'subnetPrefix' | 'proxyRepository' | 'proxyCommitSha'>>

/** A namespace's target as this installation must hold it, or an error naming what differs. */
export function checkAzureProvisionedNamespace(
	namespace: ProviderDeploymentNamespace,
	installation: AzureAppTarget,
	proxySource: AzureProxySource,
): AzureProvisionedTarget {
	const target = decodeEnvelope('namespace target', AZURE_PROVIDER, namespace.target, azureNamespaceTargetCodec)
	if (target.subscriptionId !== installation.subscriptionId || target.resourceGroup !== installation.resourceGroup) {
		throw new Error("azure: the namespace's target names another subscription or resource group than this installation's")
	}
	if (target.location !== installation.location) throw new Error("azure: the namespace's target names another location than this installation's")
	if (target.managedEnvironment !== azureNamespaceResources(namespace.id, namespace.env).managedEnvironment) {
		throw new Error("azure: the namespace's target names another managed environment than its id and environment derive")
	}
	if (target.sizing !== AZURE_CHEAP_PRESET) throw new Error('azure: only a cheap namespace is provisioned on Azure yet')
	const { subnetPrefix } = target
	if (subnetPrefix === undefined) throw new Error("azure: the namespace's target names no subnet prefix")
	if (!isNetworkAddress(subnetPrefix)) throw new Error("azure: the namespace's subnet prefix is not on its network address")
	const { proxyRepository, proxyCommitSha } = target
	if (proxyRepository === undefined || proxyCommitSha === undefined) throw new Error("azure: the namespace's target pins no proxy source")
	// The proxy is the installation's enforcement point: it is built from the installation's platform repository alone. The
	// commit may be older than the installation's own, because a pin outlives an upgrade (ADR-0045).
	if (proxyRepository !== proxySource.repository) {
		throw new Error("azure: the namespace's proxy is pinned to another repository than this installation's platform repository")
	}
	return { ...target, subnetPrefix, proxyRepository, proxyCommitSha }
}

/** What an operator chooses of a namespace: its subnet's prefix, and the size of its database server if not the smallest. */
type PlannedOptions = Pick<AzureProvisionedTarget, 'subnetPrefix' | 'databaseSku'>

/** The target of a new namespace of this installation with the operator's choices: nothing of its proxy is built yet. */
function targetOf(
	namespace: Pick<ProviderDeploymentNamespace, 'id' | 'env'>,
	installation: AzureAppTarget,
	proxySource: AzureProxySource,
	{ subnetPrefix, databaseSku }: PlannedOptions,
): ProviderDeploymentNamespace['target'] {
	return azureNamespaceTargetEnvelope({
		subscriptionId: installation.subscriptionId,
		resourceGroup: installation.resourceGroup,
		location: installation.location,
		managedEnvironment: azureNamespaceResources(namespace.id, namespace.env).managedEnvironment,
		sizing: AZURE_CHEAP_PRESET,
		subnetPrefix,
		proxyRepository: proxySource.repository,
		proxyCommitSha: proxySource.commitSha,
		...(databaseSku === undefined ? {} : { databaseSku }),
	})
}

/** A namespace target as Control stores it. */
export const azureNamespaceTargetEnvelope = (target: AzureNamespaceTarget): ProviderDeploymentNamespace['target'] => ({
	provider: AZURE_PROVIDER,
	version: azureNamespaceTargetCodec.version,
	payload: azureNamespaceTargetCodec.encode(target),
})

/** A lifecycle failure as Control records it: a stable code and a summary, never an error object. */
export function azureNamespaceFailure(error: unknown): ProviderNamespaceError {
	if (error instanceof ProviderNamespaceError) return error
	if (error instanceof AzureError) {
		// Two namespaces made at once write two subnets into one network, and Azure takes one write at a time: the other
		// is refused with this code (a 409, unverified) and succeeds when made again.
		const retryable = error.retryable || error.code === BUSY_NETWORK
		return new ProviderNamespaceError(`azure: ${error.operation} failed (${error.code})`, 'azureCall', retryable)
	}
	const message = error instanceof Error ? error.message : 'azure: the namespace could not be applied'
	return new ProviderNamespaceError(message, 'azureNamespace', false)
}

/** What an operator's plan names: `{ "subnetPrefix": "10.20.1.0/27" }`, `databaseSku` beside it if they choose, and nothing else. */
function plannedOptions(options: unknown): PlannedOptions {
	const refuse = (): never => {
		throw new Error(
			'azure: a namespace takes `subnetPrefix`, the address prefix of its own subnet, /23 to /27, and optionally `databaseSku`, the size of its database server',
		)
	}
	if (typeof options !== 'object' || options === null || Array.isArray(options)) return refuse()
	const subnetPrefix: unknown = Reflect.get(options, 'subnetPrefix')
	const databaseSku: unknown = Reflect.get(options, 'databaseSku')
	if (Object.keys(options).some((name) => name !== 'subnetPrefix' && name !== 'databaseSku') || typeof subnetPrefix !== 'string') return refuse()
	// Azure refuses a prefix off its network address too, but only in the job, after the namespace exists in Control.
	if (!isNetworkAddress(subnetPrefix)) throw new Error('azure: `subnetPrefix` is not on its network address (10.80.1.0/27, not 10.80.1.5/27)')
	if (databaseSku === undefined) return { subnetPrefix }
	if (typeof databaseSku !== 'string' || !DATABASE_SKU.test(databaseSku)) {
		throw new Error('azure: `databaseSku` is not a size of a Flexible Server, such as Standard_B1ms or Standard_D2ds_v5')
	}
	return { subnetPrefix, databaseSku }
}

/** The namespace capabilities over this installation's resource group. */
export function azureNamespaceCapabilities(options: AzureNamespaceOptions): ProviderNamespaceCapabilities {
	const { installation, virtualNetwork, clients } = options
	const { placement } = clients
	const proxySource = checkAzureProxySource(options.proxySource)

	const present = (namespace: ProviderDeploymentNamespace): ProviderNamespacePresentation => {
		const resources = azureNamespaceResources(namespace.id, namespace.env)
		const target = azureNamespaceTargetCodec.decode(namespace.target.payload)
		const hosts = azureProxyHostsPresentation(target, resources)
		const database = azureNamespaceDatabaseServer(installation, namespace)
		return {
			preset: AZURE_CHEAP_PRESET,
			title: `Azure namespace ${namespace.id}`,
			facts: [
				{ label: 'Location', value: installation.location },
				{ label: 'Resource group', value: installation.resourceGroup },
				{ label: 'Proxy app', value: resources.proxyApp, resource: true },
				{ label: 'Managed environment', value: resources.managedEnvironment, resource: true },
				{ label: 'Subnet', value: `${virtualNetwork}/${resources.subnet}`, resource: true },
				// Not marked as a resource: the console lists those for the operator to delete, and this one holds every namespace's logs.
				{ label: 'Logs', value: APPLICATIONS_WORKSPACE },
				{ label: 'Proxy identity', value: resources.proxyIdentity, resource: true },
				...(target.proxyRepository === undefined || target.proxyCommitSha === undefined
					? []
					: [{ label: 'Proxy source', value: `${target.proxyRepository}@${target.proxyCommitSha}` }]),
				...(target.subnetPrefix === undefined ? [] : [{ label: 'Subnet prefix', value: target.subnetPrefix }]),
				// A server is there only once a member needed one; before that the plan's size is shown alone.
				...(target.databaseState === undefined ? [] : [{ label: 'Database server', value: database, resource: true } as const]),
				{ label: 'Database size', value: `${target.databaseSku ?? DEFAULT_DATABASE_SKU} when it is made` },
				...hosts.facts,
			],
			instructions: [
				"Control creates the subnet, the managed environment, and the proxy with its first member's registration. Removing the namespace leaves them in place.",
				`When no environment uses it, delete the proxy app ${resources.proxyApp}, the managed environment ${resources.managedEnvironment}, the subnet ${resources.subnet} and the identity ${resources.proxyIdentity}, in this order.`,
				target.databaseState === undefined
					? 'The first application that needs a database makes a PostgreSQL server for the namespace, which Azure bills for as long as it exists.'
					: `The PostgreSQL server ${database} is billed for as long as it exists and holds the data of every application here. Deleting it deletes its backups too. Its size can be changed in Azure: Control leaves it as it is.`,
				...(target.databaseRefusal === undefined
					? []
					: [
						`No application with a database can be deployed here: ${
							azureDatabaseRefusalText(database, target.databaseRefusal)
						}. Then reconcile the namespace. The other applications are not affected.`,
					]),
				...hosts.instructions,
			],
		}
	}

	const apply = async (input: ProviderNamespaceMutationInput): Promise<ProviderDeploymentNamespace> => {
		let target: AzureProvisionedTarget
		try {
			target = checkAzureProvisionedNamespace(input.namespace, installation, proxySource)
		} catch (error) {
			throw new ProviderNamespaceError(error instanceof Error ? error.message : 'azure: the namespace target is refused', 'azureTarget', false)
		}
		const resources = azureNamespaceResources(input.namespace.id, input.namespace.env)
		const refused = (message: string): ProviderNamespaceError => new ProviderNamespaceError(message, 'azureNamespace', false)
		const pending = (what: string): ProviderNamespaceError =>
			new ProviderNamespaceError(`azure: ${what} is still being set up; the next reconcile reads it again`, 'azureEnvironmentPending', true)
		try {
			let subnet = (await placement.getSubnet(virtualNetwork, resources.subnet, input.signal))
				?? (await placement.putSubnet(virtualNetwork, resources.subnet, target.subnetPrefix, input.signal))
			// A subnet's PUT most likely answers before the subnet is written (unverified), so it is read a few times here:
			// without this the first pass of every namespace would end before its managed environment is asked for.
			for (let read = 0; subnet.state === 'inProgress' && read < AZURE_SUBNET_POLLS; read += 1) {
				await options.sleep(AZURE_ENVIRONMENT_POLL_MS, input.signal)
				subnet = (await placement.getSubnet(virtualNetwork, resources.subnet, input.signal)) ?? subnet
			}
			const its = `the subnet ${resources.subnet}`
			if (subnet.addressPrefix !== target.subnetPrefix) throw refused(`azure: ${its} exists with another address prefix`)
			if (!subnet.delegated) throw refused(`azure: ${its} exists and is not delegated to Container Apps alone`)
			if (subnet.state === 'failed') throw refused(`azure: ${its} failed to provision`)
			if (subnet.state !== 'succeeded') throw pending(its)

			const subnetId = placement.subnetId(virtualNetwork, resources.subnet)
			let environment = (await placement.getManagedEnvironment(resources.managedEnvironment, input.signal))
				?? (await placement.putManagedEnvironment(resources.managedEnvironment, { location: installation.location, subnetId }, input.signal))
			for (let read = 0; environment.state === 'inProgress' && read < AZURE_ENVIRONMENT_POLLS; read += 1) {
				await options.sleep(AZURE_ENVIRONMENT_POLL_MS, input.signal)
				// One that is gone again is read as still being set up: the next pass makes it.
				environment = (await placement.getManagedEnvironment(resources.managedEnvironment, input.signal)) ?? environment
			}
			const named = `the managed environment ${resources.managedEnvironment}`
			if (environment.location !== installation.location) throw refused(`azure: ${named} exists in another location`)
			// Azure answers a resource id in the case it stored; an id is compared without it.
			if (environment.subnetId?.toLowerCase() !== subnetId.toLowerCase()) throw refused(`azure: ${named} exists in another subnet than the namespace's`)
			if (environment.state === 'failed') throw refused(`azure: ${named} failed to provision`)
			if (environment.state !== 'succeeded') throw pending(named)
			// Written on every pass: it is what keeps the applications' logs, and the same setting again changes nothing. A
			// refusal fails the namespace on purpose, rather than losing its logs in silence: the operator then sees
			// `DiagnosticSettings.CreateOrUpdate failed (…)`, and most likely Control's role lacks an action.
			await placement.putEnvironmentLogs(resources.managedEnvironment, APPLICATIONS_WORKSPACE, input.signal)
			// The proxy's pull identity here, long before its first image: Azure may need minutes to honour a new assignment.
			const identity = await placement.putIdentity(resources.proxyIdentity, installation.location, input.signal)
			await placement.putRepositoryRead(installation.registry, resources.proxyRepository, identity.principalId, input.signal)
		} catch (error) {
			throw azureNamespaceFailure(error)
		}
		// What the target records of the proxy stays: this pass builds none of it.
		return { ...input.namespace, target: azureNamespaceTargetEnvelope(target) }
	}

	const claimGone = async (key: string, signal: AbortSignal): Promise<boolean> => {
		const named = (prefix: string): string => key.slice(prefix.length)
		if (key.startsWith(SUBNET_CLAIM)) return (await placement.getSubnet(virtualNetwork, named(SUBNET_CLAIM), signal)) === null
		if (key.startsWith(ENVIRONMENT_CLAIM)) return (await placement.getManagedEnvironment(named(ENVIRONMENT_CLAIM), signal)) === null
		if (key.startsWith(APP_CLAIM)) return (await clients.apps.getContainerApp(named(APP_CLAIM), signal)) === null
		if (key.startsWith(JOB_CLAIM)) return (await clients.apps.getJob(named(JOB_CLAIM), signal)) === null
		if (key.startsWith(IDENTITY_CLAIM)) return (await placement.getIdentity(named(IDENTITY_CLAIM), signal)) === null
		if (key.startsWith(DATABASE_CLAIM)) return (await clients.databases.getServer(named(DATABASE_CLAIM), signal)) === null
		throw new Error('azure: a claim of a kind this provider does not make')
	}

	return {
		// Control normalizes only what a caller submits: the target is the installation's, never a caller's, and the one
		// thing a caller chose, the subnet's prefix, is kept in its checked form.
		normalize: (namespace) => {
			const submitted = checkAzureProvisionedNamespace(namespace, installation, proxySource)
			// A new namespace is pinned to the installation's own commit, and only its provider records a build or an image.
			const target = targetOf(namespace, installation, proxySource, submitted)
			if (submitted.proxyCommitSha !== proxySource.commitSha) {
				throw new Error("azure: a namespace is pinned to the installation's proxy commit; another commit is not one a caller chooses")
			}
			if (Object.keys(submitted).some((field) => field.startsWith('proxy') && field !== 'proxyRepository' && field !== 'proxyCommitSha')) {
				throw new Error("azure: a namespace's proxy build, image, revision and hosts are recorded by its provider, never submitted")
			}
			if (submitted.databaseState !== undefined || submitted.databaseRefusal !== undefined) {
				throw new Error("azure: a namespace's database server is recorded by its provider, never submitted")
			}
			return { ...namespace, target }
		},
		namespaceResourceClaims: (namespace) => {
			const resources = azureNamespaceResources(namespace.id, namespace.env)
			return [
				`${SUBNET_CLAIM}${resources.subnet}`,
				`${ENVIRONMENT_CLAIM}${resources.managedEnvironment}`,
				`${APP_CLAIM}${resources.proxyApp}`,
				`${IDENTITY_CLAIM}${resources.proxyIdentity}`,
				`${DATABASE_CLAIM}${azureNamespaceDatabaseServer(installation, namespace)}`,
			]
		},
		registrationResourceClaims: (registration) => {
			const resources = azureEnvironmentResources(registration.environment.appId, registration.environment.env)
			// The files' identity is claimed whether the contract stores files or not: a claim whose resource never was is free.
			// Their container is not claimed. It outlives a removed environment, and a claim would hold the application out of
			// another namespace until somebody deleted its files.
			return [
				`${APP_CLAIM}${resources.containerApp}`,
				`${JOB_CLAIM}${resources.job}`,
				`${IDENTITY_CLAIM}${resources.identity}`,
				`${IDENTITY_CLAIM}${resources.filesIdentity}`,
			]
		},
		// The identity both workloads pull their image as, and its right to read the environment's own repository and no
		// other. Both calls are the same call when made again, so a registration prepared twice changes nothing.
		prepareRegistration: async ({ registration, signal }) => {
			const resources = azureEnvironmentResources(registration.environment.appId, registration.environment.env)
			try {
				const identity = await placement.putIdentity(resources.identity, installation.location, signal)
				await placement.putRepositoryRead(installation.registry, resources.repository, identity.principalId, signal)
			} catch (error) {
				throw azureNamespaceFailure(error)
			}
			return registration
		},
		provision: apply,
		reconcile: apply,
		claimedResources: async ({ resourceKeys, signal }): Promise<readonly ProviderClaimedResource[]> => {
			const answers: ProviderClaimedResource[] = []
			for (const resourceKey of resourceKeys) answers.push({ resourceKey, exists: !(await claimGone(resourceKey, signal)) })
			return answers
		},
		operator: {
			presets: [{
				id: AZURE_CHEAP_PRESET,
				label: 'Cheap',
				description: "A shared namespace: one managed environment for its applications, in a subnet of the installation's network.",
				requiresExclusiveApp: false,
			}],
			plan: (input) => {
				if (input.preset !== AZURE_CHEAP_PRESET) throw new Error('azure: only the cheap preset is offered on Azure yet')
				const namespace: ProviderDeploymentNamespace = {
					id: input.id,
					env: input.env,
					...(input.exclusiveAppId === undefined ? {} : { exclusiveAppId: input.exclusiveAppId }),
					target: targetOf(input, installation, proxySource, plannedOptions(input.options)),
				}
				return { namespace, presentation: present(namespace) }
			},
			present,
		},
	}
}
