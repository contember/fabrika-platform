// How a dump crosses an environment's files bucket (`ProviderDumpUploads`): a presigned `PUT` of one key over R2's S3 API
// for an import (ADR-0099), a presigned `GET` for an operator's download of a backup, and a bounded read of what was written. Part of the oblaka-free `./runner`
// entry, as the files relocation is. A presigned URL is a credential: no error quotes one.

import type { ProviderDumpUploads } from '@fabrika/provider-contract'
import { createR2S3Client, refused } from './files-relocation'
import type { WorkerSecretsOptions } from './worker-secrets'

export function createCloudflareDumpUploads(options: WorkerSecretsOptions): ProviderDumpUploads {
	const s3 = createR2S3Client(options)
	return {
		uploadUrl: (bucket, key, expiresInSeconds, signal) => s3.presignPut(bucket, key, expiresInSeconds, signal),
		downloadUrl: (bucket, key, expiresInSeconds, signal) => s3.presignGet(bucket, key, expiresInSeconds, signal),
		async read(bucket, key, maxBytes, signal) {
			const what = `GetObject of ${key} in ${bucket}`
			const response = await s3.send({ what, method: 'GET', bucket, key }, signal)
			if (response.status === 404) {
				await response.body?.cancel()
				return null
			}
			if (response.status !== 200) return refused(what, response)
			if (response.body === null) throw new Error(`cloudflare: R2 ${what} answered no body`)
			const reader = response.body.getReader()
			const chunks: Uint8Array[] = []
			let read = 0
			for (;;) {
				const chunk = await reader.read()
				if (chunk.done) break
				read += chunk.value.byteLength
				if (read > maxBytes) {
					await reader.cancel()
					throw new Error(`cloudflare: R2 ${what} holds more than ${maxBytes} bytes`)
				}
				chunks.push(chunk.value)
			}
			const bytes = new Uint8Array(read)
			let offset = 0
			for (const chunk of chunks) {
				bytes.set(chunk, offset)
				offset += chunk.byteLength
			}
			return bytes
		},
	}
}
