// The Azure installation's composition: Control's process in a container app authorizes every Resource Manager call
// with a token of its user-assigned managed identity, read from the container's identity endpoint, and reads an
// application's repository through the unbound GitHub source, because the Azure provider renders the build from the
// contract and binds no root file. No installation runs this yet: Control's container app is rendered
// (`provider-azure`'s `installation/platform-services.ts`), and no command deploys it.
//
// Variables:
// - `IDENTITY_ENDPOINT` and `IDENTITY_HEADER`: set by Container Apps in every container of an app with an identity.
// - `FABRIKA_AZURE_CLIENT_ID`: the client id of Control's user-assigned identity. Required: a container app may hold
//   more than one identity, and the one Control acts as is never left to the platform's choice.
// - `FABRIKA_AZURE_BASE_IMAGE`: the Bun image an application's build starts from, pinned by digest.
// - `FABRIKA_AZURE_SUBSCRIPTION_ID`, `FABRIKA_AZURE_RESOURCE_GROUP`, `FABRIKA_AZURE_LOCATION` and
//   `FABRIKA_AZURE_REGISTRY`: the installation's coordinates, every environment's target. They are Control's
//   configuration, never a registrant's, because each aims Control's authorized calls.
// - `FABRIKA_AZURE_VIRTUAL_NETWORK`: the installation's virtual network, by name, in the same resource group. Every
//   namespace's subnet is made in it.
// - `FABRIKA_AZURE_FILES_ACCOUNT`: the storage account of the applications' files, by name, in the same resource group.
// - `FABRIKA_AZURE_PROXY_REPOSITORY` (an HTTPS GitHub URL) and `FABRIKA_AZURE_PROXY_COMMIT_SHA` (a full commit): the
//   public platform repository and the release's commit, which a new namespace's proxy is pinned to (ADR-0045).
// - `FABRIKA_AZURE_PROXY_IAM_URL` and `FABRIKA_AZURE_PROXY_IAM_KEY`: IAM's public origin, which every namespace's proxy
//   asks, and the key IAM knows a proxy by (a credential).
// - `FABRIKA_AZURE_DATABASE_KEY`: what the passwords of the namespaces' database servers are derived from (a credential,
//   64 hexadecimal digits). It never changes while a server lives.

import { ARM_TOKEN_RESOURCE, managedIdentityTokens } from '@fabrika/platform-node/azure-identity'
import { type AzureSourcePort, azureSourceRepository, createAzureControlProvider } from '@fabrika/provider-azure'
import type { ControlProvider } from '@fabrika/provider-contract'
import type { BunProviderComposition, GitHubSourceSeams } from '../bun/runtime'
import type { Env } from '../env'
import { gitHubAppClientFactory, vaultGitHubCredentials } from '../github/connections/credentials'
import { createUnboundGitHubSource } from '../github/source'
import type { CommitSource } from '../github/source/commit-files'
import { AZURE_MAIL_REMEDY } from '../mail-transport'

const required = (source: Record<string, string | undefined>, name: string): string => {
	const value = source[name]
	if (value === undefined || value.trim() === '') throw new Error(`${name} is required by the Azure provider`)
	return value.trim()
}

/**
 * Control's in-process source over the vault's GitHub keys. A source upload goes to the provider's block writer only,
 * so no URL is a destination.
 */
export function azureGitHubSources(env: Env, seams: GitHubSourceSeams = {}): { readonly port: AzureSourcePort; readonly commits: CommitSource } {
	const source = createUnboundGitHubSource({
		credentials: vaultGitHubCredentials(env, { createClient: gitHubAppClientFactory(seams.githubAppFetch) }),
		isUploadDestination: () => false,
		...(seams.metadataFetch === undefined ? {} : { metadataFetch: seams.metadataFetch }),
		...(seams.downloadFetch === undefined ? {} : { downloadFetch: seams.downloadFetch }),
	})
	return { port: { resolve: (input) => source.resolve(input), upload: (input) => source.upload(input) }, commits: source.commits }
}

/** Compose the only provider available in the Azure installation's process. */
export function azureControlProvider(source: Record<string, string | undefined>, sourcePort: AzureSourcePort): ControlProvider {
	// Read here, not at the first call, so a container without an identity fails at start and names what is missing.
	required(source, 'IDENTITY_ENDPOINT')
	required(source, 'IDENTITY_HEADER')
	const { owner, name } = azureSourceRepository(required(source, 'FABRIKA_AZURE_PROXY_REPOSITORY'))
	return createAzureControlProvider({
		tokens: managedIdentityTokens({
			resource: ARM_TOKEN_RESOURCE,
			clientId: required(source, 'FABRIKA_AZURE_CLIENT_ID'),
			environment: source,
		}),
		baseImage: required(source, 'FABRIKA_AZURE_BASE_IMAGE'),
		installation: {
			subscriptionId: required(source, 'FABRIKA_AZURE_SUBSCRIPTION_ID'),
			resourceGroup: required(source, 'FABRIKA_AZURE_RESOURCE_GROUP'),
			location: required(source, 'FABRIKA_AZURE_LOCATION'),
			registry: required(source, 'FABRIKA_AZURE_REGISTRY'),
		},
		virtualNetwork: required(source, 'FABRIKA_AZURE_VIRTUAL_NETWORK'),
		proxySource: { repository: `${owner}/${name}`, commitSha: required(source, 'FABRIKA_AZURE_PROXY_COMMIT_SHA') },
		proxyIam: { issuer: required(source, 'FABRIKA_AZURE_PROXY_IAM_URL'), key: required(source, 'FABRIKA_AZURE_PROXY_IAM_KEY') },
		databaseKey: required(source, 'FABRIKA_AZURE_DATABASE_KEY'),
		filesAccount: required(source, 'FABRIKA_AZURE_FILES_ACCOUNT'),
		source: sourcePort,
	})
}

/** The Azure installation's provider, over the in-process GitHub source, for the Bun host. */
export const azureComposition: BunProviderComposition = {
	mailRemedy: AZURE_MAIL_REMEDY,
	compose: (env, source, seams) => {
		const github = azureGitHubSources(env, seams)
		return { provider: azureControlProvider(source, github.port), commits: github.commits }
	},
}
