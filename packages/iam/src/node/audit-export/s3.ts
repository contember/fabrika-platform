// The S3 sink (ADR-0094): each append is one object of JSON lines, in a bucket whose Object Lock (compliance mode) keeps
// every object for its default retention, which nobody shortens or removes, the account's root included. The AWS
// installation creates the bucket in its ceilings stack. Signed with `@fabrika/aws-signing`, no AWS SDK (ADR-0081).
//
// An object's key is its first line's `seq`, zero-padded so the keys sort in that order, and it is written only where no
// object has that key (`If-None-Match: *`): an append that landed and is sent again is refused instead of stored twice.
// The read-back lists the keys after the database's position and reads the last object's last line, so no timing is
// involved: this sink repeats no line.
//
// UNVERIFIED against an account: that S3 takes `x-amz-checksum-sha256` as the integrity header an Object Lock bucket
// requires on a PUT (its documentation names `Content-MD5` or `x-amz-sdk-checksum-algorithm`), and the conditional write
// on such a bucket.

import { type AwsCredentialSource, signRequest } from '@fabrika/aws-signing'
import type { AuditSink } from '../../audit-export/exporter'
import { type ExportLine, lineSequence } from '../../audit-export/record'

export interface S3SinkOptions {
	readonly region: string
	readonly bucket: string
	/** Ends with `/`; the export's objects are the bucket's keys under it. */
	readonly prefix: string
	readonly credentials: AwsCredentialSource
	/** Tests answer the requests here. */
	readonly fetch?: (input: string, init: RequestInit) => Promise<Response>
	readonly now?: () => Date
}

const REQUEST_TIMEOUT_SECONDS = 30
/** 20 digits hold every safe integer, so the keys sort as their numbers do. */
const KEY_DIGITS = 20
/** The most ListObjectsV2 pages one read-back reads (1,000 keys each); a bucket further ahead is refused, not guessed. */
const MAX_PAGES = 1_000

export class S3AuditSink implements AuditSink {
	readonly identity: string
	readonly maxLineBytes = 1024 * 1024
	readonly maxBatchLines = 1_000
	readonly maxBatchBytes = 5 * 1024 * 1024
	readonly callTimeoutSeconds = REQUEST_TIMEOUT_SECONDS
	readonly #options: S3SinkOptions
	readonly #fetch: (input: string, init: RequestInit) => Promise<Response>
	readonly #now: () => Date
	readonly #ownKey: RegExp

	constructor(options: S3SinkOptions) {
		this.identity = `s3:${options.region}:${options.bucket}:${options.prefix}`
		this.#options = options
		this.#fetch = options.fetch ?? ((input, init) => fetch(input, init))
		this.#now = options.now ?? (() => new Date())
		this.#ownKey = new RegExp(`^${options.prefix.replaceAll('/', '\\/')}(\\d{${KEY_DIGITS}})\\.jsonl$`)
	}

	async lastSequence(known: number, signal: AbortSignal): Promise<number> {
		let last: string | undefined
		let token: string | undefined
		for (let page = 0;; page++) {
			if (page === MAX_PAGES) throw new Error(`audit export: the bucket holds more than ${MAX_PAGES} pages of objects after the database's position`)
			const query: [string, string][] = [['list-type', '2'], ['prefix', this.#options.prefix], ['start-after', this.#key(known)]]
			if (token !== undefined) query.push(['continuation-token', token])
			const text = await (await this.#call('GET', '/', { query, signal })).text()
			for (const key of xmlValues(text, 'Key')) {
				if (!this.#ownKey.test(key)) throw new Error('audit export: the bucket holds an object this export did not write')
				last = key
			}
			if (xmlValues(text, 'IsTruncated')[0] !== 'true') break
			token = xmlValues(text, 'NextContinuationToken')[0]
			if (token === undefined) throw new Error('audit export: S3 answered a truncated list without a continuation token')
		}
		if (last === undefined) return known
		const body = await (await this.#call('GET', `/${last}`, { signal })).text()
		const lines = body.split('\n').filter((line) => line !== '')
		const final = lines[lines.length - 1]
		if (final === undefined) throw new Error('audit export: the bucket holds an empty object')
		return lineSequence(final)
	}

	async append(lines: readonly ExportLine[], signal: AbortSignal): Promise<void> {
		const first = lines[0]
		if (first === undefined) return
		const body = lines.map((line) => `${line.text}\n`).join('')
		const checksum = Buffer.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body)))).toString('base64')
		await this.#call('PUT', `/${this.#key(first.seq)}`, {
			headers: {
				'content-type': 'application/x-ndjson',
				'if-none-match': '*',
				'x-amz-sdk-checksum-algorithm': 'SHA256',
				'x-amz-checksum-sha256': checksum,
			},
			body,
			signal,
		})
	}

	#key(seq: number): string {
		return `${this.#options.prefix}${String(seq).padStart(KEY_DIGITS, '0')}.jsonl`
	}

	async #call(
		method: 'GET' | 'PUT',
		path: string,
		request: {
			readonly query?: readonly (readonly [string, string])[]
			readonly headers?: Readonly<Record<string, string>>
			readonly body?: string
			readonly signal: AbortSignal
		},
	): Promise<Response> {
		const { region, bucket } = this.#options
		const signed = await signRequest(
			{
				method,
				origin: `https://${bucket}.s3.${region}.amazonaws.com`,
				path,
				...(request.query === undefined ? {} : { query: request.query }),
				...(request.headers === undefined ? {} : { headers: request.headers }),
				...(request.body === undefined ? {} : { body: request.body }),
			},
			await this.#options.credentials.current(),
			{ region, service: 's3' },
			this.#now(),
			{ bodyDigestHeader: true },
		)
		// A signed request: never follow a redirect (the root CLAUDE.md's rule for credentialed requests).
		const response = await this.#fetch(signed.url, {
			method,
			headers: signed.headers,
			...(request.body === undefined ? {} : { body: request.body }),
			redirect: 'manual',
			signal: AbortSignal.any([request.signal, AbortSignal.timeout(REQUEST_TIMEOUT_SECONDS * 1000)]),
		})
		if (response.status !== 200) {
			// The error's code alone: a message may quote the request.
			const code = xmlValues(await response.text(), 'Code')[0] ?? 'unknown'
			const what = method === 'PUT' ? 'PutObject' : path === '/' ? 'ListObjectsV2' : 'GetObject'
			throw new Error(`audit export: S3 ${what} answered ${response.status} (${/^[A-Za-z]{1,64}$/.test(code) ? code : 'unknown'})`)
		}
		return response
	}
}

/** The text of every `<name>` element of an S3 answer. The values read here (keys of this export, flags, tokens) carry no markup. */
function xmlValues(xml: string, name: string): string[] {
	return [...xml.matchAll(new RegExp(`<${name}>([^<]*)</${name}>`, 'g'))].map((match) => match[1] ?? '')
}
