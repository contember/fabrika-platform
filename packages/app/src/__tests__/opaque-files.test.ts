// The two options of a file kind that change what it admits and how it is read: `opaque: true`, whose files nobody
// verified, and `ranges: true`. What the contract refuses, that a kind without them is the kind it was, and what an
// opaque kind stores and hands out. `file-ranges.test.ts` shows its files to a client.

import { compileContract, defineContract, parseContractArtifact } from '@fabrika/app/contract'
import { fileReference } from '@fabrika/db/framework'
import { SQLITE_FRAMEWORK_MIGRATIONS } from '@fabrika/db/migrations-sqlite'
import { openSqlite } from '@fabrika/db/sqlite'
import { migrateSqlite } from '@fabrika/db/sqlite-migrate'
import { MemoryFileObjects } from '@fabrika/platform/testing'
import { describe, expect, test } from 'bun:test'
import { bunSqliteStorage } from '../../../db/src/sqlite-bun'
import { type StoredFiles, storedFiles } from '../../../db/src/stored-files'
import { type FileStateRead, FileWork, StoredFileKinds } from '../files/kinds'
import type { FileScanner, ScanVerdict } from '../files/scan'
import { FileDownload, fileResponse } from '../files/treatment'
import { createCapabilityIssuer } from '../implement/capability'
import { encryptedZip, wordDocument, zipOf } from './fixtures/scan-samples'

/** The artifact of a contract with one file kind, declared with `options`, however wrong they are. */
function kindOf(options: Readonly<Record<string, unknown>>) {
	const contract = defineContract({ app: 'media', dimensions: {}, actions: { 'media.read': 'Read' }, roles: {} }, (c) => {
		const kind = Reflect.apply(c.files, c, [{ maxBytes: 1024, ...options }])
		return { files: { media: kind }, health: c.health('/healthz') }
	})
	return compileContract(contract, {})
}

describe('an opaque kind in the contract', () => {
	test('has the one type that says nothing, and says it is opaque', () => {
		expect(kindOf({ opaque: true }).fileKinds?.['media']).toEqual({ types: ['application/octet-stream'], maxBytes: 1024, opaque: true })
		expect(kindOf({ opaque: true, scan: true, ranges: true }).fileKinds?.['media']).toEqual({
			types: ['application/octet-stream'],
			maxBytes: 1024,
			scan: true,
			opaque: true,
			ranges: true,
		})
	})

	test('names no types, is never inline, and is the only way to admit any bytes', () => {
		expect(() => kindOf({ opaque: true, types: ['video/mp4'] })).toThrow("files 'media': is opaque and names types")
		expect(() => kindOf({ opaque: true, types: [] })).toThrow("files 'media': is opaque and names types")
		expect(() => kindOf({ opaque: true, inline: true })).toThrow("files 'media': is opaque and names inline")
		expect(() => kindOf({ opaque: true, inline: false })).toThrow("files 'media': is opaque and names inline")
		expect(() => kindOf({ types: ['application/octet-stream'] })).toThrow("files 'media': admits 'application/octet-stream'")
		expect(() => kindOf({ types: ['video/mp4', 'application/octet-stream'] })).toThrow('allowed: opaque: true in place of types')
		expect(() => kindOf({})).toThrow("files 'media': admits no media type")
		expect(() => kindOf({ opaque: false })).toThrow("files 'media': admits no media type")
		expect(() => kindOf({ opaque: 'yes', types: ['video/mp4'] })).toThrow("files 'media': opaque is true or false")
		expect(() => kindOf({ ranges: 1, types: ['video/mp4'] })).toThrow("files 'media': ranges is true or false")
	})

	test('the artifact parser refuses an opaque kind of a verified type, or one that is shown', () => {
		const artifact = kindOf({ opaque: true })
		expect(() => parseContractArtifact(artifact)).not.toThrow()
		const typed = { ...artifact, fileKinds: { media: { types: ['text/html'], maxBytes: 1024, opaque: true as const } } }
		expect(() => parseContractArtifact(typed)).toThrow('an opaque kind has the one type application/octet-stream')
		const shown = {
			...artifact,
			fileKinds: { media: { types: ['application/octet-stream'], maxBytes: 1024, opaque: true as const, inline: true as const } },
		}
		expect(() => parseContractArtifact(shown)).toThrow('an inline kind admits only inert images and XML documents')
	})

	test('a kind that declares neither option carries neither, so its artifact is what it was before', () => {
		for (const options of [{}, { opaque: false }, { ranges: false }, { opaque: undefined, ranges: undefined }]) {
			expect(kindOf({ types: ['image/png'], scan: true, ...options }).fileKinds?.['media']).toEqual({ types: ['image/png'], maxBytes: 1024, scan: true })
		}
		expect(Object.keys(kindOf({ types: ['image/png'] }).fileKinds?.['media'] ?? {})).toEqual(['types', 'maxBytes'])
	})
})

const bytesOf = (text: string) => new TextEncoder().encode(text)

async function world() {
	const storage = bunSqliteStorage()
	await migrateSqlite({ exec: storage.sql.exec, transactionSync: (fn) => storage.transactionSync(fn) }, [
		{ bundle: 'fabrika', migrations: SQLITE_FRAMEWORK_MIGRATIONS },
	])
	const { authority } = createCapabilityIssuer()
	const verdicts = new Map<string, 'live' | 'rejected'>()
	const files: StoredFiles = {
		...storedFiles(() => ({ database: openSqlite(storage), capabilities: authority })),
		// The table takes a verdict only inside the scan job's lease, and no job runs here.
		promote: async (id) => verdicts.set(id, 'live').has(id),
		reject: async (id) => verdicts.set(id, 'rejected').has(id),
	}
	const store = new MemoryFileObjects()
	const artifact = { types: ['application/octet-stream'], maxBytes: 1024, opaque: true } as const
	const kinds = new StoredFileKinds(
		[
			{ name: 'originals', artifact },
			{ name: 'scanned', artifact: { ...artifact, scan: true } },
			{ name: 'pictures', artifact: { types: ['image/png'], maxBytes: 1024 } },
			{ name: 'documents', artifact: { types: ['application/msword'], maxBytes: 65536 } },
			{ name: 'ranged', artifact: { ...artifact, ranges: true } },
		],
		store,
		files,
		[],
		0,
	)
	const status = (id: string, next: string) => void storage.sql.exec(`update fabrika_files set status = ? where id = ?`, next, id).toArray()
	return { files, store, kinds, status, verdicts }
}

const ask = new Request('https://app.test/')
/** A read of a file's state outside any transaction. */
const alone: FileStateRead = (run) => run(undefined)

describe('the files of an opaque kind', () => {
	test('take any bytes, drop the type a client claims, and say so in the reference and in the store', async () => {
		const { kinds, store, files } = await world()
		const work = new FileWork({}, 'request-1')
		const uploads: [string | null, string][] = [
			['text/html', '<script>alert(1)</script>'],
			['image/svg+xml', '<svg onload="alert(1)"/>'],
			['video/mp4', 'MZ'],
			['not a type', 'x'],
			[null, 'no type at all'],
		]
		for (const [contentType, text] of uploads) {
			const reference = await kinds.receive(work, 'originals', { filename: 'a.html', contentType, body: new Blob([text]).stream() })
			expect(reference).toMatchObject({ name: 'a.html', type: 'application/octet-stream', opaque: true, size: text.length })
			const id = reference?.id ?? ''
			expect((await files.find(id))?.type).toBe('application/octet-stream')
			expect((await store.read(`originals/${id}`))?.contentType).toBe('application/octet-stream')
		}
		const put = await kinds.put(work, 'originals', bytesOf('<html>'), { type: 'text/html', name: 'b.html' })
		expect(put).toMatchObject({ type: 'application/octet-stream', opaque: true })
		// The size limit is the kind's, as on any other.
		await expect(kinds.receive(work, 'originals', { filename: 'big', contentType: null, body: new Blob([new Uint8Array(1025)]).stream() }))
			.rejects.toMatchObject({ httpStatus: 413 })
	})

	test('a kind that verifies its types still refuses a claim its bytes do not hold, and its reference says nothing', async () => {
		const { kinds } = await world()
		const work = new FileWork({}, 'request-1')
		const part = (contentType: string, bytes: Uint8Array<ArrayBuffer>) => ({ filename: 'a', contentType, body: new Blob([bytes]).stream() })
		for (const type of ['image/png', 'application/octet-stream']) {
			await expect(kinds.receive(work, 'pictures', part(type, bytesOf('MZ')))).rejects.toMatchObject({ httpStatus: 415 })
		}
		const png = await kinds.receive(work, 'pictures', part('image/png', Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)))
		expect(png?.type).toBe('image/png')
		expect(Object.keys(png ?? {})).not.toContain('opaque')
	})

	test('a file a kind verified before it became opaque is no longer served as that type', async () => {
		const { kinds, files, store, status } = await world()
		const id = Bun.randomUUIDv7()
		const bytes = bytesOf('<rss/>')
		await files.stage({
			id,
			kind: 'originals',
			objectKey: `originals/${id}`,
			contentType: 'application/rss+xml',
			name: 'feed.xml',
			request: 'request-0',
		})
		store.replace(`originals/${id}`, bytes, 'application/rss+xml')
		await files.written(id, { size: bytes.byteLength, sha256: 'a'.repeat(64) })
		status(id, 'live')
		const work = new FileWork({}, 'request-1')
		const meta = await files.find(id)
		if (meta === null) throw new Error('the file has no row')
		const reference = fileReference(meta, work.holder, true, kinds.binding(work).opaque(meta.kind))
		expect(reference).toMatchObject({ type: 'application/octet-stream', opaque: true })
		const answer = await kinds.download(work, 'api.originals.get', 'originals', reference, ask, alone)
		expect(answer instanceof FileDownload ? answer.contentType : answer).toBe('application/octet-stream')
		expect((await kinds.open(work, reference, {}, alone)).type).toBe('application/octet-stream')
	})

	test('a file kept from before its kind verified types keeps its type, and its reference says what the kind is', async () => {
		const { kinds } = await world()
		const work = new FileWork({}, 'request-1')
		const meta = {
			id: Bun.randomUUIDv7(),
			kind: 'pictures',
			name: 'a',
			type: 'application/octet-stream',
			size: 1,
			status: 'live',
			sha256: null,
		} as const
		const reference = fileReference(meta, work.holder, true, kinds.binding(work).opaque(meta.kind))
		expect(reference.type).toBe('application/octet-stream')
		expect(Object.keys(reference)).not.toContain('opaque')
	})

	test('a whole legacy Word document is stored and answered byte for byte', async () => {
		const { kinds, status } = await world()
		const work = new FileWork({}, 'request-1')
		const document = wordDocument()
		const part = { filename: 'letter.doc', contentType: 'application/msword', body: new Blob([document]).stream() }
		const reference = await kinds.receive(work, 'documents', part)
		status(reference?.id ?? '', 'live')
		expect(await kinds.open(work, reference, {}, alone)).toMatchObject({ type: 'application/msword', bytes: document })
	})

	test('every answer reads the state of its file once, through the connection its request gives', async () => {
		const { kinds, status } = await world()
		const work = new FileWork({}, 'request-1')
		const reference = await kinds.put(work, 'ranged', bytesOf('0123456789'), { type: 'text/plain' })
		let reads = 0
		// The file is live only inside this read, as one is that the request's own transaction just wrote into a column.
		const inside: FileStateRead = async (run) => {
			reads++
			status(reference.id, 'live')
			try {
				return await run(undefined)
			} finally {
				status(reference.id, 'pending')
			}
		}
		const statusOf = async (headers: Record<string, string>, method = 'GET') => {
			const request = new Request('https://app.test/', { method, headers })
			const answer = await kinds.download(work, 'api.originals.get', 'ranged', reference, request, inside)
			return (answer instanceof FileDownload ? fileResponse(answer, []) : answer).status
		}
		expect([await statusOf({}), await statusOf({ Range: 'bytes=2-4' }), await statusOf({ Range: 'bytes=99-' }), await statusOf({}, 'POST')])
			.toEqual([200, 206, 416, 200])
		expect((await kinds.open(work, reference, {}, inside)).size).toBe(10)
		expect(reads).toBe(5)
		// Outside of it the file is not ready, and a range past its end is told no more than that.
		const past = new Request('https://app.test/', { headers: { Range: 'bytes=99-' } })
		await expect(kinds.download(work, 'api.originals.get', 'ranged', reference, past, alone)).rejects.toMatchObject({ httpStatus: 409 })
	})

	test('a scan reads one that begins as a ZIP by the rules of an archive, and any other as it is', async () => {
		const { kinds, status, verdicts: decided } = await world()
		const scanner: FileScanner = {
			scan: async (objects, signal) => {
				const verdicts = new Map<string, ScanVerdict>()
				for (const object of objects) {
					const read = await object.open(signal).then((body) => new Response(body).arrayBuffer()).then(() => true, () => false)
					if (read) verdicts.set(object.id, { kind: 'clean' })
				}
				return { ok: true, verdicts }
			},
		}
		const work = new FileWork({}, 'request-1')
		const stored = async (bytes: Uint8Array<ArrayBuffer>): Promise<string> => {
			const reference = await kinds.put(work, 'scanned', bytes, { type: 'text/plain' })
			status(reference.id, 'quarantined')
			return reference.id
		}
		const locked = await stored(encryptedZip())
		const archive = await stored(zipOf([{ name: 'a.txt', bytes: 'hello' }]))
		const program = await stored(bytesOf('MZ and the rest'))
		await kinds.scanPass(scanner, { report: async () => {} }, new AbortController().signal)
		expect([...decided]).toEqual(expect.arrayContaining([[archive, 'live'], [program, 'live'], [locked, 'rejected']]))
	})
})
