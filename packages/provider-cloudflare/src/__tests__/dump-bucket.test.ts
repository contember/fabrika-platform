import { describe, expect, test } from 'bun:test'
import { createR2DumpBucket } from '../dump-bucket'

const KEY = '__fabrika/backups/application/0193f1c2-7a4b-7c3d-8e9f-0123456789ab/data.ndjson.gz'

/** A bucket over scripted answers of R2's S3 API; the token's verification is answered apart. */
function scripted(...answers: (() => Response)[]) {
	const requests: { method: string | undefined; url: URL; body: unknown }[] = []
	const waits: number[] = []
	const bucket = createR2DumpBucket({
		accountId: 'abc123',
		apiToken: 'the-token',
		bucket: 'app-files',
		sleep: (ms) => {
			waits.push(ms)
			return Promise.resolve()
		},
		fetch: (url, init) => {
			if (url.includes('/tokens/verify')) return Promise.resolve(Response.json({ success: true, errors: [], result: { id: 'tokenid' } }))
			expect(init?.redirect).toBe('manual')
			requests.push({ method: init?.method, url: new URL(url), body: init?.body })
			const answer = answers.shift()
			return answer === undefined ? Promise.reject(new Error('unscripted')) : Promise.resolve(answer())
		},
	})
	return { bucket, requests, waits }
}

describe('a dump written over the S3 API', () => {
	test('is one multipart upload completed with the etags its parts answered', async () => {
		const { bucket, requests } = scripted(
			() => new Response('<InitiateMultipartUploadResult><UploadId>up-1</UploadId></InitiateMultipartUploadResult>'),
			() => new Response(null, { headers: { etag: '"etag-1"' } }),
			() => new Response('<CompleteMultipartUploadResult/>'),
		)
		const { uploadId } = await bucket.createMultipartUpload(KEY)
		const upload = bucket.resumeMultipartUpload(KEY, uploadId)
		expect(await upload.uploadPart(1, new Uint8Array([1, 2]))).toEqual({ etag: 'etag-1' })
		await upload.complete([{ partNumber: 1, etag: 'etag-1' }])

		expect(requests.map(({ method, url }) => `${method} ${url.pathname}${url.search}`)).toEqual([
			`POST /app-files/${KEY}?uploads=`,
			`PUT /app-files/${KEY}?partNumber=1&uploadId=up-1`,
			`POST /app-files/${KEY}?uploadId=up-1`,
		])
		expect(requests[2]?.body).toBe(
			'<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>"etag-1"</ETag></Part></CompleteMultipartUpload>',
		)
	})

	test('sends a request again after a failure that may pass, and not after a refusal', async () => {
		const passing = scripted(() => new Response('', { status: 503 }), () => new Response(null, { headers: { etag: '"e"' } }))
		expect(await passing.bucket.resumeMultipartUpload(KEY, 'up').uploadPart(1, new Uint8Array(1))).toEqual({ etag: 'e' })
		expect(passing.waits).toHaveLength(1)

		const refusing = scripted(() => new Response('<Code>AccessDenied</Code>', { status: 403 }))
		await expect(refusing.bucket.put(KEY, '{}')).rejects.toThrow('HTTP 403 (AccessDenied)')
		expect(refusing.waits).toEqual([])
	})

	test('a completion that fails behind a 200 is a failure', async () => {
		const failed = () => new Response('<Error><Code>InternalError</Code></Error>')
		const { bucket } = scripted(failed, failed, failed, failed, failed)
		await expect(bucket.resumeMultipartUpload(KEY, 'up').complete([])).rejects.toThrow('answered an error in its body')
	})
})
