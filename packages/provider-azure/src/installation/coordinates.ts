// The coordinates of an Azure installation's foundation (ADR-0092 §3): where its subscription, its two groups, its
// registry, its network and Control's identity are. Both ways of applying the foundation answer the same envelope under one output,
// `fabrika_coordinates`: the Resource Manager template `plan` prints (`template.ts`), and the OpenTofu module in
// `tofu/installation/`. So an operator who applies it with their own OpenTofu hands fabrika exactly what a template
// deployment does. The envelope holds names and ids, never a credential: Control holds no key on Azure, and a client id
// names an identity, it signs nothing.
//
// What reads it: `platform install` and `upgrade` (`--coordinates`), which give Control's container the
// `FABRIKA_AZURE_*` variables of `azureControlVariables`.

import { z } from 'zod'
import { REGISTRY } from '../azure/acr'
import { RESOURCE_GROUP, SUBSCRIPTION_ID } from '../azure/arm'
import { IDENTITY_NAME, LOCATION, NETWORK_NAME } from '../azure/placement'
import { DATABASE_SERVER, KEY_VAULT_PREFIX, STORAGE_ACCOUNT } from './model'

export const AZURE_COORDINATES_VERSION = 1
/** The output both the template and the OpenTofu module answer (ADR-0092 §3). */
export const AZURE_COORDINATES_OUTPUT = 'fabrika_coordinates'

export interface AzureCoordinates {
	readonly subscriptionId: string
	/** The applications' group, which Control acts in (`model.ts`). */
	readonly resourceGroup: string
	/** The platform's group, which holds Control's identity. */
	readonly platformResourceGroup: string
	readonly location: string
	readonly registry: string
	readonly virtualNetwork: string
	/** The platform's PostgreSQL server, in the platform's group. Its administrator's password is never here. */
	readonly databaseServer: string
	/** The platform's storage account, in the platform's group. It takes no key. */
	readonly storageAccount: string
	/** The storage account of the applications' files, in the applications' group. It takes no key either. */
	readonly filesAccount: string
	/** What the platform's key vaults are named after (`platformVaultName`), in the platform's group. No value of theirs is ever here. */
	readonly keyVaultPrefix: string
	/**
	 * Control's user-assigned identity, in the platform's group: its client id, which Control's token requests name, and
	 * its resource id.
	 */
	readonly control: { readonly clientId: string; readonly identityId: string }
}

/** A client id has the form of a subscription id: a lowercase UUID, as Azure answers both. */
const CLIENT_ID = SUBSCRIPTION_ID

const envelopeSchema = z.object({
	provider: z.literal('azure'),
	version: z.literal(AZURE_COORDINATES_VERSION),
	payload: z.object({
		subscriptionId: z.string().regex(SUBSCRIPTION_ID),
		resourceGroup: z.string().regex(RESOURCE_GROUP),
		platformResourceGroup: z.string().regex(RESOURCE_GROUP),
		location: z.string().regex(LOCATION),
		registry: z.string().regex(REGISTRY),
		virtualNetwork: z.string().regex(NETWORK_NAME),
		databaseServer: z.string().regex(DATABASE_SERVER),
		storageAccount: z.string().regex(STORAGE_ACCOUNT),
		filesAccount: z.string().regex(STORAGE_ACCOUNT),
		keyVaultPrefix: z.string().regex(KEY_VAULT_PREFIX),
		control: z.object({ clientId: z.string().regex(CLIENT_ID), identityId: z.string().max(512) }).strict(),
	}).strict(),
}).strict()

/** The fields a refused envelope fails on, never their values: the coordinates came from outside fabrika. */
function refusedFields(error: z.ZodError): string {
	return [...new Set(error.issues.map((issue) => issue.path.join('.') || '(the envelope)'))].join(', ')
}

/**
 * Reads a coordinates envelope strictly: another provider, another version, a missing or an extra field fails, and so
 * do two groups of one name and an identity of another subscription than the payload's or another group than its
 * platform's. Resource Manager compares a group's name without regard to case; so does this.
 */
export function parseAzureCoordinates(value: unknown): AzureCoordinates {
	const parsed = envelopeSchema.safeParse(value)
	if (!parsed.success) throw new Error(`azure: the coordinates are refused at ${refusedFields(parsed.error)}`)
	const payload = parsed.data.payload
	if (payload.platformResourceGroup.toLowerCase() === payload.resourceGroup.toLowerCase()) {
		throw new Error("azure: the coordinates are refused at payload.platformResourceGroup: it is the applications' group")
	}
	const identity = /^\/subscriptions\/([^/]+)\/resourceGroups\/([^/]+)\/providers\/Microsoft\.ManagedIdentity\/userAssignedIdentities\/([^/]+)$/i
		.exec(payload.control.identityId)
	const [, subscription, group, name] = identity ?? []
	if (
		subscription === undefined || group === undefined || name === undefined || subscription.toLowerCase() !== payload.subscriptionId
		|| group.toLowerCase() !== payload.platformResourceGroup.toLowerCase() || !IDENTITY_NAME.test(name)
	) {
		throw new Error("azure: the coordinates are refused at payload.control.identityId: not a user-assigned identity of the platform's group")
	}
	return payload
}

/**
 * One output as either tool prints it: `tofu output -json` (`{ sensitive, type, value }`) or the outputs of
 * `az deployment sub show --query properties.outputs` (`{ type, value }`). A field a later tool adds is ignored.
 */
const printedOutputSchema = z.object({ sensitive: z.boolean().optional(), type: z.unknown(), value: z.unknown() })

/**
 * The coordinates in what the tool printed: the `fabrika_coordinates` output alone, the others ignored. A sensitive
 * output is refused, because `tofu output -json` prints its value in clear and coordinates never carry a secret.
 */
export function readAzureCoordinates(printed: string): AzureCoordinates {
	let document: unknown
	try {
		document = JSON.parse(printed)
	} catch {
		throw new Error('azure: the outputs are not JSON')
	}
	if (typeof document !== 'object' || document === null || Array.isArray(document) || !Object.hasOwn(document, AZURE_COORDINATES_OUTPUT)) {
		throw new Error(`azure: the outputs have no ${AZURE_COORDINATES_OUTPUT}`)
	}
	const output = printedOutputSchema.safeParse(Reflect.get(document, AZURE_COORDINATES_OUTPUT))
	if (!output.success) throw new Error(`azure: the ${AZURE_COORDINATES_OUTPUT} output is not one a deployment or tofu printed`)
	if (output.data.sensitive === true) {
		throw new Error(`azure: the ${AZURE_COORDINATES_OUTPUT} output is sensitive; coordinates hold no secret, so mark it not sensitive`)
	}
	return parseAzureCoordinates(output.data.value)
}

/** The variables of Control's container that the coordinates name (`packages/control/src/azure/provider.ts`). */
export function azureControlVariables(coordinates: AzureCoordinates): Readonly<Record<string, string>> {
	return {
		FABRIKA_AZURE_CLIENT_ID: coordinates.control.clientId,
		FABRIKA_AZURE_SUBSCRIPTION_ID: coordinates.subscriptionId,
		FABRIKA_AZURE_RESOURCE_GROUP: coordinates.resourceGroup,
		FABRIKA_AZURE_LOCATION: coordinates.location,
		FABRIKA_AZURE_REGISTRY: coordinates.registry,
		FABRIKA_AZURE_VIRTUAL_NETWORK: coordinates.virtualNetwork,
		FABRIKA_AZURE_FILES_ACCOUNT: coordinates.filesAccount,
	}
}
