// Which object store the variables of a platform service or an application name: Azure Blob Storage with the container's
// managed identity, Cloud Storage with the pod's service account, or an S3-compatible one. Control's run logs, Operations'
// payloads and an application's files open theirs here, so none of them names a cloud. Cloud Storage holds no
// application's files yet: its store is no `FileObjectStore`, so an application that names it is refused.

import type { BlobStore, FileObjectStore } from '@fabrika/platform'
import { AzureBlobStore, MANAGED_IDENTITY_CREDENTIALS, parseAzureStorageConnection } from './blob-azure'
import { GoogleBlobStore, parseGoogleStorageConnection, WORKLOAD_IDENTITY_CREDENTIALS } from './blob-google'
import { S3BlobStore } from './blob-s3'
import { parseStorageConnection, StorageConnectionError, type StorageConnectionOptions } from './storage-connection'

type Variables = Readonly<Record<string, string | undefined>>

const modeOf = (source: Variables, prefix: string): string => source[`${prefix}_CREDENTIALS`]?.trim() ?? ''

/**
 * `source` is also the container's own environment, which names its credentials' endpoint. `modes` are the values of
 * `_CREDENTIALS` the caller takes, as its refusal names them.
 */
function open(source: Variables, prefix: string, modes: string, options: StorageConnectionOptions): AzureBlobStore | S3BlobStore | undefined {
	const mode = modeOf(source, prefix)
	if (mode === MANAGED_IDENTITY_CREDENTIALS) {
		return AzureBlobStore.open(parseAzureStorageConnection(source, prefix, source), source)
	}
	// Refused here: the S3 parser would name its own two modes alone, and an operator on another cloud needs its own.
	if (mode !== '' && mode !== 'static' && mode !== 'container') {
		throw new StorageConnectionError([`${prefix}_CREDENTIALS is ${modes}`])
	}
	const connection = parseStorageConnection(source, prefix, { ...options, environment: source })
	return connection === undefined ? undefined : S3BlobStore.open(connection)
}

/**
 * A platform service's store, by the variables under `prefix`, or `undefined` when none of them is set. An S3
 * connection without a region signs for `auto`.
 */
export function openBlobStore(source: Variables, prefix: string): BlobStore | undefined {
	if (modeOf(source, prefix) === WORKLOAD_IDENTITY_CREDENTIALS) return GoogleBlobStore.open(parseGoogleStorageConnection(source, prefix))
	const modes = `'static', 'container', '${MANAGED_IDENTITY_CREDENTIALS}' or '${WORKLOAD_IDENTITY_CREDENTIALS}'`
	return open(source, prefix, modes, { defaultRegion: 'auto', endpoint: 'optional' })
}

/**
 * The store of an application's files, by the variables under `prefix`, or `undefined` when none of them is set.
 * `defaultRegion` is what an S3 connection without a region signs for; one with a key pair must name its endpoint.
 */
export const openFileObjectStore = (source: Variables, prefix: string, defaultRegion: string): FileObjectStore | undefined =>
	open(source, prefix, `'static', 'container' or '${MANAGED_IDENTITY_CREDENTIALS}'`, { defaultRegion, endpoint: 'required' })
