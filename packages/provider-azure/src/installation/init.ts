// `fabrika platform init --provider=azure`: the operator's sidecar repository for an installation that already exists, and
// the identity its workflow signs in as. Run with the operator's own sign-in after `install`; run again it refreshes the
// workflow and the identity's rights.
//
// The order, and that each step that leaves this machine is confirmed first, is `installation-init`'s (`runSidecarInit`):
// the repository, the deployer (`deployer.ts`), the GitHub Environment's variables, and the first run. Before any of
// them the operator is signed in and the setup's vault holds the installation's record, which names the Environment.
//
// The operator needs the right to make roles and assign them in both groups (`Owner`, or `User Access Administrator`
// beside `Contributor`), as they did for the foundation.
//
// UNVERIFIED: the whole run against a subscription and GitHub, and that the tokens the workflow's upgrade takes at its
// start outlive it: the sign-in behind them is one GitHub token, which is no longer valid when a later one is needed.

import {
	assertPinnedTag,
	CHECKOUT_FLAG,
	type CommandEnv,
	GITHUB_REPOSITORY,
	githubJobSubject,
	readFlag,
	requiredSetting,
	runSidecarInit,
	setting,
	sidecarCheckoutDir,
	type SidecarInit,
	UNATTENDED_FLAG,
} from '@fabrika/installation-init'
import { type DeploymentsClient, deploymentsClient } from '../azure/deployments'
import { type KeyVaultClient, keyVaultClient } from '../azure/key-vault'
import { AZURE_DEPLOYMENT_TIMEOUT_MS } from './apply'
import type { AzureCoordinates } from './coordinates'
import { AZURE_DEPLOYER_DEPLOYMENT, type AzureDeployerSignIn, azureDeployerTemplate, readAzureDeployer } from './deployer'
import { azureOperatorTokens, type AzureOperatorTokenSource } from './operator-tokens'
import { AZURE_BASE_IMAGE_OPTION, AZURE_COORDINATES_OPTION, checkAzureArguments, checkAzureBaseImage } from './options'
import { azureNoRecord } from './platform-secrets'
import { platformVaultName } from './platform-vaults'
import { readAzureRecord } from './record'
import { azureCheckedOutTag } from './release'
import { azureSignedInTokens } from './run'
import { AZURE_SIDECAR_FILES, materializeAzureSidecar } from './sidecar'

const REPO = ['--repo', 'FABRIKA_AZURE_SIDECAR_REPO'] as const
const TAG = ['--tag', 'FABRIKA_PLATFORM_TAG'] as const

export interface AzureInitOptions {
	/** The file that holds the foundation's outputs (`readAzureCoordinates`). */
	readonly coordinatesFile: string
	/** The sidecar repository, `<owner>/<name>`. */
	readonly repo: string
	/** Its local checkout: `--checkout`, or `fabrika-azure-<name>` in the working directory. */
	readonly checkoutDir: string
	/** The published fabrika tag the sidecar pins in `fabrika.ref`. */
	readonly fabrikaRef: string
	/** The Bun image applications build from, by digest, which every upgrade the workflow runs names. */
	readonly baseImage: string
	readonly unattended: boolean
}

/** `init`'s arguments: every value as `--flag=value` or from its variable, `--yes` bare, nothing else. */
export function parseAzureInitArgs(argv: readonly string[], env: CommandEnv, cwd: string = process.cwd()): AzureInitOptions {
	checkAzureArguments(argv, [AZURE_COORDINATES_OPTION[0], AZURE_BASE_IMAGE_OPTION[0], REPO[0], TAG[0], CHECKOUT_FLAG])
	const required = ([flag, variable]: readonly [string, string]): string => requiredSetting(setting(argv, env, flag, variable), flag, variable)
	const repo = required(REPO)
	if (!GITHUB_REPOSITORY.test(repo)) throw new Error(`${REPO[0]} is not <owner>/<name>`)
	return {
		coordinatesFile: required(AZURE_COORDINATES_OPTION),
		repo,
		checkoutDir: sidecarCheckoutDir(readFlag(argv, CHECKOUT_FLAG), `fabrika-azure-${repo.split('/')[1] ?? repo}`, cwd),
		fabrikaRef: assertPinnedTag(required(TAG)),
		baseImage: checkAzureBaseImage(required(AZURE_BASE_IMAGE_OPTION)),
		unattended: argv.includes(UNATTENDED_FLAG),
	}
}

/** What `init` calls in Azure. */
export interface AzureInitClients {
	readonly setupVault: Pick<KeyVaultClient, 'readSecret'>
	readonly deployments: DeploymentsClient
	readonly deployer: () => Promise<AzureDeployerSignIn | null>
}

export interface AzureInitRun extends Pick<SidecarInit, 'github' | 'confirmations' | 'action' | 'log'> {
	readonly options: AzureInitOptions
	readonly coordinates: AzureCoordinates
	/** `azureOperatorTokens` but in a test. */
	readonly tokensFor?: AzureOperatorTokenSource
	/** `azureInitClients` but in a test. */
	readonly clients?: typeof azureInitClients
	/** `azureCheckedOutTag` but in a test. */
	readonly checkedOutTag?: () => Promise<string | undefined>
}

export function azureInitClients(coordinates: AzureCoordinates, tokens: Awaited<ReturnType<typeof azureSignedInTokens>>): AzureInitClients {
	const arm = { tokens: tokens.arm }
	const platform = { subscriptionId: coordinates.subscriptionId, resourceGroup: coordinates.platformResourceGroup }
	return {
		setupVault: keyVaultClient({ tokens: tokens.vault }, platformVaultName(coordinates.keyVaultPrefix, 'setup')),
		deployments: deploymentsClient(arm, platform),
		deployer: () => readAzureDeployer(arm, platform),
	}
}

/** Makes or refreshes the sidecar. `null` when the operator declined a step, which stops every later one. */
export async function runAzureInit(run: AzureInitRun): Promise<{ readonly triggered: boolean } | null> {
	const { options: { repo, fabrikaRef, baseImage, checkoutDir }, coordinates, log } = run
	const { subscriptionId, platformResourceGroup, resourceGroup } = coordinates
	const tokensFor = run.tokensFor ?? ((resource: string) => azureOperatorTokens({ subscriptionId, resource }))
	const clients = (run.clients ?? azureInitClients)(coordinates, await azureSignedInTokens(tokensFor))
	const record = await readAzureRecord(clients.setupVault)
	if (record === null) throw new Error(azureNoRecord(coordinates.keyVaultPrefix))
	const { environment } = record
	log(`azure: the sidecar ${repo} for the installation in subscription ${subscriptionId}, resource group ${platformResourceGroup}`)
	log(`azure: its GitHub Environment is ${environment}, and it pins ${fabrikaRef}`)
	// Said and not refused: the operator may pin another release on purpose, and a mistyped older one is rolled back to.
	const tag = await (run.checkedOutTag ?? azureCheckedOutTag)()
	if (tag !== fabrikaRef) {
		log(`azure: WARNING: this checkout is at ${tag ?? 'no release tag'}, not ${fabrikaRef}: the first run brings the installation to ${fabrikaRef}`)
	}
	const result = await runSidecarInit({
		provider: 'azure',
		repo,
		checkoutDir,
		fabrikaRef,
		environment,
		files: AZURE_SIDECAR_FILES,
		materialize: (dir) => materializeAzureSidecar(dir, { repo, coordinates, environment, fabrikaRef }),
		trust: {
			question:
				`Customize ${repo}'s OIDC subject to its ids, and deploy the identity its ${environment} Environment signs in as, with its rights in ${platformResourceGroup} and ${resourceGroup}?`,
			declined: 'no identity was made',
			async apply(ids) {
				await clients.deployments.deploy({
					name: AZURE_DEPLOYER_DEPLOYMENT,
					template: azureDeployerTemplate(coordinates, githubJobSubject(ids, environment)),
					timeoutMs: AZURE_DEPLOYMENT_TIMEOUT_MS,
				})
				const deployer = await clients.deployer()
				if (deployer === null) throw new Error("azure: the deployer's identity is gone after its deployment")
				log(`azure: the deployer lets in ${repo}'s workflow in its ${environment} Environment alone`)
				return {
					FABRIKA_AZURE_DEPLOYER_CLIENT_ID: deployer.clientId,
					FABRIKA_AZURE_TENANT_ID: deployer.tenantId,
					FABRIKA_AZURE_SUBSCRIPTION_ID: subscriptionId,
					FABRIKA_AZURE_BASE_IMAGE: baseImage,
				}
			},
		},
		reviewer: {
			before: [
				"The workflow writes the platform's services and their secrets, so whoever runs it can act as any of them. Add yourself as a",
				`required reviewer of the ${environment} Environment, so no run signs in before a person approves it:`,
			],
			after: [
				'Azure may need some ten minutes to know the new identity and its rights. If the first run is refused before then (`AADSTS70021`,',
				'`AuthorizationFailed`), wait and run the workflow again.',
			],
		},
		github: run.github,
		confirmations: run.confirmations,
		action: run.action,
		log,
	})
	if (result !== null) log('azure: from now on, bump fabrika.ref to a newer tag and push to upgrade')
	return result
}
