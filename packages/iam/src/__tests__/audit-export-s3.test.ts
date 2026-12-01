// The S3 sink against an in-memory bucket that keeps S3's rules for these requests: a PUT under `If-None-Match: *` is
// refused where the key exists, a list answers the keys after `start-after` in order, a page at a time. The exporter on
// SQLite writes through it, a lost answer included, and no line lands twice.

import type { AwsCredentialSource } from '@fabrika/aws-signing'
import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { AuditExporter } from '../audit-export/exporter'
import { authLogStatement } from '../db'
import { parseAuditExportConfig } from '../node/audit-export/config'
import { S3AuditSink } from '../node/audit-export/s3'
import { AuditExportRepository } from '../repositories/audit-export'
import { TestSqlDatabase } from './helpers/harness'
import { allMigrations } from './helpers/migrations'

const ORIGIN = 'https://fabrika-audit-123456789012.s3.eu-central-1.amazonaws.com'
const credentials: AwsCredentialSource = { current: () => Promise.resolve({ accessKeyId: 'AKIDEXAMPLE0000000', secretAccessKey: 'secret-key' }) }
const signal = new AbortController().signal

interface Sent {
	readonly method: string
	readonly url: URL
	readonly headers: Headers
	readonly body: string
	readonly redirect: RequestRedirect | undefined
}

/** A bucket in memory. `loseNextAnswer` stores the next PUT and then fails the request, as a timeout after it landed. */
class Bucket {
	readonly objects = new Map<string, string>()
	readonly sent: Sent[] = []
	pageSize = 1_000
	loseNextAnswer = false

	readonly fetch = (input: string, init: RequestInit): Promise<Response> => {
		const url = new URL(input)
		const headers = new Headers(init.headers)
		const body = typeof init.body === 'string' ? init.body : ''
		this.sent.push({ method: init.method ?? 'GET', url, headers, body, redirect: init.redirect })
		const key = url.pathname.slice(1)
		if (init.method === 'PUT') {
			if (headers.get('if-none-match') === '*' && this.objects.has(key)) return Promise.resolve(s3Error(412, 'PreconditionFailed'))
			this.objects.set(key, body)
			if (this.loseNextAnswer) {
				this.loseNextAnswer = false
				return Promise.reject(new Error('the answer was lost'))
			}
			return Promise.resolve(new Response('', { status: 200 }))
		}
		if (key === '') {
			const after = url.searchParams.get('start-after') ?? ''
			const from = Number(url.searchParams.get('continuation-token') ?? '0')
			const keys = [...this.objects.keys()].filter((name) => name.startsWith(url.searchParams.get('prefix') ?? '') && name > after).sort()
			const page = keys.slice(from, from + this.pageSize)
			const truncated = from + this.pageSize < keys.length
			const xml = `<ListBucketResult>${page.map((name) => `<Contents><Key>${name}</Key></Contents>`).join('')}<IsTruncated>${truncated}</IsTruncated>${
				truncated ? `<NextContinuationToken>${from + this.pageSize}</NextContinuationToken>` : ''
			}</ListBucketResult>`
			return Promise.resolve(new Response(xml, { status: 200 }))
		}
		const object = this.objects.get(key)
		return Promise.resolve(object === undefined ? s3Error(404, 'NoSuchKey') : new Response(object, { status: 200 }))
	}

	sink(): S3AuditSink {
		return new S3AuditSink({ region: 'eu-central-1', bucket: 'fabrika-audit-123456789012', prefix: 'iam/', credentials, fetch: this.fetch })
	}

	lines(): number[] {
		return [...this.objects.keys()].sort().flatMap((key) =>
			(this.objects.get(key) ?? '').split('\n').filter((line) => line !== '').map((line) => Number(JSON.parse(line).seq))
		)
	}
}

const s3Error = (status: number, code: string) =>
	new Response(`<Error><Code>${code}</Code><Message>arn:aws:iam::123 detail</Message></Error>`, { status })

describe('the S3 sink', () => {
	test('writes one object per append, keyed by its first seq, only where none is, signed, following no redirect', async () => {
		const bucket = new Bucket()
		await bucket.sink().append([{ seq: 7, text: '{"seq":7}' }, { seq: 8, text: '{"seq":8}' }], signal)
		const [put] = bucket.sent
		expect(put?.method).toBe('PUT')
		expect(put?.url.href).toBe(`${ORIGIN}/iam/00000000000000000007.jsonl`)
		expect(put?.body).toBe('{"seq":7}\n{"seq":8}\n')
		expect(put?.headers.get('if-none-match')).toBe('*')
		const digest = new Bun.CryptoHasher('sha256').update('{"seq":7}\n{"seq":8}\n').digest('base64')
		expect(put?.headers.get('x-amz-checksum-sha256')).toBe(digest)
		expect(put?.headers.get('x-amz-sdk-checksum-algorithm')).toBe('SHA256')
		expect(put?.headers.get('authorization')).toContain('/eu-central-1/s3/aws4_request')
		expect(put?.redirect).toBe('manual')
		expect(bucket.sink().identity).toBe('s3:eu-central-1:fabrika-audit-123456789012:iam/')
	})

	test('an object that is already there is refused, naming the error code and nothing of the message', async () => {
		const bucket = new Bucket()
		const sink = bucket.sink()
		await sink.append([{ seq: 1, text: '{"seq":1}' }], signal)
		const again = sink.append([{ seq: 1, text: '{"seq":1}' }], signal)
		await expect(again).rejects.toThrow('PutObject answered 412 (PreconditionFailed)')
		await expect(again).rejects.not.toThrow('arn:aws')
		expect(bucket.objects.get('iam/00000000000000000001.jsonl')).toBe('{"seq":1}\n')
	})

	test('reads back the last line of the last object after the known position, across pages; none after it is the known position', async () => {
		const bucket = new Bucket()
		bucket.pageSize = 2
		const sink = bucket.sink()
		for (const first of [1, 3, 6, 9]) {
			await sink.append([{ seq: first, text: `{"seq":${first}}` }, { seq: first + 1, text: `{"seq":${first + 1}}` }], signal)
		}
		expect(await sink.lastSequence(0, signal)).toBe(10)
		expect(await sink.lastSequence(4, signal)).toBe(10)
		const list = bucket.sent.filter((request) => request.method === 'GET' && request.url.pathname === '/').at(-1)
		expect(list?.url.searchParams.get('start-after')).toBe('iam/00000000000000000004.jsonl')
		expect(await sink.lastSequence(10, signal)).toBe(10)
		expect(await new Bucket().sink().lastSequence(0, signal)).toBe(0)
	})

	test('a bucket more than a thousand pages ahead of the known position is refused, not read back short', async () => {
		const bucket = new Bucket()
		bucket.pageSize = 1
		for (let seq = 1; seq <= 1_001; seq++) bucket.objects.set(`iam/${String(seq).padStart(20, '0')}.jsonl`, `{"seq":${seq}}\n`)
		await expect(bucket.sink().lastSequence(0, signal)).rejects.toThrow('more than 1000 pages')
		expect(await bucket.sink().lastSequence(1, signal)).toBe(1_001)
	})

	test('a bucket holding an object this export did not write is refused', async () => {
		const bucket = new Bucket()
		bucket.objects.set('iam/notes.txt', 'hello')
		await expect(bucket.sink().lastSequence(0, signal)).rejects.toThrow('did not write')
	})

	test('the exporter writes every row once, through an answer that was lost after the object landed', async () => {
		const sqlite = new Database(':memory:')
		sqlite.exec(allMigrations())
		const db = new TestSqlDatabase(sqlite)
		const repository = new AuditExportRepository(db)
		const bucket = new Bucket()
		const sink = bucket.sink()
		await repository.configure(sink.identity)
		for (let index = 0; index < 5; index++) {
			await authLogStatement(db, { requestId: `r${index}`, app: 'vozka', kind: 'authenticate', principalId: null, decision: 'allow' }).run()
		}
		const exporter = new AuditExporter({ repository, sink, holder: 'a' })
		bucket.loseNextAnswer = true
		await expect(exporter.pass(signal)).rejects.toThrow('the answer was lost')
		for (let pass = 0; pass < 10 && await exporter.pass(signal) === 'exported'; pass++);
		expect(bucket.lines()).toEqual([1, 2, 3, 4, 5])
		// The retried batch was never sent again: the read-back found it.
		expect(bucket.sent.filter((request) => request.method === 'PUT')).toHaveLength(1)
	})
})

describe('FABRIKA_IAM_AUDIT_EXPORT names an S3 bucket', () => {
	const role = { AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: '/v2/credentials/abc' }
	const value = { kind: 's3', region: 'eu-central-1', bucket: 'fabrika-audit-123456789012', prefix: 'iam/' }
	const parse = (raw: unknown) => () => parseAuditExportConfig({ ...role, FABRIKA_IAM_AUDIT_EXPORT: JSON.stringify(raw) })

	test('a bucket and a prefix boot; a dotted bucket, a prefix without its slash or one that climbs do not', () => {
		expect(parse(value)()).toEqual({ ...value, kind: 's3', credentialsPath: '/v2/credentials/abc' })
		expect(parse({ ...value, bucket: 'audit.example.com' })).toThrow('of another form (bucket)')
		expect(parse({ ...value, prefix: 'iam' })).toThrow('of another form (prefix)')
		expect(parse({ ...value, prefix: '../iam/' })).toThrow('of another form (prefix)')
	})
})
