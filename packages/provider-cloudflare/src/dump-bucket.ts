// A files bucket as a dump writes it (`DumpBucket` of `@fabrika/app/dump`), over R2's S3 API from outside a Worker: one
// multipart upload, then small objects beside it. Each request is retried a few times, since a dump is minutes of work.

import { ProviderFilesRefusedError } from '@fabrika/provider-contract'
import { createR2S3Client, type R2S3Request, refused } from './files-relocation'
import type { WorkerSecretsOptions } from './worker-secrets'

const ATTEMPTS = 5
const RETRY_MS = 2_000
const REQUEST_TIMEOUT_MS = 120_000

export interface R2DumpBucketOptions extends WorkerSecretsOptions {
	readonly bucket: string
	readonly sleep: (ms: number) => Promise<void>
}

export function createR2DumpBucket(options: R2DumpBucketOptions) {
	const s3 = createR2S3Client(options)
	const { bucket } = options

	/** Sends the request until `read` takes an answer; a refusal for good ends it at once. */
	const send = async <T>(request: Omit<R2S3Request, 'bucket'>, read: (response: Response) => Promise<T>): Promise<T> => {
		for (let attempt = 1;; attempt++) {
			try {
				return await read(await s3.send({ ...request, bucket }, AbortSignal.timeout(REQUEST_TIMEOUT_MS)))
			} catch (error) {
				if (error instanceof ProviderFilesRefusedError || attempt === ATTEMPTS) throw error
				await options.sleep(RETRY_MS * attempt)
			}
		}
	}

	return {
		async createMultipartUpload(key: string): Promise<{ uploadId: string }> {
			const what = `CreateMultipartUpload of ${key}`
			return await send(
				{ what, method: 'POST', key, query: [['uploads', '']], headers: { 'content-type': 'application/gzip' } },
				async (response) => {
					if (!response.ok) return refused(what, response)
					const uploadId = /<UploadId>([^<&]+)<\/UploadId>/.exec(await response.text())?.[1]
					if (uploadId === undefined) throw new Error(`cloudflare: R2 ${what} answered no upload id`)
					return { uploadId }
				},
			)
		},

		resumeMultipartUpload(key: string, uploadId: string) {
			return {
				async uploadPart(part: number, bytes: Uint8Array<ArrayBuffer>): Promise<{ etag: string }> {
					const what = `UploadPart ${part} of ${key}`
					const query: (readonly [string, string])[] = [['partNumber', String(part)], ['uploadId', uploadId]]
					return await send({ what, method: 'PUT', key, query, body: bytes }, async (response) => {
						if (!response.ok) return refused(what, response)
						await response.body?.cancel()
						const etag = response.headers.get('etag')?.replaceAll('"', '')
						if (etag === undefined || etag === '') throw new Error(`cloudflare: R2 ${what} answered no etag`)
						return { etag }
					})
				},
				async complete(parts: readonly { readonly partNumber: number; readonly etag: string }[]): Promise<void> {
					const what = `CompleteMultipartUpload of ${key}`
					const listed = parts.map(({ partNumber, etag }) => `<Part><PartNumber>${partNumber}</PartNumber><ETag>"${etag}"</ETag></Part>`)
					const body = `<CompleteMultipartUpload>${listed.join('')}</CompleteMultipartUpload>`
					await send({ what, method: 'POST', key, query: [['uploadId', uploadId]], body }, async (response) => {
						if (!response.ok) return refused(what, response)
						// S3 may fail a completion after answering 200: the failure is then the body.
						if (/<Error[\s>]/.test(await response.text())) throw new Error(`cloudflare: R2 ${what} answered an error in its body`)
					})
				},
			}
		},

		async head(key: string): Promise<{ size: number } | null> {
			const what = `HeadObject of ${key}`
			return await send({ what, method: 'HEAD', key }, async (response) => {
				if (response.status === 404) return null
				if (!response.ok) return refused(what, response)
				const size = Number(response.headers.get('content-length') ?? Number.NaN)
				if (!Number.isSafeInteger(size)) throw new Error(`cloudflare: R2 ${what} answered no size`)
				return { size }
			})
		},

		async put(key: string, value: string): Promise<void> {
			const what = `PutObject of ${key}`
			await send({ what, method: 'PUT', key, headers: { 'content-type': 'application/json' }, body: value }, async (response) => {
				if (!response.ok) return refused(what, response)
				await response.body?.cancel()
			})
		},
	}
}
