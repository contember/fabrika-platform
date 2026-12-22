// Which object store a platform service's variables name: Azure Blob Storage with the container's managed identity, or
// an S3-compatible one. Control's run logs and Operations' payloads open theirs here, so neither names a cloud. An
// application's files do not: they need a `FileObjectStore`, which only the S3 store is, so they parse the S3
// connection themselves and refuse the managed identity.

import type { BlobStore } from '@fabrika/platform'
import { AzureBlobStore, MANAGED_IDENTITY_CREDENTIALS, parseAzureStorageConnection } from './blob-azure'
import { S3BlobStore } from './blob-s3'
import { parseStorageConnection, StorageConnectionError } from './storage-connection'

/**
 * The store the variables under `prefix` describe, or `undefined` when none of them is set. `environment` is the
 * container's own, which names its credentials' endpoint. An S3 connection without a region signs for `auto`.
 */
export function openBlobStore(source: Readonly<Record<string, string | undefined>>, prefix: string): BlobStore | undefined {
	const mode = source[`${prefix}_CREDENTIALS`]?.trim() ?? ''
	if (mode === MANAGED_IDENTITY_CREDENTIALS) {
		return AzureBlobStore.open(parseAzureStorageConnection(source, prefix, source), source)
	}
	// Refused here: the S3 parser would name its own two modes alone, and an operator on Azure needs the third.
	if (mode !== '' && mode !== 'static' && mode !== 'container') {
		throw new StorageConnectionError([`${prefix}_CREDENTIALS is 'static', 'container' or '${MANAGED_IDENTITY_CREDENTIALS}'`])
	}
	const connection = parseStorageConnection(source, prefix, { defaultRegion: 'auto', endpoint: 'optional', environment: source })
	return connection === undefined ? undefined : S3BlobStore.open(connection)
}
