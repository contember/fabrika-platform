// The installation's record on Azure: the choices an install made, kept in the setup's vault beside the passwords, so an
// upgrade takes them from the installation and not from the operator again.
//
// - **What it holds**: the environment's name, the three hosts, whether MCP authoring is on, and what the bring-up
//   chose for each service (how people sign in, the outbound mail). A template carries a service's whole environment,
//   so a run that did not know those variables would take them away.
// - **No credential.** A sensitive choice is in the vault of the service that reads it and here by its name alone. The
//   setup's identity can read the record, as everything in its vault.
// - **Written last**, once every vault holds what the services read (`platform-secrets.ts`): the record is there exactly
//   when the installation's secrets were all written once, and from then on no run makes a lost one anew.
// - **An operator changes a choice here**: a new version of the record, or of a credential in its service's vault, is
//   what the next upgrade deploys. A variable changed on the container app itself is overwritten by it.

import type { PlatformHosts, PlatformService } from '@fabrika/installation-init'
import { z } from 'zod'
import type { KeyVaultClient } from '../azure/key-vault'

/** The record's secret in the setup's vault. No job or service names it. */
export const AZURE_RECORD_SECRET = 'installation-record'

/** What the bring-up chose for one service. */
export interface AzureBringUpVariables {
	/** The variables that are no credential, with their values. */
	readonly values: Readonly<Record<string, string>>
	/** The variables whose value is in the service's vault. */
	readonly secrets: readonly string[]
}

export interface AzureInstallationRecord {
	/** The installation's environment name (`ENVIRONMENT`). */
	readonly environment: string
	readonly hosts: PlatformHosts
	/** Whether MCP authoring is on. */
	readonly mcp: boolean
	readonly bringUp: Readonly<Record<PlatformService, AzureBringUpVariables>>
}

const VARIABLE = z.string().regex(/^[A-Z][A-Z0-9_]{0,99}$/)
const bringUpSchema = z.strictObject({ values: z.record(VARIABLE, z.string()), secrets: z.array(VARIABLE) })
// Strict: a run writes the record back, and would drop a choice of a later release that it did not know.
const recordSchema = z.strictObject({
	version: z.literal(1),
	environment: z.string().min(1),
	hosts: z.strictObject({ iam: z.string(), control: z.string(), operations: z.string() }),
	mcp: z.boolean(),
	bringUp: z.object({ iam: bringUpSchema, control: bringUpSchema, operations: bringUpSchema, proxy: bringUpSchema }),
})

export const encodeAzureRecord = (record: AzureInstallationRecord): string => JSON.stringify({ version: 1, ...record })

/** The record of `text`, or an error that names the secret and never what it holds. */
export function parseAzureRecord(text: string): AzureInstallationRecord {
	let document: unknown
	try {
		document = JSON.parse(text)
	} catch {
		document = undefined
	}
	const parsed = recordSchema.safeParse(document)
	if (!parsed.success) throw new Error(`azure: ${AZURE_RECORD_SECRET} in the setup's vault is not an installation record this release reads`)
	const { version: _, ...record } = parsed.data
	return record
}

/** The installation's record, or `null` when no install has written its secrets to the end. */
export async function readAzureRecord(setupVault: Pick<KeyVaultClient, 'readSecret'>, signal?: AbortSignal): Promise<AzureInstallationRecord | null> {
	const held = await setupVault.readSecret(AZURE_RECORD_SECRET, signal)
	return held === null ? null : parseAzureRecord(held.value)
}
