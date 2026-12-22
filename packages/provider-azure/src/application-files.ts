// What the deploy of an application with files takes of the installation's account for them (`installation/template.ts`).
//
// An environment has a container of its own and an identity of its own, whose one right is on that container. Its app
// alone is given that identity: the migration job is not, and the identity the image is pulled with stays out of every
// container. Both are made by the deploy, before the build, so Azure has the build's minutes to apply a new right.
//
// A deploy never deletes a container or takes a right back: an application that dropped its files keeps them.

import type { ContractArtifact } from '@fabrika/auth-core'
import type { BlobContainersClient } from './azure/blob-containers'
import type { PlacementClient } from './azure/placement'
import type { AzureAppTarget } from './codecs'
import type { AzureEnvironmentResources } from './resources'

type FileContract = Pick<ContractArtifact, 'files' | 'fileKinds'>

const declared = ({ files, fileKinds }: FileContract) => [...Object.values(files), ...Object.values(fileKinds ?? {})]

/** Whether a contract stores files. */
export const contractHasFiles = (contract: FileContract): boolean => declared(contract).length > 0

/** Whether any of its files waits for a clean malware scan. */
export const contractScansFiles = (contract: FileContract): boolean => declared(contract).some(({ scan }) => scan === true)

export interface AzureFilesInput {
	readonly installation: Pick<AzureAppTarget, 'location'>
	/** The account of the applications' files, by name. */
	readonly filesAccount: string
	readonly resources: Pick<AzureEnvironmentResources, 'filesContainer' | 'filesIdentity'>
	readonly clients: {
		readonly identities: Pick<PlacementClient, 'putIdentity'>
		readonly containers: BlobContainersClient
	}
	readonly signal: AbortSignal
}

/** The storage's variables of the app, by whether each is written as a secret (`isManagedCredential`). */
export interface AzureFilesValues {
	readonly plain: Readonly<Record<string, string>>
	readonly secret: Readonly<Record<string, string>>
}

/** Makes the environment's container and identity, or finds them, and answers what its app opens its files with. */
export async function prepareAzureFiles({ clients, filesAccount, installation, resources, signal }: AzureFilesInput): Promise<AzureFilesValues> {
	await clients.containers.putContainer(filesAccount, resources.filesContainer, signal)
	const identity = await clients.identities.putIdentity(resources.filesIdentity, installation.location, signal)
	await clients.containers.putContainerAccess(filesAccount, resources.filesContainer, identity.principalId, signal)
	return {
		plain: { FABRIKA_APP_STORAGE_CREDENTIALS: 'managed-identity', FABRIKA_APP_STORAGE_CLIENT_ID: identity.clientId },
		// No secrets, but framework names not known to be public are written as such.
		secret: {
			FABRIKA_APP_STORAGE_ENDPOINT: `https://${filesAccount}.blob.core.windows.net`,
			FABRIKA_APP_STORAGE_BUCKET: resources.filesContainer,
		},
	}
}
