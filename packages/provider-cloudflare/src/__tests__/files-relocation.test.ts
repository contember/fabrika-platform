// The R2 primitives of a files bucket relocation (ADR-0070 §12) against a fake Cloudflare: the REST calls that name,
// create and locate buckets, the S3 calls signed with the credentials derived from the account token, and what each
// answer must look like. No request follows a redirect, and no error quotes the token or the derived secret.

import { sha256Hex, signRequest } from '@fabrika/aws-signing'
import { ProviderFilesRefusedError, type ProviderFilesRelocation } from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { createCloudflareControlProvider } from '../control'
import { createCloudflareFilesRelocation, CROSSING_PART_BYTES, CROSSING_STEP_PARTS, parseListing, R2_MAX_COPY_BYTES } from '../files-relocation'
import { OBJECT_JURISDICTION_SINCE } from '../jurisdiction-gate'

const ACCOUNT = '0123456789abcdef0123456789abcdef'
const TOKEN = 'cf-account-token-of-the-suite'
const TOKEN_ID = 'f1e2d3c4b5a69788f1e2d3c4b5a69788'
const API = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}`
const S3 = `https://${ACCOUNT}.r2.cloudflarestorage.com`
const SOURCE = 'prod-notes-files'
const TARGET = 'prod-notes-files-weur'
const KEY = 'attachments/0192f0c9-4d5e-7a10-9c3b-1f2e3d4c5b6a'

interface Sent {
	readonly method: string
	readonly url: string
	readonly headers: Headers
	readonly redirect: RequestRedirect | undefined
	readonly body: string | Uint8Array | null
}

type Answer = (request: Sent) => Response | null

const envelope = (result: unknown, status = 200): Response =>
	Response.json({ success: status < 300, result, errors: status < 300 ? [] : [{ code: 10000, message: 'refused' }] }, { status })

/** A fake Cloudflare: the account token verifies as `TOKEN_ID`, `answer` decides everything else, anything unanswered is a 500. */
function cloudflare(
	answer: Answer,
	verify: Answer = (request) => request.url === `${API}/tokens/verify` ? envelope({ id: TOKEN_ID, status: 'active' }) : null,
) {
	const sent: Sent[] = []
	const fetch = async (url: string, init: RequestInit): Promise<Response> => {
		const body = typeof init.body === 'string' || init.body instanceof Uint8Array ? init.body : null
		const request: Sent = { method: init.method ?? 'GET', url, headers: new Headers(init.headers), redirect: init.redirect, body }
		sent.push(request)
		return verify(request) ?? answer(request) ?? new Response('unanswered', { status: 500 })
	}
	const relocation = createCloudflareFilesRelocation({ accountId: ACCOUNT, apiToken: TOKEN, locationHint: 'weur', fetch })
	const s3Sent = () => sent.filter((request) => request.url.startsWith(S3))
	return { sent, s3Sent, relocation }
}

const signal = new AbortController().signal

/** The error `run` rejects with, which must name neither the token nor the S3 secret derived from it. */
async function failure(run: () => Promise<unknown>): Promise<string> {
	let message: string | null = null
	try {
		await run()
	} catch (error) {
		message = error instanceof Error ? error.message : String(error)
	}
	if (message === null) throw new Error('expected a failure')
	expect(message).not.toContain(TOKEN)
	expect(message).not.toContain(await sha256Hex(TOKEN))
	return message
}

const listing = (entries: readonly string[], truncated: boolean): Response =>
	new Response(
		`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${SOURCE}</Name>`
			+ `<IsTruncated>${truncated}</IsTruncated><MaxKeys>1000</MaxKeys><KeyCount>${entries.length}</KeyCount>${entries.join('')}</ListBucketResult>`,
		{ status: 200, headers: { 'content-type': 'application/xml' } },
	)

const entry = (key: string, size: number, etag: string): string =>
	`<Contents><Key>${key}</Key><LastModified>2026-12-01T10:00:00.000Z</LastModified><ETag>&quot;${etag}&quot;</ETag><Size>${size}</Size><StorageClass>STANDARD</StorageClass></Contents>`

describe('naming', () => {
	test('the files bucket at a location hint, or the one the environment was created with', () => {
		const { relocation } = cloudflare(() => null)
		expect(relocation.locationHint).toBe('weur')
		expect(R2_MAX_COPY_BYTES).toBe(5_368_709_120 - 5_242_880)
		expect(relocation.bucketName({ appId: 'notes', env: 'prod' }, null)).toBe(SOURCE)
		expect(relocation.bucketName({ appId: 'notes', env: 'prod' }, 'weur')).toBe(TARGET)
		expect(relocation.bucketName({ appId: 'notes', env: 'prod' }, 'mars')).toBeNull()
		expect(relocation.bucketName({ appId: 'notes', env: 'prod' }, 'WEUR')).toBeNull()
		expect(relocation.bucketName({ appId: 'a'.repeat(50), env: 'prod' }, 'weur')).toBeNull()
	})

	test("an installation's resource-name prefix comes before the environment in every bucket name", () => {
		const relocation = createCloudflareFilesRelocation({
			accountId: ACCOUNT,
			apiToken: TOKEN,
			locationHint: 'weur',
			namePrefix: 'stg-',
			fetch: async () => new Response(),
		})
		expect(relocation.bucketName({ appId: 'notes', env: 'prod' }, null)).toBe('stg-prod-notes-files')
		expect(relocation.bucketName({ appId: 'notes', env: 'prod' }, 'weur')).toBe('stg-prod-notes-files-weur')
	})

	test('a move needs a framework that reaches objects in the jurisdiction, and both exceptions for its way back', () => {
		const source = 'stage-notes-files'
		const refusal = (framework: string | undefined, ...excepted: string[]) =>
			createCloudflareFilesRelocation({
				accountId: ACCOUNT,
				apiToken: TOKEN,
				locationHint: undefined,
				dataJurisdiction: 'eu',
				mayLieOutside: (resource) => excepted.includes(resource),
				fetch: async () => new Response(),
			}).moveRefusal?.({ target: { appId: 'notes', env: 'stage' }, framework, source })
		const both = ['durable_object:notes@stage', `r2_bucket:${source}`]
		expect(refusal(OBJECT_JURISDICTION_SINCE, ...both)).toBeNull()
		for (const excepted of [[], ...both.map((resource) => [resource])]) expect(refusal(OBJECT_JURISDICTION_SINCE, ...excepted)).toBe('no_way_back')
		for (const framework of [undefined, '0.9.0-dev.112']) expect(refusal(framework, ...both)).toBe('framework_without_jurisdiction')
	})

	test('an installation without a hint relocates nothing', () => {
		const relocation = createCloudflareFilesRelocation({
			accountId: ACCOUNT,
			apiToken: TOKEN,
			locationHint: undefined,
			fetch: async () => new Response(),
		})
		expect(relocation.locationHint).toBeNull()
	})

	test('the control provider carries it, with its location hint', () => {
		const provider = createCloudflareControlProvider({
			accountId: ACCOUNT,
			apiToken: TOKEN,
			runnerKey: 'runner-key',
			locationHint: 'eeur',
			resolveSource: async () => ({ commitSha: 'a'.repeat(40) }),
			prepareClone: async (source) => ({ repoUrl: source.repoUrl }),
			startRun: async () => ({ state: 'succeeded' }),
			cancelRun: async () => {},
		})
		expect(provider.filesRelocation?.locationHint).toBe('eeur')
	})
})

describe('the REST API', () => {
	test('location: the bucket reports it, lowercased; a missing bucket is null', async () => {
		const { sent, relocation } = cloudflare((request) =>
			request.url === `${API}/r2/buckets/${SOURCE}`
				? envelope({ name: SOURCE, creation_date: '2025-01-01T00:00:00Z', location: 'WNAM' })
				: request.url === `${API}/r2/buckets/${TARGET}`
				? envelope(null, 404)
				: null
		)
		expect(await relocation.location(SOURCE, signal)).toBe('wnam')
		expect(await relocation.location(TARGET, signal)).toBeNull()
		expect(sent.every((request) => request.headers.get('authorization') === `Bearer ${TOKEN}` && request.redirect === 'manual')).toBe(true)
	})

	test('location: a bucket that reports none, or another refusal, fails', async () => {
		const { relocation } = cloudflare((request) =>
			request.url === `${API}/r2/buckets/${SOURCE}`
				? envelope({ name: SOURCE })
				: request.url === `${API}/r2/buckets/${TARGET}`
				? envelope(null, 403)
				: null
		)
		expect(await failure(() => relocation.location(SOURCE, signal))).toContain('no location reported')
		expect(await failure(() => relocation.location(TARGET, signal))).toContain('reading the R2 bucket')
	})

	test('create: posts the name and the hint; an existing bucket is left as it is', async () => {
		let exists = false
		const { sent, relocation } = cloudflare((request) => {
			if (request.method !== 'POST' || request.url !== `${API}/r2/buckets`) return null
			if (exists) return envelope(null, 409)
			exists = true
			return envelope({ name: TARGET, location: 'WEUR' })
		})
		await relocation.create(TARGET, 'weur', signal)
		await relocation.create(TARGET, 'weur', signal)
		const posts = sent.filter((request) => request.method === 'POST')
		expect(posts).toHaveLength(2)
		expect(JSON.parse(String(posts[0]?.body))).toEqual({ name: TARGET, locationHint: 'weur' })
		expect(posts[0]?.redirect).toBe('manual')
	})

	test('create: refuses a location that is no hint, and fails on any other refusal', async () => {
		const { sent, relocation } = cloudflare(() => envelope(null, 400))
		expect(await failure(() => relocation.create(TARGET, 'mars', signal))).toContain('not an R2 location hint')
		expect(sent).toHaveLength(0)
		expect(await failure(() => relocation.create(TARGET, 'weur', signal))).toContain('creating the R2 bucket')
	})

	test('a 4xx other than a timeout or a throttle is a refusal for good with its status and no code; 409 and 404 stay answers', async () => {
		const caught = async (run: () => Promise<unknown>): Promise<unknown> => {
			try {
				await run()
			} catch (error) {
				return error
			}
			throw new Error('expected a failure')
		}
		const refusing = (status: number) => cloudflare(() => envelope(null, status)).relocation
		const create = await caught(() => refusing(403).create(TARGET, 'weur', signal))
		expect(create).toBeInstanceOf(ProviderFilesRefusedError)
		expect(create).toMatchObject({ status: 403, code: null, message: `cloudflare: creating the R2 bucket ${TARGET} answered HTTP 403` })
		expect(await caught(() => refusing(401).location(SOURCE, signal))).toMatchObject({ status: 401, code: null })
		await refusing(409).create(TARGET, 'weur', signal)
		expect(await refusing(404).location(SOURCE, signal)).toBeNull()
		for (const status of [408, 429, 500]) {
			const error = await caught(() => refusing(status).create(TARGET, 'weur', signal))
			expect(error).toBeInstanceOf(Error)
			expect(error).not.toBeInstanceOf(ProviderFilesRefusedError)
		}
	})

	test('a redirect is never followed', async () => {
		const { sent, relocation } = cloudflare(() => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/' } }))
		expect(await failure(() => relocation.location(SOURCE, signal))).toContain('HTTP 302')
		expect(sent.every((request) => request.redirect === 'manual')).toBe(true)
		expect(sent.some((request) => request.url.startsWith('https://elsewhere.example'))).toBe(false)
	})
})

describe('S3 credentials', () => {
	test('the token id and the SHA-256 of the token sign every request, derived once', async () => {
		const { sent, s3Sent, relocation } = cloudflare((request) => request.url.startsWith(`${S3}/${SOURCE}?`) ? listing([], false) : null)
		await relocation.list(SOURCE, null, signal)
		await relocation.list(SOURCE, null, signal)
		expect(sent.filter((request) => request.url.includes('/tokens/verify'))).toHaveLength(1)
		const request = s3Sent()[0]
		if (request === undefined) throw new Error('no S3 request')
		const authorization = request.headers.get('authorization') ?? ''
		expect(authorization).toMatch(new RegExp(`^AWS4-HMAC-SHA256 Credential=${TOKEN_ID}/\\d{8}/auto/s3/aws4_request, SignedHeaders=`))
		expect(authorization).not.toContain(TOKEN)
		expect(request.headers.get('x-amz-content-sha256')).toBe(await sha256Hex(''))
		expect(request.redirect).toBe('manual')
		// The signature is the one of the derived secret: signing the same request at the same instant answers it.
		const stamp = request.headers.get('x-amz-date') ?? ''
		const at = new Date(
			`${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(9, 11)}:${stamp.slice(11, 13)}:${stamp.slice(13, 15)}Z`,
		)
		const expected = await signRequest(
			{ method: 'GET', origin: S3, path: `/${SOURCE}`, query: [['list-type', '2'], ['max-keys', '1000']] },
			{ accessKeyId: TOKEN_ID, secretAccessKey: createHash('sha256').update(TOKEN).digest('hex') },
			{ region: 'auto', service: 's3' },
			at,
			{ bodyDigestHeader: true },
		)
		expect(request.url).toBe(expected.url)
		expect(authorization).toBe(expected.headers.authorization)
	})

	test("a token the account does not own is verified as a user's", async () => {
		const { sent, relocation } = cloudflare(
			(request) => request.url.startsWith(`${S3}/`) ? listing([], false) : null,
			(request) =>
				request.url === `${API}/tokens/verify`
					? envelope(null, 401)
					: request.url === 'https://api.cloudflare.com/client/v4/user/tokens/verify'
					? envelope({ id: 'a0b1c2d3e4f5', status: 'active' })
					: null,
		)
		await relocation.list(SOURCE, null, signal)
		expect(sent.map((request) => request.url.split('?')[0])).toEqual([
			`${API}/tokens/verify`,
			'https://api.cloudflare.com/client/v4/user/tokens/verify',
			`${S3}/${SOURCE}`,
		])
		expect(sent[2]?.headers.get('authorization')).toContain('Credential=a0b1c2d3e4f5/')
	})

	test('a token that verifies as neither fails before anything is signed', async () => {
		const { s3Sent, relocation } = cloudflare(() => null, () => envelope(null, 401))
		expect(await failure(() => relocation.list(SOURCE, null, signal))).toContain('verifying the API token')
		expect(s3Sent()).toHaveLength(0)
	})

	test('refuses to copy an object above the documented limit, or one whose key cannot be addressed', () => {
		const { relocation } = cloudflare(() => null)
		const object = { key: 'photo/0192', size: R2_MAX_COPY_BYTES, etag: 'e', multipart: true }
		expect(relocation.refusal(object)).toBeNull()
		expect(relocation.refusal({ ...object, size: R2_MAX_COPY_BYTES + 1 })).toBe('too_large')
		expect(relocation.refusal({ ...object, key: 'photo/a b' })).toBe('unaddressable')
		expect(relocation.refusal({ ...object, key: '__fabrika/ops/application.json' })).toBeNull()
	})

	test('a key outside the unreserved characters is refused before anything is sent', async () => {
		const { sent, relocation } = cloudflare(() => null)
		for (const key of ['attachments/a b', 'attachments//a', '/attachments/a', 'attachments/../a', 'přílohy/a']) {
			expect(await failure(() => relocation.copy(SOURCE, TARGET, key, signal))).toContain('cannot be addressed over S3')
		}
		expect(sent).toHaveLength(0)
	})

	test('an S3 redirect is refused', async () => {
		const { relocation } = cloudflare(() => new Response(null, { status: 307, headers: { location: 'https://elsewhere.example/' } }))
		expect(await failure(() => relocation.head(SOURCE, KEY, signal))).toContain('redirect (HTTP 307)')
	})
})

describe('list', () => {
	test('one page: keys decoded, etags unquoted, a multipart etag recognised, truncation reported', async () => {
		const { s3Sent, relocation } = cloudflare(() =>
			listing([
				entry('__fabrika/ops/application.json', 52, '0cc175b9c0f1b6a831c399e269772661'),
				entry('attachments/a&amp;b&#x2F;c', 10_485_760, '9b2cf535f27731c974343645a3985328-2'),
			], true)
		)
		const page = await relocation.list(SOURCE, 'attachments/0', signal)
		expect(page).toEqual({
			truncated: true,
			objects: [
				{ key: '__fabrika/ops/application.json', size: 52, etag: '0cc175b9c0f1b6a831c399e269772661', multipart: false, modifiedAt: 1_796_119_200_000 },
				{ key: 'attachments/a&b/c', size: 10_485_760, etag: '9b2cf535f27731c974343645a3985328-2', multipart: true, modifiedAt: 1_796_119_200_000 },
			],
		})
		const url = new URL(s3Sent()[0]?.url ?? '')
		expect(url.pathname).toBe(`/${SOURCE}`)
		expect([...url.searchParams]).toEqual([['list-type', '2'], ['max-keys', '1000'], ['start-after', 'attachments/0']])
	})

	test('the last page', async () => {
		const { relocation } = cloudflare(() => listing([entry('a/b', 1, 'x')], false))
		expect((await relocation.list(SOURCE, null, signal)).truncated).toBe(false)
	})

	test('a listing that does not parse fails', async () => {
		const answers = [
			new Response('<ListBucketResult><Contents><Key>a</Key><Size>1</Size><ETag>x</ETag></Contents></ListBucketResult>'),
			listing(['<Contents><Key>a</Key><Size>-1</Size><ETag>x</ETag></Contents>'], false),
			listing(['<Contents><Key>a</Key><Key>b</Key><Size>1</Size><ETag>x</ETag></Contents>'], false),
			listing(['<Contents><Key>a&b</Key><Size>1</Size><ETag>x</ETag></Contents>'], false),
			listing(['<Contents><Key>a&bogus;</Key><Size>1</Size><ETag>x</ETag></Contents>'], false),
			listing(['<Contents><Key>a</Key><Size>1</Size><ETag></ETag></Contents>'], false),
			listing([], true),
			new Response('<Error><Code>AccessDenied</Code></Error>'),
		]
		for (const answer of answers) {
			const { relocation } = cloudflare(() => answer)
			await failure(() => relocation.list(SOURCE, null, signal))
		}
	})

	test('a refusal names its status and S3 code, never its message', async () => {
		const { relocation } = cloudflare(() =>
			new Response('<Error><Code>AccessDenied</Code><Message>the request quoted Credential=secret</Message></Error>', { status: 403 })
		)
		const message = await failure(() => relocation.list(SOURCE, null, signal))
		expect(message).toBe(`cloudflare: R2 ListObjectsV2 of ${SOURCE} answered HTTP 403 (AccessDenied)`)
	})

	test('a 4xx is a refusal for good with its status and S3 code, except a timeout or a throttle; a 5xx is not', async () => {
		const thrown = async (status: number, body: string): Promise<unknown> => {
			const { relocation } = cloudflare(() => new Response(body, { status }))
			try {
				await relocation.copy(SOURCE, TARGET, KEY, signal)
			} catch (error) {
				return error
			}
			throw new Error('expected a failure')
		}
		const forbidden = await thrown(403, '<Error><Code>AccessDenied</Code></Error>')
		expect(forbidden).toBeInstanceOf(ProviderFilesRefusedError)
		expect(forbidden).toMatchObject({ status: 403, code: 'AccessDenied' })
		expect(await thrown(400, 'not xml')).toMatchObject({ status: 400, code: null })
		for (const status of [408, 429, 500, 503]) {
			const error = await thrown(status, '<Error><Code>SlowDown</Code></Error>')
			expect(error).toBeInstanceOf(Error)
			expect(error).not.toBeInstanceOf(ProviderFilesRefusedError)
		}
	})
})

describe('copy', () => {
	test('a server-side copy into the target, metadata copied', async () => {
		const { s3Sent, relocation } = cloudflare(() => new Response('<CopyObjectResult><ETag>"x"</ETag></CopyObjectResult>'))
		await relocation.copy(SOURCE, TARGET, KEY, signal)
		const request = s3Sent()[0]
		expect(request?.method).toBe('PUT')
		expect(request?.url).toBe(`${S3}/${TARGET}/${KEY}`)
		expect(request?.headers.get('x-amz-copy-source')).toBe(`/${SOURCE}/${KEY}`)
		expect(request?.headers.get('x-amz-metadata-directive')).toBe('COPY')
		expect(request?.headers.get('authorization')).toContain('x-amz-copy-source;x-amz-date;x-amz-metadata-directive')
	})

	test('an error in a 200 body, or a refusal, fails', async () => {
		const inBody = cloudflare(() => new Response('<Error><Code>InternalError</Code></Error>'))
		expect(await failure(() => inBody.relocation.copy(SOURCE, TARGET, KEY, signal))).toContain('an error in its body')
		const refused = cloudflare(() => new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 }))
		expect(await failure(() => refused.relocation.copy(SOURCE, TARGET, KEY, signal))).toContain('HTTP 404 (NoSuchKey)')
	})
})

describe('head', () => {
	test('size, etag and both kinds of metadata, by lowercase name', async () => {
		const { s3Sent, relocation } = cloudflare(() =>
			new Response(null, {
				status: 200,
				headers: {
					'Content-Length': '1234',
					ETag: '"9b2cf535f27731c974343645a3985328-3"',
					'Content-Type': 'image/png',
					'Cache-Control': 'max-age=60',
					'Content-Disposition': 'inline',
					'Last-Modified': 'Tue, 01 Dec 2026 10:00:00 GMT',
					'X-Amz-Meta-Owner': 'a1',
					'x-amz-meta-scan': 'clean',
				},
			})
		)
		const head = await relocation.head(SOURCE, KEY, signal)
		expect(head).toEqual({
			key: KEY,
			size: 1234,
			etag: '9b2cf535f27731c974343645a3985328-3',
			multipart: true,
			httpMetadata: { 'content-type': 'image/png', 'cache-control': 'max-age=60', 'content-disposition': 'inline' },
			customMetadata: { owner: 'a1', scan: 'clean' },
		})
		expect(s3Sent()[0]?.method).toBe('HEAD')
		expect(s3Sent()[0]?.url).toBe(`${S3}/${SOURCE}/${KEY}`)
	})

	test('a missing object is null; another refusal fails', async () => {
		expect(await cloudflare(() => new Response(null, { status: 404 })).relocation.head(SOURCE, KEY, signal)).toBeNull()
		const forbidden = cloudflare(() => new Response(null, { status: 403 }))
		expect(await failure(() => forbidden.relocation.head(SOURCE, KEY, signal))).toContain('HTTP 403')
	})
})

describe('digest', () => {
	const bytes = new TextEncoder().encode('0123456789abcdefghij')
	const ranged = (from: number, to: number, body: Uint8Array<ArrayBuffer> = bytes.slice(from, to + 1), status = 206): Response =>
		new Response(body, { status, headers: { 'content-range': `bytes ${from}-${to}/${bytes.length}` } })

	test('the SHA-256 of exactly the range', async () => {
		const { s3Sent, relocation } = cloudflare(() => ranged(5, 14))
		const digest = await relocation.digest(SOURCE, KEY, { offset: 5, length: 10 }, signal)
		expect(digest).toBe(createHash('sha256').update(bytes.slice(5, 15)).digest('hex'))
		expect(s3Sent()[0]?.headers.get('range')).toBe('bytes=5-14')
		expect(s3Sent()[0]?.method).toBe('GET')
	})

	test('a whole object, another range, or another length fails', async () => {
		const whole = cloudflare(() => new Response(bytes, { status: 200 }))
		expect(await failure(() => whole.relocation.digest(SOURCE, KEY, { offset: 5, length: 10 }, signal))).toContain('HTTP 200')
		const other = cloudflare(() => ranged(4, 13))
		expect(await failure(() => other.relocation.digest(SOURCE, KEY, { offset: 5, length: 10 }, signal))).toContain('without exactly that range')
		const short = cloudflare(() => ranged(5, 14, bytes.slice(5, 12)))
		expect(await failure(() => short.relocation.digest(SOURCE, KEY, { offset: 5, length: 10 }, signal))).toContain('fewer bytes')
		const long = cloudflare(() => ranged(5, 14, bytes.slice(5, 18)))
		expect(await failure(() => long.relocation.digest(SOURCE, KEY, { offset: 5, length: 10 }, signal))).toContain('more bytes')
	})

	test('an empty or negative range is refused before anything is sent', async () => {
		const { sent, relocation } = cloudflare(() => null)
		await failure(() => relocation.digest(SOURCE, KEY, { offset: 0, length: 0 }, signal))
		await failure(() => relocation.digest(SOURCE, KEY, { offset: -1, length: 4 }, signal))
		expect(sent).toHaveLength(0)
	})
})

describe('seal', () => {
	test("writes the object's maintenance state as inspect at the generation", async () => {
		const { s3Sent, relocation } = cloudflare(() => new Response(null, { status: 200, headers: { etag: '"x"' } }))
		await relocation.seal(SOURCE, 'application', 42, signal)
		const request = s3Sent()[0]
		expect(request?.method).toBe('PUT')
		expect(request?.url).toBe(`${S3}/${SOURCE}/__fabrika/ops/application.json`)
		expect(request?.body).toBe('{"generation":42,"mode":"inspect"}')
		expect(request?.headers.get('content-type')).toBe('application/json')
		expect(request?.headers.get('x-amz-content-sha256')).toBe(await sha256Hex('{"generation":42,"mode":"inspect"}'))
	})

	test('an invalid object or generation is refused before anything is sent', async () => {
		const { sent, relocation } = cloudflare(() => null)
		await failure(() => relocation.seal(SOURCE, 'Application', 42, signal))
		await failure(() => relocation.seal(SOURCE, 'application', 0, signal))
		expect(sent).toHaveLength(0)
	})
})

describe('bound', () => {
	const scripts = `${API}/workers/scripts`
	const bound = (bindings: unknown[]): ProviderFilesRelocation =>
		cloudflare((request) =>
			request.url === `${scripts}/prod-notes-proxy/settings`
				? envelope({ bindings: [{ type: 'service', name: 'APP', service: 'prod-notes' }] })
				: request.url === `${scripts}/prod-notes/settings`
				? envelope({ bindings })
				: null
		).relocation

	test('the bucket the application Worker its proxy binds has as FABRIKA_FILES', async () => {
		const relocation = bound([
			{ type: 'r2_bucket', name: 'ASSETS', bucket_name: 'prod-notes-assets' },
			{ type: 'r2_bucket', name: 'FABRIKA_FILES', bucket_name: TARGET },
			{ type: 'secret_text', name: 'FABRIKA_FILES_KEY' },
		])
		expect(await relocation.bound({ appId: 'notes', env: 'prod' }, signal)).toBe(TARGET)
	})

	test('none bound is null', async () => {
		expect(await bound([{ type: 'plain_text', name: 'FABRIKA_FILES', text: 'x' }]).bound({ appId: 'notes', env: 'prod' }, signal)).toBeNull()
	})

	test("an application Worker's settings refused for good is a refusal with its status", async () => {
		const relocation = cloudflare((request) =>
			request.url === `${scripts}/prod-notes-proxy/settings`
				? envelope({ bindings: [{ type: 'service', name: 'APP', service: 'prod-notes' }] })
				: request.url === `${scripts}/prod-notes/settings`
				? envelope(null, 403)
				: null
		).relocation
		await expect(relocation.bound({ appId: 'notes', env: 'prod' }, signal)).rejects.toMatchObject({ name: 'ProviderFilesRefusedError', status: 403 })
	})

	test('a proxy that binds no application fails, so the caller can retry', async () => {
		const { relocation } = cloudflare(() => null)
		expect(await failure(() => relocation.bound({ appId: 'notes', env: 'prod' }, signal))).toContain('prod-notes-proxy')
	})
})

describe('into a data jurisdiction', () => {
	const EU = `https://${ACCOUNT}.eu.r2.cloudflarestorage.com`
	const MOVED = 'prod-notes-files-eu'
	const inEu = (request: Sent) => request.headers.get('cf-r2-jurisdiction') === 'eu'

	/** An account with `SOURCE` outside, holding `content` under `KEY`, and `MOVED` in `eu`; every write's body is kept. */
	function crossing(content: Uint8Array<ArrayBuffer>, override: Answer = () => null) {
		const written: { readonly headers: Headers; readonly body: Uint8Array }[] = []
		const sent: Sent[] = []
		const answer: Answer = (request) => {
			const url = new URL(request.url)
			if (request.url === `${API}/r2/buckets/${SOURCE}`) return inEu(request) ? envelope(null, 404) : envelope({ name: SOURCE, location: 'WNAM' })
			if (request.url === `${API}/r2/buckets/${MOVED}`) return inEu(request) ? envelope({ name: MOVED, location: 'WEUR' }) : envelope(null, 404)
			if (request.url === `${S3}/${SOURCE}/${KEY}`) {
				const headers = { etag: '"abc"', 'content-type': 'image/png', 'x-amz-meta-owner': 'u1', 'content-length': String(content.byteLength) }
				if (request.method === 'HEAD') return new Response(null, { headers })
				const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get('range') ?? '')
				if (range === null) return new Response(content, { headers })
				return new Response(content.slice(Number(range[1]), Number(range[2]) + 1), { status: 206 })
			}
			if (url.origin !== EU || url.pathname !== `/${MOVED}/${KEY}`) return null
			if (request.method === 'POST' && url.searchParams.has('uploads')) return new Response('<R><UploadId>up-1</UploadId></R>')
			if (request.method === 'PUT') {
				if (!(request.body instanceof Uint8Array)) throw new Error('a write without bytes')
				written.push({ headers: request.headers, body: request.body })
				return new Response(null, { headers: { etag: `"part-${written.length}"` } })
			}
			return request.method === 'POST' ? new Response('<CompleteMultipartUploadResult/>') : new Response(null, { status: 204 })
		}
		const relocation = createCloudflareFilesRelocation({
			accountId: ACCOUNT,
			apiToken: TOKEN,
			locationHint: 'weur',
			dataJurisdiction: 'eu',
			bucketJurisdictions: ['eu'],
			fetch: async (url, init) => {
				const body = typeof init.body === 'string' || init.body instanceof Uint8Array ? init.body : null
				const request: Sent = { method: init.method ?? 'GET', url, headers: new Headers(init.headers), redirect: init.redirect, body }
				sent.push(request)
				if (url === `${API}/tokens/verify`) return envelope({ id: TOKEN_ID, status: 'active' })
				return override(request) ?? answer(request) ?? new Response('unanswered', { status: 500 })
			},
		})
		return { relocation, sent, written }
	}

	const bytes = (length: number): Uint8Array<ArrayBuffer> => Uint8Array.from({ length }, (_, index) => (index * 31) % 251)

	test('the bucket has a name of its own, is created in the jurisdiction and reports it', async () => {
		const { relocation, sent } = crossing(bytes(1), (request) => request.method === 'POST' && request.url === `${API}/r2/buckets` ? envelope({}) : null)
		expect(relocation.jurisdiction).toBe('eu')
		expect(relocation.locationHint).toBeNull()
		expect(relocation.bucketName({ appId: 'notes', env: 'prod' }, 'eu')).toBe(MOVED)
		await relocation.create(MOVED, 'eu', signal)
		expect(sent[0]?.headers.get('cf-r2-jurisdiction')).toBe('eu')
		expect(sent[0]?.body).toBe(JSON.stringify({ name: MOVED }))
		expect(await relocation.location(MOVED, signal)).toBe('eu')
		expect(await relocation.location(SOURCE, signal)).toBe('wnam')
	})

	test('a small object crosses in one write with its metadata, and no CopyObject is asked for', async () => {
		const content = bytes(100)
		const { relocation, sent, written } = crossing(content)
		await relocation.copy(SOURCE, MOVED, KEY, signal)
		expect(written).toHaveLength(1)
		expect(written[0]?.body).toEqual(content)
		expect(written[0]?.headers.get('content-type')).toBe('image/png')
		expect(written[0]?.headers.get('x-amz-meta-owner')).toBe('u1')
		expect(sent.some((request) => request.headers.has('x-amz-copy-source'))).toBe(false)
		expect(sent.every((request) => request.redirect === 'manual')).toBe(true)
	})

	test('an empty object crosses', async () => {
		const { relocation, written } = crossing(bytes(0))
		await relocation.copy(SOURCE, MOVED, KEY, signal)
		expect(written[0]?.body.byteLength).toBe(0)
	})

	test('a larger object crosses in parts, in order, and the upload is completed with their etags', async () => {
		const content = bytes(CROSSING_PART_BYTES + 5)
		const { relocation, sent, written } = crossing(content)
		await relocation.copy(SOURCE, MOVED, KEY, signal)
		expect(written.map(({ body }) => body.byteLength)).toEqual([CROSSING_PART_BYTES, 5])
		expect(Buffer.concat(written.map(({ body }) => body)).equals(Buffer.from(content))).toBe(true)
		expect(sent.find((request) => new URL(request.url).searchParams.has('uploads'))?.headers.get('content-type')).toBe('image/png')
		expect(sent.at(-1)?.body).toBe(
			'<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>"part-1"</ETag></Part><Part><PartNumber>2</PartNumber><ETag>"part-2"</ETag></Part></CompleteMultipartUpload>',
		)
	})

	test('a large object crosses in bounded steps, each carried on from the state of the last, also after one that failed', async () => {
		const content = bytes(CROSSING_PART_BYTES * CROSSING_STEP_PARTS + 5)
		let fails = false
		const { relocation, sent, written } = crossing(content, () => fails ? new Response('', { status: 500 }) : null)
		const state = await relocation.copyStep?.(SOURCE, MOVED, KEY, null, signal) ?? null
		expect(written).toHaveLength(CROSSING_STEP_PARTS)
		fails = true
		expect(await failure(async () => relocation.copyStep?.(SOURCE, MOVED, KEY, state, signal))).toContain('HTTP 500')
		expect(sent.some(({ method }) => method === 'DELETE')).toBe(false)
		fails = false
		expect(await relocation.copyStep?.(SOURCE, MOVED, KEY, state, signal)).toBeNull()
		expect(Buffer.concat(written.map(({ body }) => body)).equals(Buffer.from(content))).toBe(true)
		expect(sent.filter((request) => new URL(request.url).searchParams.has('uploads'))).toHaveLength(1)
		// A state of another version of the object starts over.
		written.length = 0
		await relocation.copyStep?.(SOURCE, MOVED, KEY, JSON.stringify({ id: 'up-0', etag: 'older', parts: ['x'] }), signal)
		expect(written[0]?.body.byteLength).toBe(CROSSING_PART_BYTES)
		expect(sent.at(-1)?.url).toContain('uploadId=up-1')
	})

	test('an upload that is gone, completed with its answer lost or dropped, starts over and never ends the copy', async () => {
		const parts = CROSSING_STEP_PARTS + 1
		const content = bytes(CROSSING_PART_BYTES * (parts - 1) + 5)
		for (const stage of ['part', 'completion'] as const) {
			let gone = false
			const { relocation, sent, written } = crossing(content, (request) => {
				const url = new URL(request.url)
				if (!gone || url.searchParams.get('uploadId') !== 'up-1') return null
				if (stage === 'completion' && request.method === 'PUT') return null
				gone = false
				return new Response('<Error><Code>NoSuchUpload</Code></Error>', { status: 404 })
			})
			let state = await relocation.copyStep?.(SOURCE, MOVED, KEY, null, signal) ?? null
			gone = true
			written.length = 0
			for (let step = 0; state !== null && step < 5; step++) state = await relocation.copyStep?.(SOURCE, MOVED, KEY, state, signal) ?? null
			expect({ stage, state }).toEqual({ stage, state: null })
			expect(Buffer.concat(written.slice(-parts).map(({ body }) => body)).equals(Buffer.from(content))).toBe(true)
			expect(sent.filter((request) => new URL(request.url).searchParams.has('uploads'))).toHaveLength(2)
		}
		// Of an upload just opened, a 404 is the bucket's and ends the copy.
		const { relocation } = crossing(content, (request) => request.method === 'PUT' ? new Response('', { status: 404 }) : null)
		expect(await failure(async () => relocation.copyStep?.(SOURCE, MOVED, KEY, null, signal))).toContain('HTTP 404')
	})

	test('a part that fails aborts the upload and fails the copy', async () => {
		const { relocation, sent } = crossing(
			bytes(CROSSING_PART_BYTES + 5),
			(request) => request.method === 'PUT' && request.url.includes('partNumber=2') ? new Response('', { status: 500 }) : null,
		)
		expect(await failure(() => relocation.copy(SOURCE, MOVED, KEY, signal))).toContain('HTTP 500')
		expect(sent.at(-1)?.method).toBe('DELETE')
	})

	test('an object replaced since it was read is refused, not mixed', async () => {
		const { relocation, sent } = crossing(
			bytes(10),
			(request) => request.method === 'GET' && request.url.startsWith(S3) ? new Response('', { status: 412 }) : null,
		)
		expect(await failure(() => relocation.copy(SOURCE, MOVED, KEY, signal))).toContain('HTTP 412')
		expect(sent.some((request) => request.method === 'PUT')).toBe(false)
	})
})

describe('erasing what a move left outside', () => {
	const scripts = `${API}/workers/scripts`
	const ENVIRONMENT = { appId: 'notes', env: 'prod' }
	const MOVED = 'prod-notes-files-eu'

	/** An account with `SOURCE` outside, holding `keys` and the unfinished uploads `uploads`, while the application binds `bucket`. */
	function left(
		keys: readonly string[],
		options: { readonly uploads?: readonly string[]; readonly bucket?: string | null; readonly answer?: Answer } = {},
	) {
		const held = { keys: [...keys], uploads: [...options.uploads ?? []], exists: true }
		const fake = cloudflare((request) => {
			const url = new URL(request.url)
			const override = options.answer?.(request) ?? null
			if (override !== null) return override
			if (request.url === `${scripts}/prod-notes-proxy/settings`) {
				return envelope({ bindings: [{ type: 'service', name: 'APP', service: 'prod-notes' }] })
			}
			if (request.url === `${scripts}/prod-notes/settings`) {
				const bucket = options.bucket === undefined ? MOVED : options.bucket
				return envelope({ bindings: bucket === null ? [] : [{ type: 'r2_bucket', name: 'FABRIKA_FILES', bucket_name: bucket }] })
			}
			if (request.url === `${API}/r2/buckets/${SOURCE}`) {
				if (!held.exists) return envelope(null, 404)
				if (request.method === 'GET') return envelope({ name: SOURCE, location: 'WNAM' })
				if (held.keys.length + held.uploads.length > 0) return envelope(null, 409)
				held.exists = false
				return envelope({})
			}
			if (url.origin !== S3) return null
			if (url.searchParams.has('uploads')) {
				const uploads = held.uploads.map((id) => `<Upload><Key>${KEY}</Key><UploadId>${id}</UploadId></Upload>`).join('')
				return new Response(`<ListMultipartUploadsResult><IsTruncated>false</IsTruncated>${uploads}</ListMultipartUploadsResult>`)
			}
			if (request.method === 'GET') {
				const page = held.keys.slice(0, Number(url.searchParams.get('max-keys')))
				return listing(page.map((key) => entry(key, 1, 'a')), page.length < held.keys.length)
			}
			const upload = url.searchParams.get('uploadId')
			if (upload !== null) held.uploads = held.uploads.filter((id) => id !== upload)
			else held.keys = held.keys.filter((key) => url.pathname !== `/${SOURCE}/${key}`)
			return new Response(null, { status: 204 })
		})
		const erase = async (keys: readonly string[] = [], bucket = SOURCE) => {
			if (fake.relocation.eraseOutside === undefined) throw new Error('the provider erases no bucket')
			return await fake.relocation.eraseOutside(ENVIRONMENT, bucket, keys, signal)
		}
		return { ...fake, held, erase, deletes: () => fake.sent.filter(({ method }) => method === 'DELETE') }
	}

	test('exactly the named objects go, then the unfinished uploads, then the empty bucket', async () => {
		const keys = Array.from({ length: 12 }, (_, index) => `attachments/${index}`)
		const f = left([...keys, 'attachments/late'], { uploads: ['up-1', 'up-2'] })
		expect(await f.erase(keys)).toEqual({ gone: false })
		expect(f.held).toMatchObject({ keys: ['attachments/late'], uploads: ['up-1', 'up-2'], exists: true })
		// A repeated step finds them gone.
		expect(await f.erase(keys)).toEqual({ gone: false })
		expect(await f.erase()).toEqual({ gone: false })
		expect(f.held).toMatchObject({ uploads: [], exists: true })
		await expect(f.erase()).rejects.toMatchObject({ name: 'ProviderFilesRefusedError', status: 409 })
		expect(f.held).toMatchObject({ keys: ['attachments/late'], exists: true })
		expect(await f.erase(['attachments/late'])).toEqual({ gone: false })
		expect(await f.erase()).toEqual({ gone: true })
		expect(f.held.exists).toBe(false)
		// The answer was lost, or a person deleted it meanwhile: gone is gone.
		expect(await f.erase(keys)).toEqual({ gone: true })
	})

	test('only an answer that the bucket is not there reads as gone', async () => {
		const f = left(['attachments/a'], { answer: (request) => request.url === `${API}/r2/buckets/${SOURCE}` ? envelope(null) : null })
		expect(await failure(() => f.erase(['attachments/a']))).toContain('no result')
		expect(await failure(() => f.relocation.location(SOURCE, signal))).toContain('no result')
		expect(f.deletes()).toEqual([])
	})

	test('a listing says when each object was written', async () => {
		const written = '<LastModified>2027-01-02T03:04:05.678Z</LastModified>'
		const { objects } = parseListing(
			`<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>a</Key><Size>1</Size><ETag>"e"</ETag>${written}</Contents></ListBucketResult>`,
		)
		expect(objects).toEqual([{ key: 'a', size: 1, etag: 'e', multipart: false, modifiedAt: Date.UTC(2027, 0, 2, 3, 4, 5, 678) }])
	})

	test('no request of it names a jurisdiction, and none follows a redirect', async () => {
		const f = left(['attachments/a'])
		await f.erase(['attachments/a'])
		expect(await f.erase()).toEqual({ gone: true })
		expect(f.sent.some((request) => request.headers.has('cf-r2-jurisdiction') || request.url.includes('.eu.r2.'))).toBe(false)
		expect(f.sent.every(({ redirect }) => redirect === 'manual')).toBe(true)
		expect(f.deletes().map(({ url }) => url)).toEqual([`${S3}/${SOURCE}/attachments/a`, `${API}/r2/buckets/${SOURCE}`])
	})

	test('the bucket the application binds, one inside and one of another environment are refused with nothing deleted', async () => {
		const refusals: readonly (readonly [string, string | null])[] = [
			[SOURCE, SOURCE],
			[SOURCE, null],
			[MOVED, 'prod-notes-files-weur'],
			['stage-notes-files', MOVED],
			['prod-notes-assets', MOVED],
		]
		for (const [bucket, binds] of refusals) {
			const f = left(['attachments/a'], { bucket: binds })
			await expect(f.erase(['attachments/a'], bucket)).rejects.toMatchObject({ name: 'ProviderFilesRefusedError', status: 403 })
			expect({ bucket, deletes: f.deletes() }).toEqual({ bucket, deletes: [] })
		}
	})

	test('a refusal to delete an object or the bucket is one for good; a throttle is not', async () => {
		const answering = (status: number): Answer => (request) =>
			request.method === 'DELETE' && request.url.startsWith(S3) ? new Response('<Error><Code>AccessDenied</Code></Error>', { status }) : null
		await expect(left(['attachments/a'], { answer: answering(403) }).erase(['attachments/a'])).rejects.toMatchObject({
			status: 403,
			code: 'AccessDenied',
		})
		const throttled = left(['attachments/a'], { answer: answering(429) })
		expect(await failure(() => throttled.erase(['attachments/a']))).toContain('HTTP 429')
		const kept = left([], { answer: (request) => request.method === 'DELETE' ? envelope(null, 409) : null })
		await expect(kept.erase()).rejects.toMatchObject({ name: 'ProviderFilesRefusedError', status: 409 })
	})
})
