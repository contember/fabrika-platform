import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseExportError, downloadDatabaseExport, EXPORT_WAIT_MS } from '../database-export'
import { exportZip } from './helpers/export-zip'

const BOOKMARK = '00000000-0000000d-0000514b-3cb6e436a46fa7186ef3448b43a40aa0'
const request = { accountId: 'account', namespaceId: 'namespace', objectName: 'application', bookmark: BOOKMARK, apiToken: 'the-token' }

let directory = ''
beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), 'database-export-'))
})
afterEach(async () => {
	await rm(directory, { recursive: true, force: true })
})

/** A body in chunks of `size`, so headers, signatures and descriptors fall across chunk borders. */
const body = (bytes: Uint8Array, size: number): ReadableStream<Uint8Array> => {
	let at = 0
	return new ReadableStream({
		pull(controller) {
			if (at >= bytes.length) return controller.close()
			controller.enqueue(bytes.slice(at, at + size))
			at += size
		},
	})
}

const answering = (...answers: (() => Response)[]) => {
	const calls: { url: URL; init: RequestInit }[] = []
	let clock = 0
	const deps = {
		fetch: (url: string, init: RequestInit) => {
			calls.push({ url: new URL(url), init })
			const answer = answers[Math.min(calls.length, answers.length) - 1]
			return answer === undefined ? Promise.reject(new Error('no answer')) : Promise.resolve(answer())
		},
		sleep: (ms: number) => {
			clock += ms
			return Promise.resolve()
		},
		now: () => clock,
	}
	return { calls, deps, waited: () => clock }
}

const failure = async (work: Promise<unknown>): Promise<string> => {
	try {
		await work
	} catch (error) {
		if (error instanceof DatabaseExportError) return error.code
		throw error
	}
	return 'none'
}

// Data that holds the signature a ZIP descriptor starts with, alone and with sizes that do not fit.
const database = Buffer.concat([Buffer.alloc(9000, 'database '), Buffer.from('504b0708', 'hex'), Buffer.alloc(40, 1), Buffer.from('504b0708', 'hex')])
const wal = Buffer.alloc(5000, 'wal ')
const whole = exportZip({ 'main.sqlite': database, 'main.sqlite-wal': wal, 'BOOKMARK.txt': `${BOOKMARK}\n` })

describe('downloadDatabaseExport', () => {
	test.each([1, 7, 23, 4096, 1 << 20])('writes both files as the archive holds them, read %d bytes at a time', async (size) => {
		const { calls, deps } = answering(() => new Response(body(whole, size)))
		const exported = await downloadDatabaseExport(request, directory, deps)
		expect(exported).toEqual({ path: join(directory, 'main.sqlite'), databaseBytes: database.length, walBytes: wal.length })
		expect(await readFile(join(directory, 'main.sqlite'))).toEqual(database)
		expect(await readFile(join(directory, 'main.sqlite-wal'))).toEqual(wal)
		expect(Object.fromEntries(calls[0]?.url.searchParams ?? [])).toEqual({
			durable_object_name: 'application',
			jurisdiction: 'none',
			bookmark: BOOKMARK,
		})
		expect(calls[0]?.init).toEqual({ headers: { authorization: 'Bearer the-token' }, redirect: 'manual' })
	})

	test('asks for an object in a jurisdiction there: elsewhere the name is another object', async () => {
		const { calls, deps } = answering(() => new Response(body(whole, 4096)))
		await downloadDatabaseExport({ ...request, jurisdiction: 'eu' }, directory, deps)
		expect(calls[0]?.url.searchParams.get('jurisdiction')).toBe('eu')
	})

	test('a body that ends cleanly at any earlier byte is a cut export and leaves no file', async () => {
		for (let length = 0; length < whole.length; length += length > whole.length - 600 ? 1 : 997) {
			const { deps } = answering(() => new Response(body(whole.subarray(0, length), 4096)))
			expect(await failure(downloadDatabaseExport(request, directory, deps))).toBe('export_cut')
		}
		expect(await readdir(directory)).toEqual([])
	})

	test('data that holds a descriptor with its own offset as the size does not end the entry', async () => {
		const forged = Buffer.alloc(24)
		forged.writeUInt32LE(0x08074b50, 0)
		forged.writeBigUInt64LE(9000n, 8)
		forged.writeBigUInt64LE(9000n, 16)
		const data = Buffer.concat([Buffer.alloc(9000, 'database '), forged, Buffer.alloc(500, 'more ')])
		const zip = exportZip({ 'main.sqlite': data, 'main.sqlite-wal': wal, 'BOOKMARK.txt': BOOKMARK })
		for (const size of [7, 4096, 1 << 20]) {
			await downloadDatabaseExport(request, directory, answering(() => new Response(body(zip, size))).deps)
			expect(await readFile(join(directory, 'main.sqlite'))).toEqual(data)
		}
	})

	test('a damaged byte of the database is a cut export', async () => {
		const damaged = Buffer.from(whole)
		damaged[2000] = (damaged[2000] ?? 0) ^ 1
		const { deps } = answering(() => new Response(body(damaged, 4096)))
		expect(await failure(downloadDatabaseExport(request, directory, deps))).toBe('export_cut')
	})

	test('an export Cloudflare marks incomplete, or one of another bookmark, is refused', async () => {
		const marked = exportZip({ 'main.sqlite': database, 'main.sqlite-wal': wal, 'INCOMPLETE.txt': 'The export could not read all of the history.' })
		const other = exportZip({ 'main.sqlite': database, 'main.sqlite-wal': wal, 'BOOKMARK.txt': '00000000-0000000c' })
		const unnamed = exportZip({ 'main.sqlite': database, 'main.sqlite-wal': wal })
		for (const archive of [marked, other, unnamed]) {
			const { deps } = answering(() => new Response(body(archive, 4096)))
			expect(await failure(downloadDatabaseExport(request, directory, deps))).toBe('export_incomplete')
		}
		expect(await readdir(directory)).toEqual([])
	})

	test('waits while the bookmark is not in cold storage, for the time a busy answer names', async () => {
		const { deps, waited } = answering(
			() => new Response('{}', { status: 409 }),
			() => new Response('{}', { status: 429, headers: { 'retry-after': '35' } }),
			() => new Response('{}', { status: 503 }),
			() => new Response(body(whole, 4096)),
		)
		await downloadDatabaseExport(request, directory, deps)
		expect(waited()).toBe(10_000 + 35_000 + 10_000)
	})

	test('stops waiting at its limit, and at once on a refusal', async () => {
		const busy = answering(() => new Response('{}', { status: 409 }))
		expect(await failure(downloadDatabaseExport(request, directory, busy.deps))).toBe('export_not_ready')
		expect(busy.waited()).toBeLessThan(EXPORT_WAIT_MS)
		for (const status of [302, 400, 401, 403, 404]) {
			const refused = answering(() => new Response('{}', { status }))
			expect(await failure(downloadDatabaseExport(request, directory, refused.deps))).toBe('export_refused')
			expect(refused.calls).toHaveLength(1)
		}
	})
})
