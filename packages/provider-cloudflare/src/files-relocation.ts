// The primitives Control moves an application environment's files bucket with (`ProviderFilesRelocation`, ADR-0070
// §12): R2's REST API names and creates buckets, its S3 API lists, copies, reads and seals objects, and the application
// Worker's settings tell which bucket it binds. Part of the oblaka-free `./runner` entry, so it runs in Control on
// Workers and on Bun. The account token, the S3 credentials derived from it and every signature are secrets: no error
// quotes one, nor a response body that could echo one.

import { OPS_STATE_KEY } from '@fabrika/auth-core'
import { presignGet, presignPut, sha256Hex, type SignableRequest, type SigningCredentials, signRequest } from '@fabrika/aws-signing'
import {
	isRefusalForGood,
	type ProviderFilesObject,
	type ProviderFilesObjectHead,
	ProviderFilesRefusedError,
	type ProviderFilesRelocation,
} from '@fabrika/provider-contract'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { servesObjectJurisdiction } from './contract-support'
import { type DataJurisdiction, isDataJurisdiction } from './data-jurisdiction'
import { filesBucketRemote, isFilesLocation, R2_BUCKET_NAME } from './files-bucket'
import { remoteEnvironment } from './platform-names'
import { isLocationHint, LOCATION_HINTS, type LocationHint } from './runner-protocol'
import { applicationScript, CF_API, cloudflareEnvelope, cloudflareResult, scriptUrl, type WorkerSecretsOptions } from './worker-secrets'

export interface CloudflareFilesRelocationOptions extends WorkerSecretsOptions {
	/** The installation's R2 location hint (`FABRIKA_CLOUDFLARE_LOCATION_HINT`); undefined when it names none. */
	readonly locationHint: LocationHint | undefined
	/** The installation's data jurisdiction in force: no bucket is then created by a hint, which lies outside (ADR-0113). */
	readonly dataJurisdiction?: DataJurisdiction | undefined
	/** Whether the installation's setting lets `resource`, named as an exception names it, lie outside for another day. */
	readonly mayLieOutside?: (resource: string) => boolean
}

// R2's single-request upload limit, which its limits page applies to a copy into a part; a live probe must confirm CopyObject's own before this is raised.
export const R2_MAX_COPY_BYTES = 5 * 1024 ** 3 - 5 * 1024 ** 2

/** How much of an object a copy between jurisdictions holds in memory at once; R2 takes parts of 5 MiB and more. */
export const CROSSING_PART_BYTES = 8 * 1024 ** 2

/** How many parts one step of such a copy writes: 64 MiB, as one range of the comparison after it reads. */
export const CROSSING_STEP_PARTS = 8

/** The multipart upload one step hands to the next: its id, the version of the object it reads, and its parts' etags. */
const crossingSchema = z.object({ id: z.string().min(1), etag: z.string().min(1), parts: z.array(z.string()) })
type Crossing = z.infer<typeof crossingSchema>

/** The etag R2 answers for a part, without its quotes. */
const PART_ETAG = /^"?([A-Za-z0-9-]+)"?$/

/** How many unfinished uploads one step of an erasure deletes, and how many requests it sends at once. */
const ERASE_STEP_UPLOADS = 100
const ERASE_PARALLEL = 5

/** The application Worker's files binding: `CLOUDFLARE_FILES_BINDING` of `@fabrika/app/build`, which reads the filesystem. */
const FILES_BINDING = 'FABRIKA_FILES'

/** The HTTP metadata R2 keeps with an object, by the header that carries it. */
const HTTP_METADATA_HEADERS = ['content-type', 'cache-control', 'content-disposition', 'content-encoding', 'content-language', 'expires'] as const

const CUSTOM_METADATA_PREFIX = 'x-amz-meta-'

/** An etag of an object uploaded in parts: a digest of the parts' digests, then their count. */
const MULTIPART_ETAG = /-\d+$/

/** A key segment the signer takes as it is: it signs only paths of unreserved characters (`@fabrika/aws-signing`). */
const KEY_SEGMENT = /^[A-Za-z0-9._~-]+$/

const ACCOUNT_ID = /^[A-Za-z0-9]{1,64}$/

const verifiedTokenSchema = z.object({ id: z.string().regex(/^[A-Za-z0-9]{1,128}$/) }).passthrough()
const bucketSchema = z.object({ location: z.string().min(1) }).passthrough()
const settingsSchema = z.object({ bindings: z.array(z.object({ type: z.string(), name: z.string() }).passthrough()) }).passthrough()
const r2BindingSchema = z.object({ type: z.literal('r2_bucket'), name: z.string(), bucket_name: z.string().min(1) }).passthrough()

/** One request to R2's S3 API, path-style: the bucket, and the key unless it addresses the bucket. */
export interface R2S3Request {
	/** What the request does, for an error: `CopyObject of <key> into <bucket>`. */
	readonly what: string
	readonly method: SignableRequest['method']
	readonly bucket: string
	readonly key?: string
	readonly query?: readonly (readonly [string, string])[]
	readonly headers?: Readonly<Record<string, string>>
	readonly body?: string | Uint8Array<ArrayBuffer>
}

/** R2's S3 API signed with the S3 credentials of the account token; a redirect is refused, any other answer returned. */
export interface R2S3Client {
	/** The jurisdiction `bucket` lies in; null for none, and for a bucket that does not exist. */
	jurisdiction(bucket: string, signal: AbortSignal): Promise<DataJurisdiction | null>
	send(request: R2S3Request, signal: AbortSignal): Promise<Response>
	/** A presigned `PUT` of `key` in `bucket`, valid `expiresInSeconds` from now. The URL is a credential. */
	presignPut(bucket: string, key: string, expiresInSeconds: number, signal: AbortSignal): Promise<string>
	/** A presigned `GET` of `key` in `bucket`, valid `expiresInSeconds` from now. The URL is a credential. */
	presignGet(bucket: string, key: string, expiresInSeconds: number, signal: AbortSignal): Promise<string>
}

/**
 * The S3 credentials of the account token, as Cloudflare documents them for R2: the token's id and the SHA-256 of its
 * value. The id is the account's own token's, or else a user token's.
 */
async function deriveCredentials(options: WorkerSecretsOptions, signal: AbortSignal): Promise<SigningCredentials> {
	let verified: unknown
	try {
		const url = `${CF_API}/accounts/${encodeURIComponent(options.accountId)}/tokens/verify`
		verified = await cloudflareResult(options, 'verifying the API token as an account token', url, { method: 'GET', signal })
	} catch {
		signal.throwIfAborted()
		verified = await cloudflareResult(options, 'verifying the API token', `${CF_API}/user/tokens/verify`, { method: 'GET', signal })
	}
	const token = verifiedTokenSchema.safeParse(verified)
	if (!token.success) throw new Error('cloudflare: verifying the API token: unexpected response')
	return { accessKeyId: token.data.id, secretAccessKey: await sha256Hex(options.apiToken) }
}

/** Whether the signer can put `key` in a path: segments of unreserved characters, none `.` or `..`. */
function signableKey(key: string): boolean {
	const segments = key.split('/')
	const last = segments.length - 1
	return segments.every((segment, index) =>
		segment === '' ? index === last && index > 0 : KEY_SEGMENT.test(segment) && segment !== '.' && segment !== '..'
	)
}

/** Refuses a key the signer cannot put in a path, before anything is sent. The key is no secret. */
function assertSignableKey(key: string): void {
	if (!signableKey(key)) {
		throw new Error(
			`cloudflare: the R2 key ${
				JSON.stringify(key.slice(0, 200))
			} cannot be addressed over S3: a segment is empty, '.' or '..', or holds a character outside A-Z a-z 0-9 . _ ~ -`,
		)
	}
}

function assertBucket(bucket: string): void {
	if (!R2_BUCKET_NAME.test(bucket)) throw new Error(`cloudflare: ${JSON.stringify(bucket.slice(0, 80))} is not an R2 bucket name`)
}

/** The S3 client of one account; the credentials are derived once, on the first request. */
export function createR2S3Client(options: WorkerSecretsOptions): R2S3Client {
	let credentials: SigningCredentials | null = null
	const places = new Map<string, DataJurisdiction | null>()
	const placeOf = async (bucket: string, signal: AbortSignal): Promise<DataJurisdiction | null> => {
		if (options.bucketJurisdiction !== undefined) return options.bucketJurisdiction
		const jurisdictions = options.bucketJurisdictions ?? []
		if (jurisdictions.length === 0) return null
		const known = places.get(bucket)
		if (known !== undefined) return known
		const url = `${CF_API}/accounts/${encodeURIComponent(options.accountId)}/r2/buckets/${encodeURIComponent(bucket)}`
		for (const jurisdiction of [null, ...jurisdictions]) {
			const init = { method: 'GET', nullOn: 404, bucketJurisdiction: jurisdiction, signal }
			if (await cloudflareResult(options, `reading the R2 bucket ${bucket}`, url, init) === null) continue
			places.set(bucket, jurisdiction)
			return jurisdiction
		}
		return null
	}
	/** The host that serves `bucket`: R2 has one for each jurisdiction, and each reaches only its own buckets. */
	const originOf = async (bucket: string, signal: AbortSignal): Promise<string> => {
		const jurisdiction = await placeOf(bucket, signal)
		return `https://${options.accountId}.${jurisdiction === null ? '' : `${jurisdiction}.`}r2.cloudflarestorage.com`
	}
	const presignObject = async (
		presign: typeof presignGet,
		bucket: string,
		key: string,
		expiresInSeconds: number,
		signal: AbortSignal,
	): Promise<string> => {
		if (!ACCOUNT_ID.test(options.accountId)) throw new Error('cloudflare: the account id is not one')
		assertBucket(bucket)
		assertSignableKey(key)
		credentials ??= await deriveCredentials(options, signal)
		const origin = await originOf(bucket, signal)
		return await presign({ origin, path: `/${bucket}/${key}` }, credentials, { region: 'auto', service: 's3' }, new Date(), expiresInSeconds)
	}
	return {
		jurisdiction: placeOf,
		async presignPut(bucket, key, expiresInSeconds, signal) {
			return await presignObject(presignPut, bucket, key, expiresInSeconds, signal)
		},
		async presignGet(bucket, key, expiresInSeconds, signal) {
			return await presignObject(presignGet, bucket, key, expiresInSeconds, signal)
		},
		async send(request, signal) {
			if (!ACCOUNT_ID.test(options.accountId)) throw new Error('cloudflare: the account id is not one')
			assertBucket(request.bucket)
			if (request.key !== undefined) assertSignableKey(request.key)
			credentials ??= await deriveCredentials(options, signal)
			const origin = await originOf(request.bucket, signal)
			const signed = await signRequest(
				{
					method: request.method,
					origin,
					path: request.key === undefined ? `/${request.bucket}` : `/${request.bucket}/${request.key}`,
					...(request.query === undefined ? {} : { query: request.query }),
					...(request.headers === undefined ? {} : { headers: request.headers }),
					...(request.body === undefined ? {} : { body: request.body }),
				},
				credentials,
				{ region: 'auto', service: 's3' },
				new Date(),
				{ bodyDigestHeader: true },
			)
			const response = await options.fetch(signed.url, {
				method: request.method,
				headers: signed.headers,
				...(request.body === undefined ? {} : { body: request.body }),
				redirect: 'manual',
				signal,
			})
			if (response.status >= 300 && response.status < 400) {
				await response.body?.cancel()
				throw new Error(`cloudflare: R2 ${request.what} answered a redirect (HTTP ${response.status}), which is not followed`)
			}
			return response
		},
	}
}

/**
 * A refused S3 request: its status and S3's error code, never the message, which may quote the request. A 4xx other than
 * a timeout or a throttle is a refusal a retry does not change.
 */
export async function refused(what: string, response: Response): Promise<never> {
	const text = await response.text().catch(() => '')
	const code = /<Code>([A-Za-z]{1,64})<\/Code>/.exec(text)?.[1] ?? null
	const { status } = response
	const message = `cloudflare: R2 ${what} answered HTTP ${status}${code === null ? '' : ` (${code})`}`
	if (isRefusalForGood(status)) throw new ProviderFilesRefusedError(message, status, code)
	throw new Error(message)
}

const XML_NAMED_ENTITIES: ReadonlyMap<string, string> = new Map([['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"]])

/** XML character data with its five named entities and its character references decoded; any other `&` is refused. */
function decodeXml(text: string): string {
	return text.replace(/&([^;&]*);?/g, (entity: string, body: string) => {
		const named = XML_NAMED_ENTITIES.get(body)
		const code = /^#x[0-9A-Fa-f]{1,6}$/.test(body) ? Number.parseInt(body.slice(2), 16) : /^#\d{1,7}$/.test(body) ? Number(body.slice(1)) : null
		if (!entity.endsWith(';') || (named === undefined && (code === null || code > 0x10ffff))) {
			throw new Error('cloudflare: R2 ListObjectsV2 answered malformed XML')
		}
		return named ?? String.fromCodePoint(code ?? 0)
	})
}

/** The text of the one `<tag>` element directly in `xml`; refused when there is none or more than one. */
function onlyElement(xml: string, tag: string, what = 'ListObjectsV2'): string {
	const found = [...xml.matchAll(new RegExp(`<${tag}>([^<]*)</${tag}>`, 'g'))]
	const text = found[0]?.[1]
	if (found.length !== 1 || text === undefined) throw new Error(`cloudflare: R2 ${what} answered no single ${tag}`)
	return text
}

const unquote = (etag: string): string => etag.replace(/^"(.*)"$/, '$1')

function sizeOf(text: string, what: string): number {
	const size = /^\d{1,16}$/.test(text) ? Number(text) : Number.NaN
	if (!Number.isSafeInteger(size)) throw new Error(`cloudflare: R2 ${what} answered no size`)
	return size
}

function filesObject(key: string, size: number, etag: string, what: string, modifiedAt?: number): ProviderFilesObject {
	if (etag === '' || etag.includes('"')) throw new Error(`cloudflare: R2 ${what} answered no etag`)
	if (modifiedAt !== undefined && Number.isNaN(modifiedAt)) throw new Error(`cloudflare: R2 ${what} answered no time`)
	return { key, size, etag, multipart: MULTIPART_ETAG.test(etag), ...(modifiedAt === undefined ? {} : { modifiedAt }) }
}

/** One ListObjectsV2 page: its objects and whether more follow. */
export function parseListing(xml: string): { readonly objects: readonly ProviderFilesObject[]; readonly truncated: boolean } {
	if (!/<ListBucketResult[\s>]/.test(xml)) throw new Error('cloudflare: R2 ListObjectsV2 answered no listing')
	const truncatedText = onlyElement(xml, 'IsTruncated')
	if (truncatedText !== 'true' && truncatedText !== 'false') throw new Error('cloudflare: R2 ListObjectsV2 answered no IsTruncated')
	const objects = [...xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)].map(([, entry = '']) =>
		filesObject(
			decodeXml(onlyElement(entry, 'Key')),
			sizeOf(onlyElement(entry, 'Size'), 'ListObjectsV2'),
			unquote(decodeXml(onlyElement(entry, 'ETag'))),
			'ListObjectsV2',
			entry.includes('<LastModified>') ? Date.parse(onlyElement(entry, 'LastModified')) : undefined,
		)
	)
	const truncated = truncatedText === 'true'
	// A page after the last key it names: a truncated page that names none would never advance.
	if (truncated && objects.length === 0) throw new Error('cloudflare: R2 ListObjectsV2 answered a truncated page without an object')
	return { objects, truncated }
}

/** The unfinished uploads of one ListMultipartUploads page. */
function parseUploads(xml: string): { readonly key: string; readonly id: string }[] {
	const what = 'ListMultipartUploads'
	if (!/<ListMultipartUploadsResult[\s/>]/.test(xml)) throw new Error(`cloudflare: R2 ${what} answered no listing`)
	return [...xml.matchAll(/<Upload>([\s\S]*?)<\/Upload>/g)].map(([, entry = '']) => ({
		key: decodeXml(onlyElement(entry, 'Key', what)),
		id: decodeXml(onlyElement(entry, 'UploadId', what)),
	}))
}

/** Build Cloudflare's `ProviderFilesRelocation` over R2. */
export function createCloudflareFilesRelocation(relocation: CloudflareFilesRelocationOptions): ProviderFilesRelocation {
	// Every REST request, the token's verification included, refuses for good as the S3 ones do.
	const options: WorkerSecretsOptions = {
		accountId: relocation.accountId,
		apiToken: relocation.apiToken,
		fetch: relocation.fetch,
		...(relocation.namePrefix === undefined ? {} : { namePrefix: relocation.namePrefix }),
		refusesForGood: true,
		...(relocation.bucketJurisdictions === undefined ? {} : { bucketJurisdictions: relocation.bucketJurisdictions }),
	}
	const remoteEnv = (env: string): string => remoteEnvironment(relocation.namePrefix ?? '', env)
	const s3 = createR2S3Client(options)
	// Pinned to the host of the buckets outside every jurisdiction, so no request of an erasure can reach one inside.
	const outside = createR2S3Client({ ...options, bucketJurisdiction: null })
	const bucketUrl = (bucket?: string): string =>
		`${CF_API}/accounts/${encodeURIComponent(options.accountId)}/r2/buckets${bucket === undefined ? '' : `/${encodeURIComponent(bucket)}`}`

	const head = async (bucket: string, key: string, signal: AbortSignal): Promise<ProviderFilesObjectHead | null> => {
		const what = `HeadObject of ${key} in ${bucket}`
		const response = await s3.send({ what, method: 'HEAD', bucket, key }, signal)
		if (response.status === 404) return null
		if (response.status !== 200) return refused(what, response)
		const httpMetadata: Record<string, string> = {}
		for (const name of HTTP_METADATA_HEADERS) {
			const value = response.headers.get(name)
			if (value !== null) httpMetadata[name] = value
		}
		const customMetadata: Record<string, string> = {}
		for (const [name, value] of response.headers) {
			const lower = name.toLowerCase()
			if (lower.startsWith(CUSTOM_METADATA_PREFIX)) customMetadata[lower.slice(CUSTOM_METADATA_PREFIX.length)] = value
		}
		const object = filesObject(key, sizeOf(response.headers.get('content-length') ?? '', what), unquote(response.headers.get('etag') ?? ''), what)
		return { ...object, httpMetadata, customMetadata }
	}

	/** The bytes `[offset, offset + length)` of the object while it still is the version `etag` names. */
	const readRange = async (bucket: string, object: ProviderFilesObject, offset: number, length: number, signal: AbortSignal) => {
		const what = `GetObject of ${object.key} in ${bucket}`
		const headers = { 'if-match': `"${object.etag}"`, ...(object.size === 0 ? {} : { range: `bytes=${offset}-${offset + length - 1}` }) }
		const response = await s3.send({ what, method: 'GET', bucket, key: object.key, headers }, signal)
		if (!response.ok) return refused(what, response)
		const bytes = new Uint8Array(await response.arrayBuffer())
		if (bytes.byteLength !== length) throw new Error(`cloudflare: R2 ${what} answered ${bytes.byteLength} bytes instead of ${length}`)
		return bytes
	}

	/** Drops an open upload. R2 drops one by itself after seven days, so a failure here changes nothing. */
	const abort = async (target: string, key: string, id: string, signal: AbortSignal): Promise<void> => {
		const what = `dropping an upload of ${key} into ${target}`
		const aborted = await s3.send({ what, method: 'DELETE', bucket: target, key, query: [['uploadId', id]] }, signal).catch(() => null)
		await aborted?.body?.cancel()
	}

	/**
	 * One step of a copy between two jurisdictions, whose hosts do not reach each other's buckets, so no `CopyObject`
	 * crosses: read from one and written to the other. An object above `CROSSING_PART_BYTES` is written in parts of that
	 * size, so no more than one is in memory, and at most `CROSSING_STEP_PARTS` of them in a step. `null` once it is copied.
	 */
	const stepAcross = async (source: string, target: string, key: string, state: string | null, signal: AbortSignal): Promise<string | null> => {
		const object = await head(source, key, signal)
		if (object === null) throw new Error(`cloudflare: R2 has no ${key} in ${source} to copy`)
		const headers: Record<string, string> = { ...object.httpMetadata }
		for (const [name, value] of Object.entries(object.customMetadata)) headers[`${CUSTOM_METADATA_PREFIX}${name}`] = value
		if (object.size <= CROSSING_PART_BYTES) {
			const what = `PutObject of ${key} into ${target}`
			const body = await readRange(source, object, 0, object.size, signal)
			const response = await s3.send({ what, method: 'PUT', bucket: target, key, headers, body }, signal)
			if (!response.ok) return await refused(what, response)
			await response.body?.cancel()
			return null
		}
		const what = `a multipart upload of ${key} into ${target}`
		const recorded = state === null ? null : crossingSchema.parse(JSON.parse(state))
		// Parts of another version of the object are left behind; R2 drops an open upload after seven days.
		let upload = recorded?.etag === object.etag ? recorded : null
		if (upload === null) {
			const created = await s3.send({ what, method: 'POST', bucket: target, key, query: [['uploads', '']], headers }, signal)
			if (!created.ok) return refused(what, created)
			upload = { id: decodeXml(onlyElement(await created.text(), 'UploadId', what)), etag: object.etag, parts: [] }
		}
		const { id } = upload
		const parts = [...upload.parts]
		// The recorded upload is gone: R2 completed it and the answer was lost, or it dropped it. The copy starts over.
		const gone = async (response: Response): Promise<boolean> => {
			if (response.status !== 404 || upload !== recorded) return false
			await response.body?.cancel()
			return true
		}
		try {
			for (let step = 0; step < CROSSING_STEP_PARTS && parts.length * CROSSING_PART_BYTES < object.size; step++) {
				const offset = parts.length * CROSSING_PART_BYTES
				const body = await readRange(source, object, offset, Math.min(CROSSING_PART_BYTES, object.size - offset), signal)
				const query: (readonly [string, string])[] = [['partNumber', String(parts.length + 1)], ['uploadId', id]]
				const response = await s3.send({ what, method: 'PUT', bucket: target, key, query, body }, signal)
				if (await gone(response)) return await stepAcross(source, target, key, null, signal)
				if (!response.ok) return await refused(what, response)
				await response.body?.cancel()
				const etag = PART_ETAG.exec(response.headers.get('etag') ?? '')?.[1]
				if (etag === undefined) throw new Error(`cloudflare: R2 ${what} answered no etag for part ${parts.length + 1}`)
				parts.push(etag)
			}
			if (parts.length * CROSSING_PART_BYTES < object.size) return JSON.stringify({ id, etag: object.etag, parts } satisfies Crossing)
			const listed = parts.map((etag, index) => `<Part><PartNumber>${index + 1}</PartNumber><ETag>"${etag}"</ETag></Part>`).join('')
			const body = `<CompleteMultipartUpload>${listed}</CompleteMultipartUpload>`
			const completed = await s3.send({ what, method: 'POST', bucket: target, key, query: [['uploadId', id]], body }, signal)
			if (await gone(completed)) return await stepAcross(source, target, key, null, signal)
			if (!completed.ok) return await refused(what, completed)
			// S3 may fail it after answering 200: the failure is then the body.
			if (/<Error[\s>]/.test(await completed.text())) throw new Error(`cloudflare: R2 ${what} answered an error in its body`)
			return null
		} catch (error) {
			// A recorded upload is carried on by a later step; one nobody recorded would stay open.
			if (upload !== recorded) await abort(target, key, id, signal)
			throw error
		}
	}

	const bound = async (target: { readonly appId: string; readonly env: string }, signal: AbortSignal): Promise<string | null> => {
		const script = await applicationScript(options, target, signal)
		const what = `reading the settings of ${script}`
		const settings = settingsSchema.safeParse(
			await cloudflareResult(options, what, `${scriptUrl(options, script)}/settings`, { method: 'GET', signal }),
		)
		if (!settings.success) throw new Error(`cloudflare: ${what}: unexpected response`)
		const buckets = settings.data.bindings.flatMap((binding) => {
			const parsed = r2BindingSchema.safeParse(binding)
			return parsed.success && parsed.data.name === FILES_BINDING ? [parsed.data.bucket_name] : []
		})
		if (buckets.length > 1) throw new Error(`cloudflare: ${script} binds ${FILES_BINDING} more than once`)
		return buckets[0] ?? null
	}

	/** Deletes `items` outside every jurisdiction, a few at once; one already gone (404) is deleted. */
	const deleteOutside = async (
		bucket: string,
		items: readonly { readonly key: string; readonly id?: string }[],
		signal: AbortSignal,
	): Promise<void> => {
		for (let start = 0; start < items.length; start += ERASE_PARALLEL) {
			await Promise.all(
				items.slice(start, start + ERASE_PARALLEL).map(async ({ key, id }) => {
					const what = `${id === undefined ? 'DeleteObject' : 'AbortMultipartUpload'} of ${key} in ${bucket}`
					// No later attempt could address it either, so a person deletes it.
					if (!signableKey(key)) throw new ProviderFilesRefusedError(`cloudflare: R2 ${what}: the key cannot be addressed over S3`, 400, 'InvalidKey')
					const query: (readonly [string, string])[] = id === undefined ? [] : [['uploadId', id]]
					const response = await outside.send({ what, method: 'DELETE', bucket, key, query }, signal)
					if (!response.ok && response.status !== 404) return refused(what, response)
					await response.body?.cancel()
				}),
			)
		}
	}

	/** The bucket in `jurisdiction`, or null only when Cloudflare answers that it is not there. */
	const readBucket = async (bucket: string, jurisdiction: string | null, signal: AbortSignal): Promise<unknown> => {
		const what = `reading the R2 bucket ${bucket}`
		const answer = await cloudflareEnvelope(options, what, bucketUrl(bucket), {
			method: 'GET',
			nullOn: 404,
			bucketJurisdiction: jurisdiction,
			signal,
		})
		if (answer === null) return null
		if (answer.result === null || answer.result === undefined) throw new Error(`cloudflare: ${what}: unexpected response (no result)`)
		return answer.result
	}

	const crosses = async (source: string, target: string, signal: AbortSignal): Promise<boolean> =>
		await s3.jurisdiction(source, signal) !== await s3.jurisdiction(target, signal)

	const copyWithin = async (source: string, target: string, key: string, signal: AbortSignal): Promise<void> => {
		const what = `CopyObject of ${key} into ${target}`
		const response = await s3.send({
			what,
			method: 'PUT',
			bucket: target,
			key,
			headers: {
				'x-amz-copy-source': `/${source}/${key.split('/').map(encodeURIComponent).join('/')}`,
				'x-amz-metadata-directive': 'COPY',
			},
		}, signal)
		if (!response.ok) return refused(what, response)
		// S3 may fail a copy after answering 200: the failure is then the body.
		if (/<Error[\s>]/.test(await response.text())) throw new Error(`cloudflare: R2 ${what} answered an error in its body`)
	}

	return {
		// A relocation goes to the hint, so an installation with a jurisdiction starts none.
		locationHint: relocation.dataJurisdiction === undefined ? relocation.locationHint ?? null : null,
		jurisdiction: relocation.dataJurisdiction ?? null,
		refusal(object) {
			if (object.size > R2_MAX_COPY_BYTES) return 'too_large'
			return signableKey(object.key) ? null : 'unaddressable'
		},

		bucketName(target, location) {
			if (location === null) return filesBucketRemote(target.appId, remoteEnv(target.env), null)
			return isFilesLocation(location) ? filesBucketRemote(target.appId, remoteEnv(target.env), location) : null
		},

		moveRefusal({ target, framework, source }) {
			if (framework === undefined || !servesObjectJurisdiction(framework)) return 'framework_without_jurisdiction'
			// Judged a day ahead (`mayLieOutside`), so that no exception ends between the switch and a deploy back.
			const held = [`durable_object:${target.appId}@${target.env}`, `r2_bucket:${source}`]
			return held.every((resource) => relocation.mayLieOutside?.(resource) === true) ? null : 'no_way_back'
		},

		async location(bucket, signal) {
			assertBucket(bucket)
			for (const jurisdiction of [null, ...(options.bucketJurisdictions ?? [])]) {
				const result = await readBucket(bucket, jurisdiction, signal)
				if (result === null) continue
				if (jurisdiction !== null) return jurisdiction
				const parsed = bucketSchema.safeParse(result)
				if (!parsed.success) throw new Error(`cloudflare: reading the R2 bucket ${bucket}: no location reported`)
				return parsed.data.location.toLowerCase()
			}
			return null
		},

		async create(bucket, location, signal) {
			assertBucket(bucket)
			if (isDataJurisdiction(location)) {
				// 409: the bucket exists in the jurisdiction the request names, and is left as it is.
				await cloudflareResult(options, `creating the R2 bucket ${bucket}`, bucketUrl(), {
					method: 'POST',
					json: { name: bucket },
					bucketJurisdiction: location,
					nullOn: 409,
					signal,
				})
				return
			}
			if (relocation.dataJurisdiction !== undefined) {
				// Refused for good, as a 403 of the storage: a relocation started before the setting must fail, not wait.
				throw new ProviderFilesRefusedError(
					`cloudflare: ${bucket} would be created outside this installation's data jurisdiction \`${relocation.dataJurisdiction}\``,
					403,
					null,
				)
			}
			if (!isLocationHint(location)) throw new Error(`cloudflare: ${JSON.stringify(location.slice(0, 20))} is not an R2 location hint`)
			// 409: the bucket exists, and stays where it is.
			await cloudflareResult(options, `creating the R2 bucket ${bucket}`, bucketUrl(), {
				method: 'POST',
				json: { name: bucket, locationHint: location },
				nullOn: 409,
				signal,
			})
		},

		async list(bucket, after, signal) {
			const what = `ListObjectsV2 of ${bucket}`
			const query: (readonly [string, string])[] = [['list-type', '2'], ['max-keys', '1000']]
			if (after !== null) query.push(['start-after', after])
			const response = await s3.send({ what, method: 'GET', bucket, query }, signal)
			if (response.status !== 200) return refused(what, response)
			const text = await response.text()
			return parseListing(text)
		},

		async copy(source, target, key, signal) {
			assertBucket(source)
			if (!(await crosses(source, target, signal))) return copyWithin(source, target, key, signal)
			for (let state = await stepAcross(source, target, key, null, signal); state !== null;) {
				const at = state
				try {
					state = await stepAcross(source, target, key, at, signal)
				} catch (error) {
					await abort(target, key, crossingSchema.parse(JSON.parse(at)).id, signal)
					throw error
				}
			}
		},

		async copyStep(source, target, key, state, signal) {
			assertBucket(source)
			if (await crosses(source, target, signal)) return stepAcross(source, target, key, state, signal)
			await copyWithin(source, target, key, signal)
			return null
		},

		head,

		async digest(bucket, key, range, signal) {
			const { offset, length } = range
			if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1) {
				throw new Error('cloudflare: a digest range is a non-negative offset and a positive length')
			}
			const lastByte = offset + length - 1
			const what = `GetObject of ${key} in ${bucket}, bytes ${offset}-${lastByte}`
			const response = await s3.send({ what, method: 'GET', bucket, key, headers: { range: `bytes=${offset}-${lastByte}` } }, signal)
			if (!response.ok) return refused(what, response)
			const contentRange = /^bytes (\d+)-(\d+)\/(?:\d+|\*)$/.exec(response.headers.get('content-range') ?? '')
			if (response.status !== 206 || contentRange?.[1] !== String(offset) || contentRange[2] !== String(lastByte) || response.body === null) {
				await response.body?.cancel()
				throw new Error(`cloudflare: R2 ${what} answered HTTP ${response.status} without exactly that range`)
			}
			const reader = response.body.getReader()
			const hash = createHash('sha256')
			let read = 0
			for (;;) {
				const chunk = await reader.read()
				if (chunk.done) break
				read += chunk.value.byteLength
				if (read > length) {
					await reader.cancel()
					break
				}
				hash.update(chunk.value)
			}
			if (read !== length) throw new Error(`cloudflare: R2 ${what} answered ${read > length ? 'more' : 'fewer'} bytes than the range`)
			return hash.digest('hex')
		},

		async seal(bucket, object, generation, signal) {
			if (!Number.isSafeInteger(generation) || generation <= 0) throw new Error('cloudflare: a seal needs a positive generation')
			const key = OPS_STATE_KEY(object)
			const what = `PutObject of ${key} in ${bucket}`
			// The record `@fabrika/app`'s maintenance barrier reads (`OpsPublishedState`): exactly a generation and a mode.
			const body = JSON.stringify({ generation, mode: 'inspect' })
			const response = await s3.send({ what, method: 'PUT', bucket, key, headers: { 'content-type': 'application/json' }, body }, signal)
			if (response.status !== 200) return refused(what, response)
			await response.body?.cancel()
		},

		bound,

		async eraseOutside(target, bucket, keys, signal) {
			const own = [null, ...LOCATION_HINTS].map((location) => filesBucketRemote(target.appId, remoteEnv(target.env), location))
			if (!own.includes(bucket)) {
				throw new ProviderFilesRefusedError(`cloudflare: ${bucket} is no files bucket of ${target.appId}@${target.env} outside`, 403, null)
			}
			const binding = await bound(target, signal)
			if (binding === null || binding === bucket) {
				throw new ProviderFilesRefusedError(`cloudflare: ${target.appId}@${target.env} binds ${binding ?? 'no files bucket'}`, 403, null)
			}
			if (await readBucket(bucket, null, signal) === null) return { gone: true }
			if (keys.length > 0) {
				await deleteOutside(bucket, keys.map((key) => ({ key })), signal)
				return { gone: false }
			}
			// R2 refuses to delete a bucket that holds an unfinished upload, which no listing of its objects shows.
			const listed = await outside.send({
				what: `ListMultipartUploads of ${bucket}`,
				method: 'GET',
				bucket,
				query: [['max-uploads', String(ERASE_STEP_UPLOADS)], ['uploads', '']],
			}, signal)
			if (listed.status !== 200) return refused(`ListMultipartUploads of ${bucket}`, listed)
			const uploads = parseUploads(await listed.text())
			await deleteOutside(bucket, uploads, signal)
			if (uploads.length > 0) return { gone: false }
			await cloudflareResult(options, `deleting the R2 bucket ${bucket}`, bucketUrl(bucket), {
				method: 'DELETE',
				nullOn: 404,
				bucketJurisdiction: null,
				signal,
			})
			return { gone: true }
		},
	}
}
