// The download a `ranges: true` kind makes of `readRange`: which bytes each `Range` and `If-Range` gets, over the same
// stores as `object-ranges.ts`.

import { fileReference } from '@fabrika/db/framework'
import { SQLITE_FRAMEWORK_MIGRATIONS } from '@fabrika/db/migrations-sqlite'
import { openSqlite } from '@fabrika/db/sqlite'
import { migrateSqlite } from '@fabrika/db/sqlite-migrate'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { bunSqliteStorage } from '../../../../db/src/sqlite-bun'
import { storedFiles, type StoredFileStatus } from '../../../../db/src/stored-files'
import { FileWork, StoredFileKinds } from '../../files/kinds'
import { FileDownload, fileResponse } from '../../files/treatment'
import { createCapabilityIssuer } from '../../implement/capability'
import { type Bucket, bytesOf, pattern } from './object-ranges'

const SIZE = 1200
const BYTES = pattern(SIZE)

const KINDS = [
	{ name: 'recordings', artifact: { types: ['video/mp4'], maxBytes: 4_194_304, ranges: true } },
	{ name: 'scanned', artifact: { types: ['video/mp4'], maxBytes: 4_194_304, ranges: true, scan: true } },
	{ name: 'clips', artifact: { types: ['video/mp4'], maxBytes: 4_194_304 } },
] as const

type KindName = (typeof KINDS)[number]['name']

interface FileOptions {
	readonly kind?: KindName
	readonly size?: number
	readonly digest?: boolean
	readonly status?: StoredFileStatus
	/** `false`: no scan has read the object, as for a file stored before its kind began to scan. */
	readonly scanned?: boolean
}

export interface RangeWorld {
	/** A file of `bytes`, live unless given another `status`; its row may record another `size` or no digest. */
	file(bytes: Uint8Array<ArrayBuffer>, options?: FileOptions): Promise<HeldFile>
}

export interface HeldFile {
	readonly key: string
	readonly tag: string
	/** The download endpoint's answer, as the framework makes it. */
	ask(headers?: Readonly<Record<string, string>>, method?: string): Promise<Response>
}

/** Downloads over `bucket`, with the file rows in SQLite. */
export async function rangeWorld(bucket: Bucket): Promise<RangeWorld> {
	const storage = bunSqliteStorage()
	await migrateSqlite({ exec: storage.sql.exec, transactionSync: (fn) => storage.transactionSync(fn) }, [
		{ bundle: 'fabrika', migrations: SQLITE_FRAMEWORK_MIGRATIONS },
	])
	const { authority } = createCapabilityIssuer()
	const files = storedFiles(() => ({ database: openSqlite(storage), capabilities: authority }))
	const kinds = new StoredFileKinds(KINDS, bucket.store, files, [], 0)
	return {
		file: async (bytes, { kind = 'recordings', size = bytes.byteLength, digest = true, status = 'live', scanned = true } = {}) => {
			const id = Bun.randomUUIDv7()
			const key = `${kind}/${id}`
			await files.stage({ id, kind, objectKey: key, contentType: 'video/mp4', name: 'a clip.mp4', request: 'request-1' })
			await bucket.place(key, bytes)
			const object = await bucket.store.read(key)
			await object?.body.cancel()
			const sha256 = createHash('sha256').update(bytes).digest('hex')
			storage.sql.exec(
				`update fabrika_files set status = ?, size = ?, sha256 = ?, object_version = ? where id = ?`,
				status,
				size,
				digest ? sha256 : null,
				kind === 'scanned' && scanned ? (object?.version ?? null) : null,
				id,
			).toArray()
			return {
				key,
				tag: `"${sha256}"`,
				ask: async (headers = {}, method = 'GET') => {
					const work = new FileWork({}, 'request-2')
					const meta = await files.find(id)
					if (meta === null) throw new Error('the file has no row')
					const reference = fileReference(meta, work.holder, true, false)
					const request = new Request('https://app.test/', { method, headers })
					const answer = await kinds.download(work, 'api.media.recording', kind, reference, request, (run) => run(undefined))
					return answer instanceof FileDownload ? fileResponse(answer, []) : answer
				},
			}
		},
	}
}

/** What tells one answer from another: the status, the range headers, and the bytes. */
export async function told(response: Response) {
	const header = (name: string) => response.headers.get(name)
	return {
		status: response.status,
		range: header('Content-Range'),
		length: header('Content-Length'),
		accept: header('Accept-Ranges'),
		bytes: await bytesOf(response.body ?? new Blob([]).stream()),
	}
}

const partial = (offset: number, end: number) => ({
	status: 206,
	range: `bytes ${offset}-${end}/${SIZE}`,
	length: String(end - offset + 1),
	accept: 'bytes',
	bytes: BYTES.slice(offset, end + 1),
})
const WHOLE = { status: 200, range: null, length: String(SIZE), accept: 'bytes', bytes: BYTES }

/** A download over the store: which bytes each `Range` and `If-Range` gets. */
export function describeRangeAnswers(label: string, open: () => Promise<Bucket>): void {
	describe(`a download of a ranges kind: ${label}`, () => {
		let opened: { readonly bucket: Bucket; readonly world: RangeWorld } | null = null
		const at = () => {
			if (opened === null) throw new Error('the bucket is not open')
			return opened
		}
		beforeAll(async () => {
			const bucket = await open()
			opened = { bucket, world: await rangeWorld(bucket) }
		})
		afterAll(async () => {
			await at().bucket.close?.()
		})

		test('one range answers 206 with those bytes; every form of it', async () => {
			for (const kind of ['recordings', 'scanned'] as const) {
				const file = await at().world.file(BYTES, { kind })
				const ask = async (range: string) => await told(await file.ask({ Range: range }))
				expect(await ask('bytes=0-0')).toEqual(partial(0, 0))
				expect(await ask('bytes=-500')).toEqual(partial(700, 1199))
				expect(await ask('bytes=-5000')).toEqual(partial(0, 1199))
				expect(await ask('bytes=0-')).toEqual(partial(0, 1199))
				expect(await ask('bytes=600-')).toEqual(partial(600, 1199))
				expect(await ask('bytes=600-99999999999999999999')).toEqual(partial(600, 1199))
				expect(await ask('Bytes= 5-9 ,')).toEqual(partial(5, 9))
			}
		})

		test('no range, several of them, and anything that is not one answer the whole file', async () => {
			const file = await at().world.file(BYTES)
			expect(await told(await file.ask())).toEqual(WHOLE)
			const others = ['bytes=0-0,5-9', 'bytes=0-0, -1', 'bytes=9-5', 'bytes=', 'bytes=-', 'bytes=a-b', 'bytes=1-2-3', 'bytes=0x1-5', 'items=0-5', '0-5']
			for (const range of others) {
				expect([range, await told(await file.ask({ Range: range }))]).toEqual([range, WHOLE])
			}
		})

		test('a range past the end answers 416 with the size', async () => {
			const file = await at().world.file(BYTES)
			for (const range of ['bytes=1200-', 'bytes=1200-1300', 'bytes=99999999999999999999-', 'bytes=-0']) {
				const answer = await file.ask({ Range: range })
				expect(await answer.json()).toMatchObject({ error: { type: 'range_not_satisfiable' } })
				expect([range, answer.status, answer.headers.get('Content-Range')]).toEqual([range, 416, `bytes */${SIZE}`])
			}
		})

		test('an empty file answers its whole to any range', async () => {
			const file = await at().world.file(new Uint8Array())
			for (const range of ['bytes=0-', 'bytes=0-0', 'bytes=-1', 'bytes=5-9']) {
				const answer = await told(await file.ask({ Range: range }))
				expect([range, answer.status, answer.range, answer.length, answer.bytes.byteLength]).toEqual([range, 200, null, '0', 0])
			}
		})

		test('the entity tag is the digest, and an If-Range that is not it asks for the whole file', async () => {
			const file = await at().world.file(BYTES)
			expect((await file.ask()).headers.get('ETag')).toBe(file.tag)
			expect((await file.ask({ Range: 'bytes=0-0' })).headers.get('ETag')).toBe(file.tag)
			expect(await told(await file.ask({ Range: 'bytes=0-9', 'If-Range': file.tag }))).toEqual(partial(0, 9))
			const old = `"${createHash('sha256').update('older bytes').digest('hex')}"`
			for (const condition of [old, `W/${file.tag}`, file.tag.replaceAll('"', ''), 'Wed, 21 Oct 2026 07:28:00 GMT', '']) {
				expect([condition, await told(await file.ask({ Range: 'bytes=0-9', 'If-Range': condition }))]).toEqual([condition, WHOLE])
			}
			// An If-Range that does not hold decides first: no 416 to a client whose part is of other bytes.
			expect(await told(await file.ask({ Range: 'bytes=9000-', 'If-Range': old }))).toEqual(WHOLE)
		})

		test('a file without a digest has no entity tag, and no If-Range holds for it', async () => {
			const file = await at().world.file(BYTES, { digest: false })
			expect((await file.ask()).headers.get('ETag')).toBeNull()
			expect(await told(await file.ask({ Range: 'bytes=0-9' }))).toEqual(partial(0, 9))
			expect(await told(await file.ask({ Range: 'bytes=0-9', 'If-Range': file.tag }))).toEqual(WHOLE)
		})

		test('a range of an object that is not the one its row records is an error, whether the object is shorter or longer', async () => {
			for (const size of [SIZE - 100, SIZE + 100]) {
				const file = await at().world.file(BYTES, { size })
				for (const range of ['bytes=0-9', 'bytes=-10', 'bytes=0-']) {
					await expect(file.ask({ Range: range })).rejects.toMatchObject({ name: 'ServerFault', reason: 'file_object_mismatch' })
				}
			}
		})

		test('a replaced object of a scanning kind answers no byte of any range', async () => {
			const file = await at().world.file(BYTES, { kind: 'scanned' })
			await at().bucket.place(file.key, pattern(SIZE, 7))
			await expect(file.ask({ Range: 'bytes=0-9' })).rejects.toMatchObject({ httpStatus: 409, type: 'file_not_ready' })
		})

		test('a file that is not live answers its state to every range, and nothing of its size', async () => {
			const states = [
				[{ status: 'quarantined' }, 'file_not_ready'],
				[{ status: 'pending' }, 'file_not_ready'],
				[{ status: 'rejected' }, 'file_rejected'],
				[{ scanned: false }, 'file_not_ready'],
			] as const
			for (const [state, type] of states) {
				const file = await at().world.file(BYTES, { kind: 'scanned', ...state })
				for (const range of ['bytes=1200-', 'bytes=0-0']) {
					const refused: unknown = await file.ask({ Range: range }).then(() => null, (error: unknown) => error)
					expect(refused).toMatchObject({ httpStatus: 409, type })
					expect(String(refused)).not.toContain(String(SIZE))
				}
			}
		})

		test('a kind without ranges, and a POST, answer the whole file and say nothing of ranges', async () => {
			const clip = await (await at().world.file(BYTES, { kind: 'clips' })).ask({ Range: 'bytes=0-9' })
			const taken = await (await at().world.file(BYTES)).ask({ Range: 'bytes=0-9' }, 'POST')
			for (const answer of [clip, taken]) {
				expect(answer.headers.get('ETag')).toBeNull()
				expect(await told(answer)).toEqual({ ...WHOLE, accept: 'none' })
			}
		})
	})
}
