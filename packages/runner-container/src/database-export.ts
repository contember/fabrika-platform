// Downloads the database of one Durable Object as it was at a bookmark, from Cloudflare's export, onto this disk. The
// object is not asked and keeps serving: Cloudflare rebuilds the file from its own history of the object.
//
// Cloudflare cuts an export that is not read for 60 seconds, and buffers between it and the reader count as read. So the
// body goes to disk as fast as it comes and nothing else happens meanwhile; the file is checked and converted afterwards.

import type { DatabaseExportFailure, DatabaseExportJob } from '@fabrika/provider-cloudflare/runner'
import { open, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { type EntrySink, ExportArchive, ExportArchiveError } from './export-archive'

export interface DatabaseExportRequest {
	readonly accountId: string
	readonly namespaceId: string
	readonly objectName: string
	/** The export holds every write up to it and none after it. */
	readonly bookmark: string
	/** The jurisdiction the object is in; absent, none. */
	readonly jurisdiction?: DatabaseExportJob['objectJurisdiction']
	readonly apiToken: string
}

export interface DatabaseExportDeps {
	readonly fetch: (url: string, init: RequestInit) => Promise<Response>
	readonly sleep: (ms: number) => Promise<void>
	readonly now: () => number
}

/** The database's two files; SQLite reads them together through the first one. */
export interface ExportedDatabase {
	readonly path: string
	readonly databaseBytes: number
	readonly walBytes: number
}

export class DatabaseExportError extends Error {
	override readonly name = 'DatabaseExportError'
	constructor(readonly code: DatabaseExportFailure, message: string) {
		super(message)
	}
}

const API = 'https://api.cloudflare.com/client/v4'
const DATABASE = 'main.sqlite'
const WAL = 'main.sqlite-wal'
const BOOKMARK = 'BOOKMARK.txt'
const INCOMPLETE = 'INCOMPLETE.txt'
/** The two text entries are a line each. */
const TEXT_MAX_BYTES = 4096

/** 409: the bookmark is not in cold storage yet, seen for up to 82 s. 429 and 503: Cloudflare's export limits. */
const NOT_YET: readonly number[] = [409, 429, 503]
export const EXPORT_WAIT_MS = 15 * 60 * 1000
export const EXPORT_RETRY_MS = 10_000
const RETRY_AFTER_MAX_MS = 120_000

/** Downloads into `directory`, which must exist; a failed attempt leaves none of its files there. */
export async function downloadDatabaseExport(
	request: DatabaseExportRequest,
	directory: string,
	deps: DatabaseExportDeps,
): Promise<ExportedDatabase> {
	const body = await openExport(request, deps)
	const texts = new Map<string, string>()
	const archive = new ExportArchive(async (name) => {
		if (name === DATABASE || name === WAL) return await fileSink(join(directory, name))
		if (name === BOOKMARK || name === INCOMPLETE) return textSink((text) => texts.set(name, text))
		throw new ExportArchiveError('the export holds a file Cloudflare does not document')
	})
	const reader = body.getReader()
	try {
		for (;;) {
			const { done, value } = await reader.read()
			if (done) break
			await archive.write(value)
		}
		const entries = await archive.finish()
		const size = (name: string) => entries.find((entry) => entry.name === name)?.size
		const databaseBytes = size(DATABASE)
		const walBytes = size(WAL)
		if (texts.has(INCOMPLETE)) {
			throw new DatabaseExportError('export_incomplete', 'Cloudflare could not read the whole history of the object')
		}
		if (databaseBytes === undefined || texts.get(BOOKMARK)?.trim() !== request.bookmark) {
			throw new DatabaseExportError('export_incomplete', 'the export does not state the bookmark it was asked for')
		}
		// Without its log the file opens as an older database, and nothing in it says so.
		if (walBytes === undefined) throw new DatabaseExportError('export_incomplete', 'the export holds no log')
		return { path: join(directory, DATABASE), databaseBytes, walBytes }
	} catch (error) {
		// A body left open keeps one of the account's two export slots until Cloudflare's own cut.
		await reader.cancel().catch(() => {})
		await archive.abort()
		await Promise.all([DATABASE, WAL].map((name) => rm(join(directory, name), { force: true })))
		if (error instanceof DatabaseExportError) throw error
		if (error instanceof Error && 'code' in error && error.code === 'ENOSPC') {
			throw new DatabaseExportError('export_too_large', 'the disk is full')
		}
		// Never the transport's own error: it may quote the request.
		throw new DatabaseExportError('export_cut', error instanceof ExportArchiveError ? error.message : 'the download of the export broke off')
	}
}

async function openExport(request: DatabaseExportRequest, deps: DatabaseExportDeps): Promise<ReadableStream<Uint8Array>> {
	const url = new URL(
		`${API}/accounts/${encodeURIComponent(request.accountId)}/workers/durable_objects/namespaces/${encodeURIComponent(request.namespaceId)}/export`,
	)
	url.searchParams.set('durable_object_name', request.objectName)
	url.searchParams.set('jurisdiction', request.jurisdiction ?? 'none')
	url.searchParams.set('bookmark', request.bookmark)
	const deadline = deps.now() + EXPORT_WAIT_MS
	let last = 'no answer'
	for (;;) {
		const response = await deps.fetch(url.href, { headers: { authorization: `Bearer ${request.apiToken}` }, redirect: 'manual' }).catch(() => null)
		if (response?.status === 200 && response.body !== null) return response.body
		await response?.body?.cancel()
		if (response !== null && !NOT_YET.includes(response.status) && response.status < 500) {
			throw new DatabaseExportError('export_refused', `Cloudflare answered the export with ${response.status}`)
		}
		last = response === null ? 'no answer' : `${response.status}`
		const wait = retryAfter(response) ?? EXPORT_RETRY_MS
		if (deps.now() + wait >= deadline) throw new DatabaseExportError('export_not_ready', `the export was not ready in time (${last})`)
		await deps.sleep(wait)
	}
}

function retryAfter(response: Response | null): number | null {
	const seconds = Number(response?.headers.get('retry-after') ?? Number.NaN)
	return Number.isInteger(seconds) && seconds > 0 ? Math.min(seconds * 1000, RETRY_AFTER_MAX_MS) : null
}

async function fileSink(path: string): Promise<EntrySink> {
	const file = await open(path, 'w', 0o600)
	return {
		async write(bytes) {
			for (let at = 0; at < bytes.byteLength;) at += (await file.write(bytes, at)).bytesWritten
		},
		close: () => file.close(),
	}
}

function textSink(done: (text: string) => void): EntrySink {
	let text = ''
	return {
		write(bytes) {
			text += Buffer.from(bytes).toString('utf8')
			if (text.length > TEXT_MAX_BYTES) throw new ExportArchiveError('a text of the export is larger than Cloudflare documents')
			return Promise.resolve()
		},
		close() {
			done(text)
			return Promise.resolve()
		},
	}
}
