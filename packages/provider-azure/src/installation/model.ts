// What an operator chooses for an Azure installation's foundation, each value in its one checked form. The template
// (`template.ts`) is rendered from this alone, and Control's variables name the same values.

import { REGISTRY } from '../azure/acr'
import { RESOURCE_GROUP, SUBSCRIPTION_ID } from '../azure/arm'
import { IDENTITY_NAME, LOCATION, NETWORK_NAME } from '../azure/placement'

export const AZURE_DEFAULT_VIRTUAL_NETWORK = 'fabrika'
export const AZURE_DEFAULT_ADDRESS_SPACE = '10.80.0.0/16'
export const AZURE_DEFAULT_CONTROL_IDENTITY = 'fabrika-control'

/** An IPv4 range of /16 to /22 on a network address: room for 32 to 2048 namespaces of a /27 each. */
const ADDRESS_SPACE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(1[6-9]|2[0-2])$/

export interface AzureInstallationModel {
	readonly subscriptionId: string
	/** The installation's own resource group, which holds nothing else: Control is given rights over all of it. */
	readonly resourceGroup: string
	readonly location: string
	/** The registry's name, unique in Azure: 5 to 50 lowercase letters and digits. */
	readonly registry: string
	readonly virtualNetwork: string
	/** The virtual network's address range. Every namespace's subnet is a prefix inside it. */
	readonly addressSpace: string
	/** The user-assigned identity Control acts as. */
	readonly controlIdentity: string
}

export type AzureInstallationChoices = Pick<AzureInstallationModel, 'subscriptionId' | 'resourceGroup' | 'location' | 'registry'> & {
	readonly virtualNetwork?: string
	readonly addressSpace?: string
	readonly controlIdentity?: string
}

/** Whether `range` is an IPv4 range of the accepted sizes whose address has no bit set below its prefix. */
function isAddressSpace(range: string): boolean {
	const match = ADDRESS_SPACE.exec(range)
	if (match === null) return false
	const octets = match.slice(1, 5).map(Number)
	if (octets.some((octet) => octet > 255)) return false
	const address = octets.reduce((sum, octet) => sum * 256 + octet, 0)
	return address % 2 ** (32 - Number(match[5])) === 0
}

/** The model of `choices` with the defaults filled in, or an error that names the choice, never its value. */
export function azureInstallationModel(choices: AzureInstallationChoices): AzureInstallationModel {
	const model: AzureInstallationModel = {
		subscriptionId: choices.subscriptionId,
		resourceGroup: choices.resourceGroup,
		location: choices.location,
		registry: choices.registry,
		virtualNetwork: choices.virtualNetwork ?? AZURE_DEFAULT_VIRTUAL_NETWORK,
		addressSpace: choices.addressSpace ?? AZURE_DEFAULT_ADDRESS_SPACE,
		controlIdentity: choices.controlIdentity ?? AZURE_DEFAULT_CONTROL_IDENTITY,
	}
	const refuse = (what: string): never => {
		throw new Error(`azure installation: ${what}`)
	}
	if (!SUBSCRIPTION_ID.test(model.subscriptionId)) refuse('the subscription id is not a lowercase UUID')
	if (!RESOURCE_GROUP.test(model.resourceGroup)) refuse('the resource group is not a name')
	if (!LOCATION.test(model.location)) refuse('the location is not a name such as germanywestcentral')
	if (!REGISTRY.test(model.registry)) refuse('the registry is not 5 to 50 lowercase letters and digits')
	if (!NETWORK_NAME.test(model.virtualNetwork)) refuse('the virtual network is not a name')
	if (!isAddressSpace(model.addressSpace)) refuse('the address space is not an IPv4 range of /16 to /22 on its network address')
	if (!IDENTITY_NAME.test(model.controlIdentity)) refuse("Control's identity is not a name")
	return model
}

/** The variables Control's process reads on this installation, besides its identity's client id, which the template outputs. */
export function azureControlVariables(model: AzureInstallationModel): Readonly<Record<string, string>> {
	return {
		FABRIKA_AZURE_SUBSCRIPTION_ID: model.subscriptionId,
		FABRIKA_AZURE_RESOURCE_GROUP: model.resourceGroup,
		FABRIKA_AZURE_LOCATION: model.location,
		FABRIKA_AZURE_REGISTRY: model.registry,
		FABRIKA_AZURE_VIRTUAL_NETWORK: model.virtualNetwork,
	}
}
