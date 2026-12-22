// `fabrika platform install --provider=azure` and `upgrade`: `apply.ts` with the operator's own credentials, the release
// they checked out and one question before anything changes.
//
// - **A token of each resource first**, before a check is made or a question asked: in a workflow the Azure CLI may not
//   get another resource's token later (`operator-tokens.ts`).
// - **One question**, once every check has passed: `--yes` answers it for a run nobody watches. An upgrade's shows what
//   its record says, because its operator named none of it.
//
// UNVERIFIED: the whole run against a subscription.

import type { Confirmations } from '@fabrika/installation-init'
import { ARM_TOKEN_RESOURCE, type AzureTokenSource } from '@fabrika/platform-node/azure-identity'
import { acrClient } from '../azure/acr'
import { blobBlockWriter } from '../azure/blob-upload'
import { containerAppsClient } from '../azure/container-apps'
import { deploymentsClient } from '../azure/deployments'
import { keyVaultClient, VAULT_TOKEN_RESOURCE } from '../azure/key-vault'
import { platformEdgeClient } from '../azure/platform-edge'
import { lookupHostRecord } from '../host-records'
import { type AzureRegistration, registerAzureAppsAfterRun } from './admin'
import { applyAzurePlatform, type AzurePlatformApplyInput } from './apply'
import type { AzureCoordinates } from './coordinates'
import { azureReleaseArchive, buildAzurePlatformImages } from './images-build'
import { azureOperatorTokens, type AzureOperatorTokenSource } from './operator-tokens'
import type { AzurePlatformOptions } from './options'
import type { AzureRelease } from './release'

export type AzurePlatformClients = Pick<
	AzurePlatformApplyInput,
	'deployments' | 'containerApps' | 'edge' | 'vault' | 'lookup' | 'images' | 'now' | 'sleep'
>

/** Takes a token of each resource the run needs, so a sign-in that lacks one stops the run at its start. */
export async function azureSignedInTokens(
	tokensFor: AzureOperatorTokenSource,
): Promise<{ readonly arm: AzureTokenSource; readonly vault: AzureTokenSource }> {
	const tokens = { arm: tokensFor(ARM_TOKEN_RESOURCE), vault: tokensFor(VAULT_TOKEN_RESOURCE) }
	await tokens.arm.token()
	await tokens.vault.token()
	return tokens
}

/** Everything `applyAzurePlatform` calls, over the operator's tokens. */
export function azurePlatformClients(
	coordinates: AzureCoordinates,
	release: AzureRelease,
	tokens: Awaited<ReturnType<typeof azureSignedInTokens>>,
	log: (line: string) => void,
): AzurePlatformClients {
	const arm = { tokens: tokens.arm }
	const { subscriptionId } = coordinates
	const platform = { subscriptionId, resourceGroup: coordinates.platformResourceGroup }
	// The registry is the applications' group's: Control builds in it too.
	const registry = acrClient(arm, { subscriptionId, resourceGroup: coordinates.resourceGroup }, coordinates.registry)
	return {
		deployments: deploymentsClient(arm, platform),
		containerApps: containerAppsClient(arm, platform),
		edge: platformEdgeClient(arm, platform),
		vault: (name) => keyVaultClient({ tokens: tokens.vault }, name),
		lookup: lookupHostRecord,
		images: (input) =>
			buildAzurePlatformImages({
				...input,
				release,
				archive: azureReleaseArchive(release.directory),
				registry,
				writer: (url) => blobBlockWriter(url),
				log,
			}),
	}
}

export interface AzurePlatformRun {
	readonly options: AzurePlatformOptions
	readonly coordinates: AzureCoordinates
	readonly release: AzureRelease
	readonly confirmations: Confirmations
	readonly log: (line: string) => void
	/** `azureOperatorTokens` but in a test. */
	readonly tokensFor?: AzureOperatorTokenSource
	/** `azurePlatformClients` but in a test. */
	readonly clients?: typeof azurePlatformClients
	/** `registerPlatformApp` but in a test. */
	readonly register?: AzureRegistration['register']
}

/** Installs or upgrades the platform. `false` when the operator said no: nothing was changed. */
export async function runAzurePlatform(run: AzurePlatformRun): Promise<boolean> {
	const { options: { operation, baseImage }, coordinates, release, log } = run
	const { subscriptionId, resourceGroup, platformResourceGroup } = coordinates
	const tokensFor = run.tokensFor ?? ((resource: string) => azureOperatorTokens({ subscriptionId, resource }))
	const clients = (run.clients ?? azurePlatformClients)(coordinates, release, await azureSignedInTokens(tokensFor), log)
	const applied = await applyAzurePlatform({
		...clients,
		coordinates,
		operation,
		baseImage,
		commitSha: release.commitSha,
		log,
		approve: ({ environment, hosts, mcp }) => {
			log(`azure: ${operation.kind} in subscription ${subscriptionId}, resource groups ${platformResourceGroup} and ${resourceGroup}`)
			log(
				release.tag === undefined
					? `azure: warning: the checkout is at ${release.commitSha}, which has no release's tag: is it the release you mean?`
					: `azure: release ${release.tag} (${release.commitSha})`,
			)
			log(`azure: hosts ${hosts.iam}, ${hosts.control}, ${hosts.operations}; environment ${environment}; MCP authoring ${mcp ? 'on' : 'off'}`)
			return run.confirmations.confirm(
				operation.kind === 'install'
					? "Write the platform's secrets, build its images and deploy its database setup, services and proxy?"
					: 'Apply this release to the installation: its images, database setup, services and proxy?',
			)
		},
	})
	if (!applied) {
		log('azure: nothing was changed')
		return false
	}
	// Once the services that read the two vocabularies serve: a release may have changed either.
	await registerAzureAppsAfterRun({ coordinates, vault: clients.vault, log, ...(run.register === undefined ? {} : { register: run.register }) })
	if (operation.kind === 'install') log('azure: next, `platform admin --provider=azure` admits the first administrator')
	return true
}
