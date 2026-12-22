// Which object store the variables of a platform service or an application name: Azure Blob Storage with the container's
// managed identity, or an S3-compatible one. Control's run logs, Operations' payloads and an application's files open
// theirs here, so none of them names a cloud.

import type { BlobStore, FileObjectStore } from '@fabrika/platform'
import { AzureBlobStore, MANAGED_IDENTITY_CREDENTIALS, parseAzureStorageConnection } from './blob-azure'
import { S3BlobStore } from './blob-s3'
import { parseStorageConnection, StorageConnectionError, type StorageConnectionOptions } from './storage-connection'

type Variables = Readonly<Record<string, string | undefined>>

/** `source` is also the container's own environment, which names its credentials' endpoint. */
function open(source: Variables, prefix: string, options: StorageConnectionOptions): AzureBlobStore | S3BlobStore | undefined {
	const mode = source[`${prefix}_CREDENTIALS`]?.trim() ?? ''
	if (mode === MANAGED_IDENTITY_CREDENTIALS) {
		return AzureBlobStore.open(parseAzureStorageConnection(source, prefix, source), source)
	}
	// Refused here: the S3 parser would name its own two modes alone, and an operator on Azure needs the third.
	if (mode !== '' && mode !== 'static' && mode !== 'container') {
		throw new StorageConnectionError([`${prefix}_CREDENTIALS is 'static', 'container' or '${MANAGED_IDENTITY_CREDENTIALS}'`])
	}
	const connection = parseStorageConnection(source, prefix, { ...options, environment: source })
	return connection === undefined ? undefined : S3BlobStore.open(connection)
}

/**
 * A platform service's store, by the variables under `prefix`, or `undefined` when none of them is set. An S3
 * connection without a region signs for `auto`.
 */
export const openBlobStore = (source: Variables, prefix: string): BlobStore | undefined =>
	open(source, prefix, { defaultRegion: 'auto', endpoint: 'optional' })

/**
 * The store of an application's files, by the variables under `prefix`, or `undefined` when none of them is set.
 * `defaultRegion` is what an S3 connection without a region signs for; one with a key pair must name its endpoint.
 */
export const openFileObjectStore = (source: Variables, prefix: string, defaultRegion: string): FileObjectStore | undefined =>
	open(source, prefix, { defaultRegion, endpoint: 'required' })
