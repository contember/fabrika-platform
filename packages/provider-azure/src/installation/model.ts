// What an operator chooses for an Azure installation's foundation, each value in its one checked form. The template
// (`template.ts`) is rendered from this alone. The subscription is not a choice of the template: it is deployed into
// one, and its outputs name it.
//
// An installation is two resource groups. The applications' group holds what Control creates and changes (every
// namespace's subnet and managed environment, every environment's container app, job and identity) and what those
// need (the network, the registry); Control's custom role covers that group. The platform's group holds the
// platform's own resources, Control's identity first among them, out of that role's reach: a role over every identity
// of a group could otherwise attach Control's own identity to an application's workload.

import { REGISTRY } from '../azure/acr'
import { RESOURCE_GROUP } from '../azure/arm'
import { IDENTITY_NAME, isNetworkAddress, LOCATION, NETWORK_NAME } from '../azure/placement'

export const AZURE_DEFAULT_VIRTUAL_NETWORK = 'fabrika'
export const AZURE_DEFAULT_ADDRESS_SPACE = '10.80.0.0/16'
export const AZURE_DEFAULT_PLATFORM_ADDRESS_SPACE = '10.81.0.0/16'
export const AZURE_DEFAULT_CONTROL_IDENTITY = 'fabrika-control'
/** The identities of the platform's other services and of the database's setup, whose names are fixed: the platform's group is its alone. */
export const AZURE_SERVICE_IDENTITIES = {
	iam: 'fabrika-iam',
	operations: 'fabrika-operations',
	proxy: 'fabrika-proxy',
	setup: 'fabrika-setup',
} as const
const PLATFORM_SERVICE_IDENTITIES: readonly string[] = Object.values(AZURE_SERVICE_IDENTITIES)
/** The platform's group, when the operator names none: the applications' group's name with this suffix. */
export const AZURE_PLATFORM_GROUP_SUFFIX = '-platform'

/** The database server, when the operator names none: the registry's name, unique in Azure already, with this suffix. */
export const AZURE_DATABASE_SERVER_SUFFIX = '-platform'
/** A Flexible Server's name: 3 to 63 lowercase letters, digits and single hyphens. */
export const DATABASE_SERVER = /^(?=.{3,63}$)[a-z0-9]+(?:-[a-z0-9]+)*$/

/** A storage account's name: 3 to 24 lowercase letters and digits. */
export const STORAGE_ACCOUNT = /^[a-z0-9]{3,24}$/
/** The account of the applications' files, when the operator names none: the registry's name with this suffix. */
export const AZURE_FILES_ACCOUNT_SUFFIX = 'files'

/**
 * What the names of the platform's key vaults start with: 3 to 16 lowercase letters, digits and single hyphens, a letter
 * first. A vault's name is 24 characters at most, and the longest thing after the prefix is `-control`.
 */
export const KEY_VAULT_PREFIX = /^(?=.{3,16}$)[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/

/** An IPv4 range of /16 to /22 on a network address: room for 32 to 2048 namespaces of a /27 each. */
const ADDRESS_SPACE = /^(?:\d{1,3}\.){3}\d{1,3}\/(?:1[6-9]|2[0-2])$/

export interface AzureInstallationModel {
	readonly location: string
	/** The applications' resource group: what Control creates and changes, and Control's role over it. */
	readonly resourceGroup: string
	/** The platform's resource group: the platform's own resources, out of reach of Control's role. */
	readonly platformResourceGroup: string
	/** The registry's name, unique in Azure: 5 to 50 lowercase letters and digits. */
	readonly registry: string
	readonly virtualNetwork: string
	/** The virtual network's address range. Every namespace's subnet is a prefix inside it. */
	readonly addressSpace: string
	/**
	 * The address range of the platform's own network, apart from the applications': a network's range is hard to change
	 * once it holds a database, and two that overlap can never be peered.
	 */
	readonly platformAddressSpace: string
	/** The platform's PostgreSQL Flexible Server, in the platform's group; its name is unique in Azure. */
	readonly databaseServer: string
	/** Whether the server's backups are also copied to the location's paired region. Azure takes the choice only when it makes the server. */
	readonly databaseGeoBackup: boolean
	/** The platform's storage account, in the platform's group; its name is unique in Azure. The registry's name unless named. */
	readonly storageAccount: string
	/**
	 * The storage account of the applications' files, in the applications' group; its name is unique in Azure. The
	 * registry's name with `files` unless named.
	 */
	readonly filesAccount: string
	/**
	 * What the names of the platform's key vaults start with (`platform-vaults.ts`); each vault's name is unique in Azure.
	 * The registry's name unless named.
	 */
	readonly keyVaultPrefix: string
	/** The user-assigned identity Control acts as, in the platform's group. */
	readonly controlIdentity: string
}

export type AzureInstallationChoices = Pick<AzureInstallationModel, 'location' | 'resourceGroup' | 'registry'> & {
	readonly platformResourceGroup?: string
	readonly virtualNetwork?: string
	readonly addressSpace?: string
	readonly platformAddressSpace?: string
	readonly databaseServer?: string
	readonly databaseGeoBackup?: boolean
	readonly storageAccount?: string
	readonly filesAccount?: string
	readonly keyVaultPrefix?: string
	readonly controlIdentity?: string
}

/** The /24 subnets of the platform's network, by their place in its range. A /22, the smallest range, holds four. */
const PLATFORM_SUBNETS = { environment: 0, database: 1 } as const

/** The prefix of one of the platform's subnets: the range is on its network address, so the third octet has room for all. */
export function platformSubnetPrefix(model: Pick<AzureInstallationModel, 'platformAddressSpace'>, subnet: keyof typeof PLATFORM_SUBNETS): string {
	const [first, second, third] = model.platformAddressSpace.split('.')
	return `${first}.${second}.${Number(third) + PLATFORM_SUBNETS[subnet]}.0/24`
}

/**
 * The subnet of the namespaces' database servers in the applications' network: the range's first /24, which no namespace
 * may take. A server takes one address of it, so it holds more servers than the network holds namespaces.
 */
export const namespaceDatabaseSubnetPrefix = (model: Pick<AzureInstallationModel, 'addressSpace'>): string => `${model.addressSpace.split('/')[0]}/24`

/** Whether two ranges, each on its network address, share an address: whether they agree under the shorter prefix. */
function overlap(one: string, other: string): boolean {
	const parsed = [one, other].map((range) => {
		const [address = '', length = ''] = range.split('/')
		return { address: address.split('.').reduce((sum, octet) => sum * 256 + Number(octet), 0), length: Number(length) }
	})
	const size = 2 ** (32 - Math.min(...parsed.map((range) => range.length)))
	return new Set(parsed.map((range) => Math.floor(range.address / size))).size === 1
}

/** Whether `range` is an IPv4 range of the accepted sizes whose address has no bit set below its prefix. */
const isAddressSpace = (range: string): boolean => ADDRESS_SPACE.test(range) && isNetworkAddress(range)

/** The model of `choices` with the defaults filled in, or an error that names the choice, never its value. */
export function azureInstallationModel(choices: AzureInstallationChoices): AzureInstallationModel {
	const model: AzureInstallationModel = {
		location: choices.location,
		resourceGroup: choices.resourceGroup,
		platformResourceGroup: choices.platformResourceGroup ?? `${choices.resourceGroup}${AZURE_PLATFORM_GROUP_SUFFIX}`,
		registry: choices.registry,
		virtualNetwork: choices.virtualNetwork ?? AZURE_DEFAULT_VIRTUAL_NETWORK,
		addressSpace: choices.addressSpace ?? AZURE_DEFAULT_ADDRESS_SPACE,
		platformAddressSpace: choices.platformAddressSpace ?? AZURE_DEFAULT_PLATFORM_ADDRESS_SPACE,
		databaseServer: choices.databaseServer ?? `${choices.registry}${AZURE_DATABASE_SERVER_SUFFIX}`,
		databaseGeoBackup: choices.databaseGeoBackup ?? false,
		storageAccount: choices.storageAccount ?? choices.registry,
		filesAccount: choices.filesAccount ?? `${choices.registry}${AZURE_FILES_ACCOUNT_SUFFIX}`,
		keyVaultPrefix: choices.keyVaultPrefix ?? choices.registry,
		controlIdentity: choices.controlIdentity ?? AZURE_DEFAULT_CONTROL_IDENTITY,
	}
	const refuse = (what: string): never => {
		throw new Error(`azure installation: ${what}`)
	}
	if (!LOCATION.test(model.location)) refuse('the location is not a name such as germanywestcentral')
	if (!RESOURCE_GROUP.test(model.resourceGroup)) refuse("the applications' resource group is not a resource group's name")
	if (!RESOURCE_GROUP.test(model.platformResourceGroup)) {
		refuse(
			choices.platformResourceGroup === undefined
				? "the platform's resource group, the applications' group's name with -platform, is too long: name it"
				: "the platform's resource group is not a resource group's name",
		)
	}
	// Resource Manager compares a group's name without regard to case.
	if (model.platformResourceGroup.toLowerCase() === model.resourceGroup.toLowerCase()) {
		refuse("the platform's resource group is the applications' group: they are two")
	}
	if (!REGISTRY.test(model.registry)) refuse('the registry is not 5 to 50 lowercase letters and digits')
	if (!NETWORK_NAME.test(model.virtualNetwork)) refuse('the virtual network is not a name')
	if (!isAddressSpace(model.addressSpace)) refuse('the address space is not an IPv4 range of /16 to /22 on its network address')
	if (!isAddressSpace(model.platformAddressSpace)) {
		refuse("the platform's address space is not an IPv4 range of /16 to /22 on its network address")
	}
	if (overlap(model.addressSpace, model.platformAddressSpace)) {
		refuse("the platform's address space overlaps the applications': name a range apart from it")
	}
	if (!DATABASE_SERVER.test(model.databaseServer)) refuse('the database server is not 3 to 63 lowercase letters, digits and single hyphens')
	if (!STORAGE_ACCOUNT.test(model.storageAccount)) {
		refuse(
			choices.storageAccount === undefined
				? "the storage account, the registry's name, is over 24 characters: name it"
				: 'the storage account is not 3 to 24 lowercase letters and digits',
		)
	}
	if (!STORAGE_ACCOUNT.test(model.filesAccount)) {
		refuse(
			choices.filesAccount === undefined
				? "the account of the applications' files, the registry's name with files, is over 24 characters: name it"
				: "the account of the applications' files is not 3 to 24 lowercase letters and digits",
		)
	}
	if (model.filesAccount === model.storageAccount) refuse("the account of the applications' files is the platform's storage account: they are two")
	if (!KEY_VAULT_PREFIX.test(model.keyVaultPrefix)) {
		refuse(
			choices.keyVaultPrefix === undefined
				? "the key vaults' prefix, the registry's name, is over 16 characters or starts with a digit: name it"
				: "the key vaults' prefix is not 3 to 16 lowercase letters, digits and single hyphens, a letter first",
		)
	}
	if (!IDENTITY_NAME.test(model.controlIdentity)) refuse("Control's identity is not a name")
	// Resource Manager compares names without regard to case, and one identity for two services would join their rights.
	if (PLATFORM_SERVICE_IDENTITIES.some((name) => name === model.controlIdentity.toLowerCase())) {
		refuse("Control's identity has the name of another platform service's")
	}
	return model
}
