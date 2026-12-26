import { OPS_DUMP_KEY, parseOpsDumpManifest, parseOpsExportPartAck } from '@fabrika/auth-core'
import { type DatabaseExportJob, databaseExportPartsKey } from '@fabrika/provider-cloudflare/runner'
import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { copyFileSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runDatabaseExport } from '../export-job'
import { createExportHandler } from '../export-server'
import { exportZip } from './helpers/export-zip'

const BOOKMARK = '00000000-0000000d-0000514b-3cb6e436a46fa7186ef3448b43a40aa0'
const job: DatabaseExportJob = {
	dump: '0198c0de-0000-7000-8000-000000000001',
	accountId: 'abc123',
	namespaceId: 'a'.repeat(32),
	object: 'application',
	bookmark: BOOKMARK,
	databaseBytes: 1_000_000,
	contractDigest: `sha256:${'b'.repeat(64)}`,
	bucket: 'app-files',
	apiToken: 'the-token',
}

let workspace = ''
beforeEach(async () => {
	workspace = await mkdtemp(join(tmpdir(), 'export-job-'))
})
afterEach(async () => {
	await rm(workspace, { recursive: true, force: true })
})

/** The two files of a database whose last writes are only in its log, as Cloudflare's export holds them. */
async function databaseFiles(prepare: (database: Database) => void): Promise<Record<string, Uint8Array>> {
	const directory = await mkdtemp(join(tmpdir(), 'export-source-'))
	const database = new Database(join(directory, 'live'))
	try {
		database.run('PRAGMA journal_mode = WAL')
		database.run('CREATE TABLE people (id INTEGER PRIMARY KEY, name TEXT NOT NULL, boss INTEGER REFERENCES people(id))')
		database.run("INSERT INTO people VALUES (1, 'Ada', NULL)")
		database.run('PRAGMA wal_checkpoint(TRUNCATE)')
		prepare(database)
		copyFileSync(join(directory, 'live'), join(directory, 'main.sqlite'))
		copyFileSync(join(directory, 'live-wal'), join(directory, 'main.sqlite-wal'))
		return {
			'main.sqlite': await readFile(join(directory, 'main.sqlite')),
			'main.sqlite-wal': await readFile(join(directory, 'main.sqlite-wal')),
		}
	} finally {
		database.close()
		await rm(directory, { recursive: true, force: true })
	}
}

/** Cloudflare with one export answer per download, and R2 keeping what is put into it. */
function cloudflare(...exports: Uint8Array[]) {
	const stored = new Map<string, string>()
	const log: string[] = []
	const parts: Uint8Array[] = []
	let clock = 0
	return {
		stored,
		log,
		parts,
		deps: {
			workspace,
			now: () => clock,
			sleep: (ms: number) => {
				clock += ms
				return Promise.resolve()
			},
			freeBytes: () => Promise.resolve(2_000_000),
			log: (line: string) => {
				log.push(line)
			},
			fetch: (url: string, init?: RequestInit): Promise<Response> => {
				const { pathname, search } = new URL(url)
				const answer = (response: Response) => Promise.resolve(response)
				if (pathname.endsWith('/tokens/verify')) return answer(Response.json({ success: true, errors: [], result: { id: 'tokenid' } }))
				if (pathname.endsWith('/export')) {
					const archive = exports.shift()
					return answer(archive === undefined ? new Response('', { status: 400 }) : new Response(Uint8Array.from(archive)))
				}
				if (search === '?uploads=') return answer(new Response('<UploadId>up</UploadId>'))
				if (search.startsWith('?partNumber=')) {
					if (init?.body instanceof Uint8Array) parts.push(init.body)
					return answer(new Response(null, { headers: { etag: `"etag-${parts.length}"` } }))
				}
				if (search === '?uploadId=up') return answer(new Response('<CompleteMultipartUploadResult/>'))
				if (typeof init?.body === 'string') stored.set(pathname.replace('/app-files/', ''), init.body)
				return answer(new Response(null))
			},
		},
	}
}

describe('a database export job', () => {
	test('leaves the dump of the bookmark, its manifest and its parts in the bucket, and nothing on the disk', async () => {
		const files = await databaseFiles((database) => database.run("INSERT INTO people VALUES (2, 'Grace', 1)"))
		const { deps, stored, parts, log } = cloudflare(exportZip({ ...files, 'BOOKMARK.txt': BOOKMARK }))

		expect(await runDatabaseExport(job, deps)).toEqual({ state: 'succeeded' })

		const key = OPS_DUMP_KEY({ object: job.object, dump: job.dump, consistent: true }, 'manifest')
		const manifest = parseOpsDumpManifest(JSON.parse(stored.get(key) ?? 'null'))
		expect(manifest).toMatchObject({
			object: 'application',
			dump: job.dump,
			bookmark: BOOKMARK,
			consistent: true,
			contractDigest: job.contractDigest,
			tables: [{ name: 'people', rows: 2 }],
		})
		const acks: unknown = JSON.parse(stored.get(databaseExportPartsKey(job.object, job.dump)) ?? 'null')
		expect(Array.isArray(acks) ? acks.map((ack) => parseOpsExportPartAck(ack)?.uploaded.etag) : null).toEqual(['etag-1'])
		const [part] = parts
		if (part === undefined) throw new Error('no part was uploaded')
		expect(new TextDecoder().decode(Bun.gunzipSync(Uint8Array.from(part))).trim().split('\n')).toHaveLength(2)
		expect(await readdir(workspace)).toEqual([])
		expect(log.join('\n')).not.toContain('the-token')
	})

	test('reads an object and writes a bucket in the jurisdiction the job names', async () => {
		const files = await databaseFiles(() => {})
		const { deps } = cloudflare(exportZip({ ...files, 'BOOKMARK.txt': BOOKMARK }))
		const urls: URL[] = []
		const fetch = (url: string, init?: RequestInit): Promise<Response> => {
			urls.push(new URL(url))
			if (!url.endsWith('/r2/buckets/app-files')) return deps.fetch(url, init)
			const inside = new Headers(init?.headers).get('cf-r2-jurisdiction') === 'eu'
			return Promise.resolve(
				Response.json({ success: inside, errors: [], result: inside ? { name: 'app-files' } : null }, { status: inside ? 200 : 404 }),
			)
		}
		expect(await runDatabaseExport({ ...job, objectJurisdiction: 'eu', bucketJurisdiction: 'eu' }, { ...deps, fetch })).toEqual({ state: 'succeeded' })
		expect(urls.find((url) => url.pathname.endsWith('/export'))?.searchParams.get('jurisdiction')).toBe('eu')
		const stores = urls.map((url) => url.host).filter((host) => host.endsWith('r2.cloudflarestorage.com'))
		expect([...new Set(stores)]).toEqual(['abc123.eu.r2.cloudflarestorage.com'])
	})

	test('an incomplete export fails and writes nothing', async () => {
		const files = await databaseFiles(() => {})
		const { deps, stored, parts } = cloudflare(exportZip({ ...files, 'INCOMPLETE.txt': 'the WAL is too large' }))
		expect(await runDatabaseExport(job, deps)).toEqual({ state: 'failed', code: 'export_incomplete' })
		expect([stored.size, parts.length]).toEqual([0, 0])
	})

	test('a cut download starts again; three cut ones fail', async () => {
		const files = await databaseFiles(() => {})
		const whole = exportZip({ ...files, 'BOOKMARK.txt': BOOKMARK })
		const cut = whole.subarray(0, 5000)
		expect(await runDatabaseExport(job, cloudflare(cut, whole).deps)).toEqual({ state: 'succeeded' })
		expect(await runDatabaseExport(job, cloudflare(cut, cut, cut, whole).deps)).toEqual({ state: 'failed', code: 'export_cut' })
	})

	test('a row that references none, or a file that is no database, is a damaged export', async () => {
		const orphan = await databaseFiles((database) => {
			database.run('PRAGMA foreign_keys = OFF')
			database.run("INSERT INTO people VALUES (3, 'Nobody', 99)")
		})
		for (const files of [orphan, { 'main.sqlite': new Uint8Array(8192).fill(7), 'main.sqlite-wal': new Uint8Array(0) }]) {
			const { deps } = cloudflare(exportZip({ ...files, 'BOOKMARK.txt': BOOKMARK }))
			expect(await runDatabaseExport(job, deps)).toEqual({ state: 'failed', code: 'export_corrupt' })
		}
	})

	test('a log SQLite would skip, a part of it or a missing one never passes for a whole database', async () => {
		const files = await databaseFiles((database) => database.run("INSERT INTO people VALUES (2, 'Grace', 1)"))
		const database = files['main.sqlite'] ?? new Uint8Array(0)
		const log = files['main.sqlite-wal'] ?? new Uint8Array(0)
		const flipped = Uint8Array.from(log)
		flipped[100] = (flipped[100] ?? 0) ^ 1
		const run = (damaged: Record<string, Uint8Array>) => runDatabaseExport(job, cloudflare(exportZip({ ...damaged, 'BOOKMARK.txt': BOOKMARK })).deps)
		for (
			const damaged of [
				{ 'main.sqlite': database, 'main.sqlite-wal': flipped },
				{ 'main.sqlite': database, 'main.sqlite-wal': log.subarray(0, log.length - 10) },
				{ 'main.sqlite': new Uint8Array(0), 'main.sqlite-wal': log },
			]
		) {
			expect(await run(damaged)).toEqual({ state: 'failed', code: 'export_corrupt' })
		}
		expect(await run({ 'main.sqlite': database })).toEqual({ state: 'failed', code: 'export_incomplete' })
	})

	test('a database the disk cannot take is refused before anything is downloaded', async () => {
		const { deps } = cloudflare()
		expect(await runDatabaseExport({ ...job, databaseBytes: 1_500_000 }, deps)).toEqual({ state: 'failed', code: 'export_too_large' })
	})
})

describe("the container's export route", () => {
	const post = (body: unknown) => new Request('http://container/export', { method: 'POST', body: JSON.stringify(body) })
	const get = () => new Request('http://container/export')

	test('takes one job, answers its status, and refuses a second', async () => {
		const outcome = Promise.withResolvers<{ state: 'succeeded' }>()
		const handle = createExportHandler(() => outcome.promise)
		expect((await handle(get())).status).toBe(404)
		expect((await handle(post({ ...job, bucket: '../x' }))).status).toBe(400)
		expect((await handle(post(job))).status).toBe(202)
		expect(await (await handle(get())).json()).toEqual({ state: 'running' })
		expect((await handle(post(job))).status).toBe(409)
		outcome.resolve({ state: 'succeeded' })
		await Bun.sleep(0)
		expect(await (await handle(get())).json()).toEqual({ state: 'succeeded' })
	})

	test('a process that dies without an outcome loses the export', async () => {
		const handle = createExportHandler(() => Promise.reject(new Error('killed')))
		await handle(post(job))
		await Bun.sleep(0)
		expect(await (await handle(get())).json()).toEqual({ state: 'failed', code: 'export_lost' })
	})
})
