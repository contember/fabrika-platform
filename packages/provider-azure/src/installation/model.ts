// What an operator chooses for an Azure installation's foundation, each value in its one checked form. The template
// (`template.ts`) is rendered from this alone. The subscription and the resource group are not choices of the
// template: it is deployed into one, and its outputs name both.

import { REGISTRY } from '../azure/acr'
import { IDENTITY_NAME, isNetworkAddress, LOCATION, NETWORK_NAME } from '../azure/placement'

export const AZURE_DEFAULT_VIRTUAL_NETWORK = 'fabrika'
export const AZURE_DEFAULT_ADDRESS_SPACE = '10.80.0.0/16'
export const AZURE_DEFAULT_CONTROL_IDENTITY = 'fabrika-control'

/** An IPv4 range of /16 to /22 on a network address: room for 32 to 2048 namespaces of a /27 each. */
const ADDRESS_SPACE = /^(?:\d{1,3}\.){3}\d{1,3}\/(?:1[6-9]|2[0-2])$/

export interface AzureInstallationModel {
	readonly location: string
	/** The registry's name, unique in Azure: 5 to 50 lowercase letters and digits. */
	readonly registry: string
	readonly virtualNetwork: string
	/** The virtual network's address range. Every namespace's subnet is a prefix inside it. */
	readonly addressSpace: string
	/** The user-assigned identity Control acts as. */
	readonly controlIdentity: string
}

export type AzureInstallationChoices = Pick<AzureInstallationModel, 'location' | 'registry'> & {
	readonly virtualNetwork?: string
	readonly addressSpace?: string
	readonly controlIdentity?: string
}

/** Whether `range` is an IPv4 range of the accepted sizes whose address has no bit set below its prefix. */
const isAddressSpace = (range: string): boolean => ADDRESS_SPACE.test(range) && isNetworkAddress(range)

/** The model of `choices` with the defaults filled in, or an error that names the choice, never its value. */
export function azureInstallationModel(choices: AzureInstallationChoices): AzureInstallationModel {
	const model: AzureInstallationModel = {
		location: choices.location,
		registry: choices.registry,
		virtualNetwork: choices.virtualNetwork ?? AZURE_DEFAULT_VIRTUAL_NETWORK,
		addressSpace: choices.addressSpace ?? AZURE_DEFAULT_ADDRESS_SPACE,
		controlIdentity: choices.controlIdentity ?? AZURE_DEFAULT_CONTROL_IDENTITY,
	}
	const refuse = (what: string): never => {
		throw new Error(`azure installation: ${what}`)
	}
	if (!LOCATION.test(model.location)) refuse('the location is not a name such as germanywestcentral')
	if (!REGISTRY.test(model.registry)) refuse('the registry is not 5 to 50 lowercase letters and digits')
	if (!NETWORK_NAME.test(model.virtualNetwork)) refuse('the virtual network is not a name')
	if (!isAddressSpace(model.addressSpace)) refuse('the address space is not an IPv4 range of /16 to /22 on its network address')
	if (!IDENTITY_NAME.test(model.controlIdentity)) refuse("Control's identity is not a name")
	return model
}
