// What an application with files is given: a bucket of its own for each environment, and a Kubernetes service account of
// its own whose one right in Google Cloud is on that bucket. The server's pods alone run as it: the migration runs as the
// namespace's default account, which has no right. No key exists; the framework's store asks the pod's metadata server
// for a short-lived token (`GoogleBlobStore`).
//
// Both the bucket and the right are made before the build, so Google has the build's minutes to apply the right. The
// right names the account before the deploy makes it, which Google takes.
//
// A deploy never deletes a bucket or takes a right back: an application that dropped its files keeps them.

import type { ContractArtifact } from '@fabrika/auth-core'
import type { GcpAppTarget } from './codecs'
import type { StorageBucketsClient } from './google/storage-buckets'
import { gcpFilesBucket, gcpHostLabels } from './resources'

type FileContract = Pick<ContractArtifact, 'files' | 'fileKinds'>

const declared = ({ files, fileKinds }: FileContract) => [...Object.values(files), ...Object.values(fileKinds ?? {})]

/** Whether a contract stores files. */
export const contractHasFiles = (contract: FileContract): boolean => declared(contract).length > 0

/** Whether any of its files waits for a clean malware scan. */
export const contractScansFiles = (contract: FileContract): boolean => declared(contract).some(({ scan }) => scan === true)

/** The role that writes, reads and deletes the objects of the bucket it is granted on (`tofu/installation/access.tf`). */
const OBJECTS_ROLE = 'fabrikaObjects'

export interface GcpFilesInput {
	readonly installation: Pick<GcpAppTarget, 'projectId' | 'region'>
	readonly namespace: { readonly id: string; readonly env: string }
	readonly appId: string
	readonly env: string
	/** The service account of the server's pods, by its Kubernetes namespace and name. */
	readonly account: { readonly namespace: string; readonly name: string }
	readonly buckets: StorageBucketsClient
	readonly signal: AbortSignal
}

/** The storage's variables of the server, by whether each is written as a secret (`isManagedCredential`). */
export interface GcpFilesValues {
	readonly plain: Readonly<Record<string, string>>
	readonly secret: Readonly<Record<string, string>>
}

/** Makes the environment's bucket, or finds it, opens it to the server's account alone, and answers the server's variables. */
export async function prepareGcpFiles(input: GcpFilesInput): Promise<GcpFilesValues> {
	const { account, appId, buckets, env, namespace, signal } = input
	const { projectId, region } = input.installation
	const bucket = gcpFilesBucket(projectId, namespace, appId, env)
	const labels = { ...gcpHostLabels(namespace.id, namespace.env), 'fabrika-app': appId, 'fabrika-app-environment': env }
	const { projectNumber } = await buckets.ensureBucket({ name: bucket, location: region, labels }, signal)
	const pool = `projects/${projectNumber}/locations/global/workloadIdentityPools/${projectId}.svc.id.goog`
	const member = `principal://iam.googleapis.com/${pool}/subject/ns/${account.namespace}/sa/${account.name}`
	await buckets.putBucketAccess(bucket, [{ role: `projects/${projectId}/roles/${OBJECTS_ROLE}`, members: [member] }], signal)
	return {
		plain: { FABRIKA_APP_STORAGE_CREDENTIALS: 'workload-identity' },
		// No secret, but a framework name not known to be public is written as one.
		secret: { FABRIKA_APP_STORAGE_BUCKET: bucket },
	}
}
