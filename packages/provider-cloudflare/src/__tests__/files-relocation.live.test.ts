// The R2 facts a files bucket relocation relies on (ADR-0070 §12), probed against a REAL Cloudflare account.
//
// Opt-in, the convention of the other live suites: configure it and it runs, leave it unconfigured and it skips with a
// message saying what to set and what the run does.
//
//   FABRIKA_LIVE_CF_R2_ACCOUNT_ID=<account id> FABRIKA_LIVE_CF_R2_API_TOKEN=<an installation's account token> \
//   FABRIKA_LIVE_CF_R2_SOURCE_BUCKET=<throwaway bucket> FABRIKA_LIVE_CF_R2_TARGET_BUCKET=<throwaway bucket, another location hint> \
//     bun test packages/provider-cloudflare/src/__tests__/files-relocation.live.test.ts
//
// WHAT IT DOES TO THE ACCOUNT. It reads both buckets' locations, asks to create the source bucket again (which must be
// left as it is), writes two objects under a fresh prefix in the source (one single-part with metadata, one of two 5 MiB
// parts), copies them into the target, and deletes every object it wrote, in both buckets, however the run ends. It never
// touches an object it did not write. It prints the multipart object's etag on both sides: if R2 keeps it, the digest
// step of a relocation's verify could go.
//
// The token is read here and passed to the client only. It is never logged, never asserted on, and never in a message.

import { afterAll, describe, expect, test } from 'bun:test'
import { createCloudflareFilesRelocation, createR2S3Client } from '../files-relocation'
import { isLocationHint } from '../runner-protocol'

const ACCOUNT_VAR = 'FABRIKA_LIVE_CF_R2_ACCOUNT_ID'
const TOKEN_VAR = 'FABRIKA_LIVE_CF_R2_API_TOKEN'
const SOURCE_VAR = 'FABRIKA_LIVE_CF_R2_SOURCE_BUCKET'
const TARGET_VAR = 'FABRIKA_LIVE_CF_R2_TARGET_BUCKET'

function readLive(env: NodeJS.ProcessEnv) {
	const accountId = env[ACCOUNT_VAR]
	const apiToken = env[TOKEN_VAR]
	const source = env[SOURCE_VAR]
	const target = env[TARGET_VAR]
	if (!accountId || !apiToken || !source || !target) return null
	return { accountId, apiToken, source, target }
}

const live = readLive(process.env)

export const skipReason = `skipped: set ${ACCOUNT_VAR}, ${TOKEN_VAR} (an account API token with R2 read and write), ${SOURCE_VAR} and `
	+ `${TARGET_VAR} (two existing throwaway buckets created with different location hints) to probe R2 for a files bucket `
	+ 'relocation — it writes two objects under a fresh prefix, copies them across, and deletes them again'

if (live === null) {
	console.warn(`files-relocation.live.test.ts ${skipReason}`)
}

const PART_BYTES = 5 * 1024 * 1024
const STEP_TIMEOUT_MS = 180_000

const signal = (): AbortSignal => AbortSignal.timeout(STEP_TIMEOUT_MS)

/** `bytes` of a pattern that differs per part, so a part copied out of order would not compare equal. */
function partBody(part: number): Uint8Array<ArrayBuffer> {
	const body = new Uint8Array(PART_BYTES)
	for (let index = 0; index < body.length; index++) body[index] = (index * 31 + part * 7) % 251
	return body
}

describe.skipIf(live === null)('a files bucket relocation, against real R2', () => {
	const { accountId, apiToken, source, target } = live ?? { accountId: '', apiToken: '', source: '', target: '' }
	const fetch = (url: string, init: RequestInit): Promise<Response> => globalThis.fetch(url, init)
	const relocation = createCloudflareFilesRelocation({ accountId, apiToken, locationHint: undefined, fetch })
	const s3 = createR2S3Client({ accountId, apiToken, fetch })
	const prefix = `fabrika-live-relocation/${crypto.randomUUID()}/`
	const single = `${prefix}single.txt`
	const multipart = `${prefix}multipart.bin`
	const written: { bucket: string; key: string }[] = []
	const uploads: { bucket: string; key: string; uploadId: string }[] = []

	afterAll(async () => {
		for (const upload of uploads) {
			const response = await s3.send(
				{ what: 'AbortMultipartUpload', method: 'DELETE', bucket: upload.bucket, key: upload.key, query: [['uploadId', upload.uploadId]] },
				signal(),
			).catch(() => null)
			await response?.body?.cancel()
		}
		const failed: string[] = []
		for (const { bucket, key } of written) {
			const response = await s3.send({ what: `DeleteObject of ${key}`, method: 'DELETE', bucket, key }, signal()).catch(() => null)
			if (response === null || (response.status !== 204 && response.status !== 200)) failed.push(`${bucket}/${key}`)
			await response?.body?.cancel()
		}
		if (failed.length > 0) console.warn(`files-relocation.live.test.ts could not delete ${failed.join(', ')}; delete them by hand`)
	}, STEP_TIMEOUT_MS)

	test('S3 credentials derived from the token list both buckets', async () => {
		const sourcePage = await relocation.list(source, null, signal())
		const targetPage = await relocation.list(target, null, signal())
		console.info(`listed ${sourcePage.objects.length} objects in ${source} and ${targetPage.objects.length} in ${target}`)
	}, STEP_TIMEOUT_MS)

	test('both buckets report a location, and they differ; creating an existing bucket leaves it as it is', async () => {
		const sourceLocation = await relocation.location(source, signal())
		const targetLocation = await relocation.location(target, signal())
		console.info(`${source} reports location ${sourceLocation}; ${target} reports ${targetLocation}`)
		expect(sourceLocation).not.toBeNull()
		expect(targetLocation).not.toBeNull()
		expect(sourceLocation).not.toBe(targetLocation)
		if (sourceLocation !== null && isLocationHint(sourceLocation)) {
			await relocation.create(source, sourceLocation, signal())
			expect(await relocation.location(source, signal())).toBe(sourceLocation)
		} else {
			console.info(`${source}'s location is no location hint; the create probe is skipped`)
		}
	}, STEP_TIMEOUT_MS)

	test('a copy into the other location keeps the bytes, the size and every metadata', async () => {
		// A single-part object with HTTP and custom metadata.
		written.push({ bucket: source, key: single })
		const put = await s3.send({
			what: 'PutObject',
			method: 'PUT',
			bucket: source,
			key: single,
			headers: {
				'content-type': 'text/plain; charset=utf-8',
				'cache-control': 'max-age=60',
				'content-disposition': 'attachment; filename="probe.txt"',
				'x-amz-meta-origin': 'fabrika-live-probe',
			},
			body: 'a files bucket relocation probe\n',
		}, signal())
		expect(put.status).toBe(200)
		await put.body?.cancel()

		// A multipart object of two 5 MiB parts.
		const created = await s3.send(
			{
				what: 'CreateMultipartUpload',
				method: 'POST',
				bucket: source,
				key: multipart,
				query: [['uploads', '']],
				headers: { 'content-type': 'application/octet-stream' },
			},
			signal(),
		)
		expect(created.status).toBe(200)
		const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(await created.text())?.[1]
		if (uploadId === undefined) throw new Error('CreateMultipartUpload answered no UploadId')
		const upload = { bucket: source, key: multipart, uploadId }
		uploads.push(upload)
		const etags: string[] = []
		for (const part of [1, 2]) {
			const uploaded = await s3.send({
				what: `UploadPart ${part}`,
				method: 'PUT',
				bucket: source,
				key: multipart,
				query: [['partNumber', String(part)], ['uploadId', uploadId]],
				body: partBody(part),
			}, signal())
			expect(uploaded.status).toBe(200)
			await uploaded.body?.cancel()
			const etag = uploaded.headers.get('etag')
			if (etag === null) throw new Error(`UploadPart ${part} answered no etag`)
			etags.push(etag)
		}
		const parts = etags.map((etag, index) => `<Part><PartNumber>${index + 1}</PartNumber><ETag>${etag}</ETag></Part>`).join('')
		written.push({ bucket: source, key: multipart })
		const completed = await s3.send({
			what: 'CompleteMultipartUpload',
			method: 'POST',
			bucket: source,
			key: multipart,
			query: [['uploadId', uploadId]],
			headers: { 'content-type': 'application/xml' },
			body: `<CompleteMultipartUpload>${parts}</CompleteMultipartUpload>`,
		}, signal())
		const completion = await completed.text()
		expect(completed.status).toBe(200)
		expect(completion).not.toContain('<Error')
		uploads.splice(uploads.indexOf(upload), 1)

		for (const key of [single, multipart]) {
			written.push({ bucket: target, key })
			await relocation.copy(source, target, key, signal())
			const before = await relocation.head(source, key, signal())
			const after = await relocation.head(target, key, signal())
			if (before === null || after === null) throw new Error(`${key} is missing on one side`)
			expect(after.size).toBe(before.size)
			expect(after.httpMetadata).toEqual(before.httpMetadata)
			expect(after.customMetadata).toEqual(before.customMetadata)
			if (!before.multipart) expect(after.etag).toBe(before.etag)
			const range = { offset: 0, length: before.size }
			expect(await relocation.digest(target, key, range, signal())).toBe(await relocation.digest(source, key, range, signal()))
			console.info(`${key}: ${before.size} bytes, multipart ${before.multipart}; etag in the source ${before.etag}, in the copy ${after.etag}`)
			console.info(`${key}: http metadata ${JSON.stringify(after.httpMetadata)}, custom metadata ${JSON.stringify(after.customMetadata)}`)
		}

		const listed = await relocation.list(source, prefix.slice(0, -1), signal())
		expect(listed.objects.filter((object) => object.key.startsWith(prefix)).map((object) => [object.key, object.multipart])).toEqual([
			[multipart, true],
			[single, false],
		])
	}, STEP_TIMEOUT_MS)
})
