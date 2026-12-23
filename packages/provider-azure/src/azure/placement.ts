// What a namespace and an application environment are placed in, over Resource Manager: the namespace's subnet and its
// Container Apps managed environment, and an environment's pull identity with its right to read its own repository.
//
// UNVERIFIED, all from Microsoft's REST reference and none checked against a subscription:
// - a subnet's PUT with `addressPrefix` and one delegation to `Microsoft.App/environments` (`Microsoft.Network`,
//   2026-03-01), and that a prefix overlapping another subnet's is refused by Azure itself;
// - a managed environment's PUT with `vnetConfiguration.infrastructureSubnetId`, the `Consumption` workload profile and
//   `appLogsConfiguration.destination: 'azure-monitor'` (`Microsoft.App`, 2026-07-01), and its provisioning states;
// - a user-assigned identity's PUT (`Microsoft.ManagedIdentity`, 2024-11-30) answering `properties.principalId` and `clientId`;
// - the role assignment: `Container Registry Repository Reader` at the registry's scope under a condition that names
//   one repository (`Microsoft.Authorization`, 2022-04-01, condition version 2.0). It is honoured only by a registry
//   whose role assignment mode is `rbac-abac`; in the default mode the role grants nothing, so a pull fails closed.
//   That a container app's pull through a managed identity works in that mode is listed in Microsoft's role overview
//   and is the first thing to see on a live installation.
// - a diagnostic setting's PUT on a managed environment (`Microsoft.Insights`, 2021-05-01-preview), and that the same
//   PUT again changes nothing.
//
// A provisioning state is read as an open word: `Succeeded` is done, the words known to mean an end without success
// are failed, and any other one is still in progress, so a word no reference lists keeps a caller waiting and never
// passes for done. No PUT's status URL is followed: the caller reads the resource (ADR-0096).

import { z } from 'zod'
import { armClient, type ArmClientOptions, armResourcePath, type ArmScope, isNotFound } from './arm'

export const NETWORK_API_VERSION = '2026-03-01'
export const MANAGED_ENVIRONMENT_API_VERSION = '2026-07-01'
export const IDENTITY_API_VERSION = '2024-11-30'
export const ROLE_ASSIGNMENT_API_VERSION = '2022-04-01'
export const DIAGNOSTIC_SETTING_API_VERSION = '2021-05-01-preview'

/** A managed environment's log categories: what its containers print, and what the environment says of them. */
export const ENVIRONMENT_LOG_CATEGORIES = ['ContainerAppConsoleLogs', 'ContainerAppSystemLogs'] as const
/** The Log Analytics workspace of the applications' group, made by the installation's template: every namespace's logs. */
export const APPLICATIONS_WORKSPACE = 'fabrika-applications'
const LOG_SETTING = 'fabrika-logs'

/** A diagnostic setting that sends a managed environment's logs to `workspaceId`: a namespace's here, the platform's in its template. */
export const environmentLogProperties = (workspaceId: string) => ({
	workspaceId,
	logs: ENVIRONMENT_LOG_CATEGORIES.map((category) => ({ category, enabled: true })),
})

/** `Container Registry Repository Reader`: reads images, tags and metadata of repositories, under a condition. */
export const REPOSITORY_READER_ROLE = 'b93aa761-3e63-49ed-ac28-beffa264f7ac'
/** The service a namespace's subnet is delegated to. */
export const ENVIRONMENT_DELEGATION = 'Microsoft.App/environments'

const NAME = /^[a-z0-9](?:-?[a-z0-9]){0,31}$/
/** The forms of a virtual network's name, an identity's and a location's; the installation's model reads them here. */
export const NETWORK_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,62}[A-Za-z0-9_])?$/
export const IDENTITY_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{2,127}$/
export const LOCATION = /^[a-z][a-z0-9]{2,39}$/
const REGISTRY = /^[a-z0-9]{5,50}$/
const REPOSITORY = /^(?=.{1,255}$)[a-z0-9]+(?:[._/-][a-z0-9]+)*$/
const PRINCIPAL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
/** An IPv4 prefix of the sizes a workload profiles environment takes: `/27` at least, `/23` at most here. */
export const SUBNET_PREFIX = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\/2[3-7]$/

/** Whether `range` (`a.b.c.d/n`) is an IPv4 range whose address has no bit set below its prefix: `10.80.1.0/27`, not `10.80.1.5/27`. */
export function isNetworkAddress(range: string): boolean {
	const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(range)
	if (match === null) return false
	const octets = match.slice(1, 5).map(Number)
	const length = Number(match[5])
	if (octets.some((octet) => octet > 255) || length > 32) return false
	const address = octets.reduce((sum, octet) => sum * 256 + octet, 0)
	return address % 2 ** (32 - length) === 0
}

/** A managed environment's properties in the subnet `subnetId`: a namespace's here, the platform's own in its template. */
export const managedEnvironmentProperties = (subnetId: string) => ({
	// Not internal: a proxy is the one app with external ingress; every other app's is internal.
	vnetConfiguration: { infrastructureSubnetId: subnetId, internal: false },
	workloadProfiles: [{ name: 'Consumption', workloadProfileType: 'Consumption' }],
	appLogsConfiguration: { destination: 'azure-monitor' },
	zoneRedundant: false,
})

export type PlacementState = 'succeeded' | 'inProgress' | 'failed'

export interface Subnet {
	readonly addressPrefix: string | null
	/** Whether its one delegation is to `Microsoft.App/environments`. */
	readonly delegated: boolean
	readonly state: PlacementState
}

export interface ManagedEnvironment {
	readonly location: string
	/** The subnet it was created in, as a resource id; null for one in no network of the installation's. */
	readonly subnetId: string | null
	readonly state: PlacementState
}

export interface ManagedEnvironmentSpec {
	readonly location: string
	/** The namespace's own subnet (`PlacementClient.subnetId`). */
	readonly subnetId: string
}

/** A user-assigned identity of an environment or a proxy: the one its image is pulled with, or the one its files are opened with. */
export interface ManagedIdentity {
	/** The service principal a role is assigned to. */
	readonly principalId: string
	/** What a container names the identity by when it asks for a token. */
	readonly clientId: string
}

export interface PlacementClient {
	/** The id of a subnet of the installation's network, as a managed environment names it. */
	subnetId(virtualNetwork: string, name: string): string
	getSubnet(virtualNetwork: string, name: string, signal?: AbortSignal): Promise<Subnet | null>
	putSubnet(virtualNetwork: string, name: string, addressPrefix: string, signal?: AbortSignal): Promise<Subnet>
	getManagedEnvironment(name: string, signal?: AbortSignal): Promise<ManagedEnvironment | null>
	putManagedEnvironment(name: string, spec: ManagedEnvironmentSpec, signal?: AbortSignal): Promise<ManagedEnvironment>
	/** Sends the managed environment's logs to `workspace` of the same group. The same call again changes nothing. */
	putEnvironmentLogs(name: string, workspace: string, signal?: AbortSignal): Promise<void>
	getIdentity(name: string, signal?: AbortSignal): Promise<ManagedIdentity | null>
	putIdentity(name: string, location: string, signal?: AbortSignal): Promise<ManagedIdentity>
	/** Lets `principalId` read `repository` of `registry` and nothing else of it. The same call again changes nothing. */
	putRepositoryRead(registry: string, repository: string, principalId: string, signal?: AbortSignal): Promise<void>
}

const FAILED: ReadonlySet<string> = new Set(['failed', 'canceled', 'deleting', 'scheduledfordelete', 'upgradefailed'])

function stateOf(word: string | null | undefined): PlacementState {
	const state = (word ?? '').toLowerCase()
	if (state === 'succeeded') return 'succeeded'
	return FAILED.has(state) ? 'failed' : 'inProgress'
}

const WORD = z.string().regex(/^[A-Za-z]{1,40}$/).nullish()
const subnetSchema = z.object({
	properties: z.object({
		addressPrefix: z.string().max(64).nullish(),
		provisioningState: WORD,
		delegations: z.array(z.object({ properties: z.object({ serviceName: z.string().max(128).nullish() }).nullish() })).max(16).nullish(),
	}),
})
const environmentSchema = z.object({
	location: z.string().max(64),
	properties: z.object({
		provisioningState: WORD,
		vnetConfiguration: z.object({ infrastructureSubnetId: z.string().max(1024).nullish() }).nullish(),
	}),
})
const identitySchema = z.object({ properties: z.object({ principalId: z.string().regex(PRINCIPAL_ID), clientId: z.string().regex(PRINCIPAL_ID) }) })
const anything = z.object({}).passthrough()

function subnetOf(resource: z.infer<typeof subnetSchema>): Subnet {
	const delegations = resource.properties.delegations ?? []
	return {
		addressPrefix: resource.properties.addressPrefix ?? null,
		delegated: delegations.length === 1 && delegations[0]?.properties?.serviceName === ENVIRONMENT_DELEGATION,
		state: stateOf(resource.properties.provisioningState),
	}
}

function environmentOf(resource: z.infer<typeof environmentSchema>): ManagedEnvironment {
	return {
		// Azure answers a location as it was sent or as its display name's lower case without spaces; both compare equal here.
		location: resource.location.toLowerCase().replaceAll(' ', ''),
		subnetId: resource.properties.vnetConfiguration?.infrastructureSubnetId ?? null,
		state: stateOf(resource.properties.provisioningState),
	}
}

/**
 * The condition of an environment's pull role: outside the two read actions it changes nothing, and for them the
 * repository's name is the environment's own. Microsoft's own form for one repository, the name in its one checked form.
 */
export function repositoryReadCondition(repository: string): string {
	if (!REPOSITORY.test(repository)) throw new Error('placement: the repository is not a repository name')
	const read = (action: string): string => `!(ActionMatches{'Microsoft.ContainerRegistry/registries/repositories/${action}/read'})`
	const named = `@Request[Microsoft.ContainerRegistry/registries/repositories:name] StringEqualsIgnoreCase '${repository}'`
	return `((${read('content')} AND ${read('metadata')}) OR (${named}))`
}

/** A role assignment's name: a UUID derived from what it assigns, so the same assignment is always the same resource. */
export async function roleAssignmentName(parts: readonly string[]): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(parts.join('\n'))))
	let hex = ''
	for (const [index, byte] of digest.slice(0, 16).entries()) {
		// The version (8, a name-derived id of one's own making) and the variant of a UUID.
		const value = index === 6 ? (byte & 0x0f) | 0x80 : index === 8 ? (byte & 0x3f) | 0x80 : byte
		hex += value.toString(16).padStart(2, '0')
	}
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** A client of what placements are made of, in `scope`. It builds its own Resource Manager client. */
export function placementClient(options: ArmClientOptions, scope: ArmScope): PlacementClient {
	const arm = armClient(options)
	const named = (kind: string, pattern: RegExp, name: string): string => {
		if (!pattern.test(name)) throw new Error(`placement: the ${kind} is not a name`)
		return name
	}
	const subnetPath = (virtualNetwork: string, name: string): string => {
		const network = named('virtual network', NETWORK_NAME, virtualNetwork)
		return armResourcePath(scope, 'Microsoft.Network', ['virtualNetworks', network, 'subnets', named('subnet', NAME, name)])
	}
	const environmentPath = (name: string): string => armResourcePath(scope, 'Microsoft.App', ['managedEnvironments', named('environment', NAME, name)])
	const identityPath = (name: string): string =>
		armResourcePath(scope, 'Microsoft.ManagedIdentity', ['userAssignedIdentities', named('identity', IDENTITY_NAME, name)])
	const missing = async <T>(call: Promise<T>): Promise<T | null> => {
		try {
			return await call
		} catch (error) {
			if (isNotFound(error)) return null
			throw error
		}
	}

	return {
		subnetId: subnetPath,
		async getSubnet(virtualNetwork, name, signal) {
			const request = { method: 'GET', path: subnetPath(virtualNetwork, name), apiVersion: NETWORK_API_VERSION } as const
			const answer = await missing(arm.call('Subnets.Get', request, subnetSchema, signal))
			return answer === null ? null : subnetOf(answer.value)
		},
		async putSubnet(virtualNetwork, name, addressPrefix, signal) {
			if (!SUBNET_PREFIX.test(addressPrefix)) throw new Error('placement: the subnet prefix is not an IPv4 prefix of /23 to /27')
			const body = {
				properties: {
					addressPrefix,
					delegations: [{ name: 'fabrika-environment', properties: { serviceName: ENVIRONMENT_DELEGATION } }],
				},
			}
			const request = { method: 'PUT', path: subnetPath(virtualNetwork, name), apiVersion: NETWORK_API_VERSION, body } as const
			return subnetOf((await arm.call('Subnets.CreateOrUpdate', request, subnetSchema, signal)).value)
		},
		async getManagedEnvironment(name, signal) {
			const request = { method: 'GET', path: environmentPath(name), apiVersion: MANAGED_ENVIRONMENT_API_VERSION } as const
			const answer = await missing(arm.call('ManagedEnvironments.Get', request, environmentSchema, signal))
			return answer === null ? null : environmentOf(answer.value)
		},
		async putManagedEnvironment(name, spec, signal) {
			if (!LOCATION.test(spec.location)) throw new Error('placement: the location is not a name')
			const body = { location: spec.location, properties: managedEnvironmentProperties(spec.subnetId) }
			const request = { method: 'PUT', path: environmentPath(name), apiVersion: MANAGED_ENVIRONMENT_API_VERSION, body } as const
			return environmentOf((await arm.call('ManagedEnvironments.CreateOrUpdate', request, environmentSchema, signal)).value)
		},
		async putEnvironmentLogs(name, workspace, signal) {
			const workspaceId = armResourcePath(scope, 'Microsoft.OperationalInsights', ['workspaces', named('workspace', NAME, workspace)])
			// The setting's scope is the environment: `<environment>/providers/Microsoft.Insights/diagnosticSettings/<name>`.
			const setting = ['providers', 'Microsoft.Insights', 'diagnosticSettings', LOG_SETTING]
			const path = armResourcePath(scope, 'Microsoft.App', ['managedEnvironments', named('environment', NAME, name), ...setting])
			const body = { properties: environmentLogProperties(workspaceId) }
			await arm.call(
				'DiagnosticSettings.CreateOrUpdate',
				{ method: 'PUT', path, apiVersion: DIAGNOSTIC_SETTING_API_VERSION, body },
				anything,
				signal,
			)
		},
		async getIdentity(name, signal) {
			const request = { method: 'GET', path: identityPath(name), apiVersion: IDENTITY_API_VERSION } as const
			const answer = await missing(arm.call('UserAssignedIdentities.Get', request, identitySchema, signal))
			return answer === null ? null : answer.value.properties
		},
		async putIdentity(name, location, signal) {
			if (!LOCATION.test(location)) throw new Error('placement: the location is not a name')
			const request = { method: 'PUT', path: identityPath(name), apiVersion: IDENTITY_API_VERSION, body: { location } } as const
			const { value } = await arm.call('UserAssignedIdentities.CreateOrUpdate', request, identitySchema, signal)
			return value.properties
		},
		async putRepositoryRead(registry, repository, principalId, signal) {
			if (!PRINCIPAL_ID.test(principalId)) throw new Error('placement: the principal is not an id')
			const condition = repositoryReadCondition(repository)
			const name = await roleAssignmentName([scope.subscriptionId, scope.resourceGroup, registry, repository, principalId, REPOSITORY_READER_ROLE])
			// The assignment's scope is the registry: `<registry>/providers/Microsoft.Authorization/roleAssignments/<name>`.
			const assignment = ['providers', 'Microsoft.Authorization', 'roleAssignments', name]
			const path = armResourcePath(scope, 'Microsoft.ContainerRegistry', ['registries', named('registry', REGISTRY, registry), ...assignment])
			const body = {
				properties: {
					roleDefinitionId: `/subscriptions/${scope.subscriptionId}/providers/Microsoft.Authorization/roleDefinitions/${REPOSITORY_READER_ROLE}`,
					principalId,
					// Named, so Azure does not look the principal up in a directory that may not show a new identity yet.
					principalType: 'ServicePrincipal',
					condition,
					conditionVersion: '2.0',
				},
			}
			await arm.call('RoleAssignments.Create', { method: 'PUT', path, apiVersion: ROLE_ASSIGNMENT_API_VERSION, body }, anything, signal)
		},
	}
}
