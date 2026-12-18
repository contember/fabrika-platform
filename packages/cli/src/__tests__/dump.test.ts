import { dumpSqliteFile } from '@fabrika/app/dump'
import { sha256Hex } from '@fabrika/auth-core'
import type { DataDumpDto } from '@fabrika/control-contract'
import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runControlCli } from '../control.js'
import { downloadDump, dumpInput } from '../dump.js'

const LINK = 'https://proxy.app-prg1.zerops.io/api/rest/public/backup/download?token=link-secret'
const BODY = new TextEncoder().encode('PK\u0003\u0004 a zip of pg_dump files')
const BACKUP_ID = '01a2513b-5ed7-70f6-b9f8-f7a6f2d2aa05'
const DATA_LINK = 'https://acct.r2.cloudflarestorage.com/bucket/data?X-Amz-Signature=data-secret'
const MANIFEST_LINK = 'https://acct.r2.cloudflarestorage.com/bucket/manifest?X-Amz-Signature=manifest-secret'
const CONTROL_ENV = { FABRIKA_CONTROL_URL: 'https://control.example', FABRIKA_CONTROL_KEY: 'px_test' } as const

const dto = (overrides: Partial<DataDumpDto> = {}): DataDumpDto => ({
	url: LINK,
	store: 'db',
	namespaceId: null,
	shared: false,
	backup: '2026-12-05 09:00:06',
	takenAt: '2026-12-05T09:00:06.000Z',
	bytes: BODY.byteLength,
	fresh: false,
	format: 'a zip of one pg_dump custom-format file per database',
	...overrides,
})

const realFetch = globalThis.fetch
const asFetch = (handler: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>): typeof fetch =>
	Object.assign(handler, { preconnect: realFetch.preconnect })

let dir = ''
const scratch = async (): Promise<string> => {
	dir = await mkdtemp(join(tmpdir(), 'fabrika-dump-'))
	return dir
}
afterEach(async () => {
	globalThis.fetch = realFetch
	if (dir !== '') await rm(dir, { recursive: true, force: true })
	dir = ''
})

describe('dumpInput', () => {
	test('one installation database, or one application environment', () => {
		expect(dumpInput({ store: 'db', fresh: false })).toEqual({ kind: 'installation', store: 'db' })
		expect(dumpInput({ app: 'crm', env: 'prod', fresh: true })).toEqual({ kind: 'environment', appId: 'crm', env: 'prod', fresh: true })
		expect(() => dumpInput({ store: 'db', app: 'crm', fresh: false })).toThrow('takes no --app or --env')
		expect(() => dumpInput({ app: 'crm', fresh: false })).toThrow('dump needs --store=<name>, or --app=<id> with --env=<name>')
		expect(dumpInput({ app: 'crm', env: 'prod', backup: BACKUP_ID, fresh: false })).toEqual({
			kind: 'environment',
			appId: 'crm',
			env: 'prod',
			backup: BACKUP_ID,
		})
		expect(() => dumpInput({ app: 'crm', env: 'prod', backup: BACKUP_ID, fresh: true })).toThrow('takes no --fresh')
		expect(() => dumpInput({ store: 'db', backup: BACKUP_ID, fresh: false })).toThrow('not --store')
	})
})

describe('downloadDump', () => {
	test('writes a new 0600 file without following a redirect, and leaves no partial file', async () => {
		const out = join(await scratch(), 'db.zip')
		const seen: RequestInit[] = []
		const { dump, written } = await downloadDump(out, async () => dto(), async (url, init) => {
			expect(url).toBe(LINK)
			seen.push(init)
			return new Response(BODY, { headers: { 'content-type': 'application/zip' } })
		})
		expect(dump.store).toBe('db')
		expect(written).toEqual({ path: out, bytes: BODY.byteLength })
		expect(new Uint8Array(await readFile(out))).toEqual(BODY)
		expect((await stat(out)).mode & 0o777).toBe(0o600)
		expect(seen).toEqual([{ redirect: 'manual' }])
		expect(await readdir(dir)).toEqual(['db.zip'])
	})

	test('refuses an existing file, or a partial one an earlier run left, before Control is asked', async () => {
		const root = await scratch()
		for (const [name, words] of [['db.zip', 'is never overwritten'], ['db.zip.partial', 'broke off: remove it']] as const) {
			await writeFile(join(root, name), 'an earlier copy')
			let asked = false
			await expect(downloadDump(join(root, 'db.zip'), async () => {
				asked = true
				return dto()
			}, async () => new Response(BODY))).rejects.toThrow(words)
			expect(asked).toBe(false)
			expect(await readFile(join(root, name), 'utf8')).toBe('an earlier copy')
			await rm(join(root, name))
		}
	})

	test('a refused link, a redirect, a short or a broken body leaves no file and names no link', async () => {
		const answers: [() => Response, string][] = [
			[() => new Response('expired', { status: 401 }), 'answered 401; the link works once'],
			[() => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/' } }), 'answered 302'],
			[() => new Response(BODY.slice(0, 4), { headers: { 'content-length': String(BODY.byteLength) } }), `ended at 4 bytes of ${BODY.byteLength}`],
			[
				() => new Response(new ReadableStream({ pull: (controller) => controller.error(new Error(`socket closed for ${LINK}`)) })),
				'broke off after 0 bytes',
			],
		]
		for (const [answer, words] of answers) {
			const out = join(await scratch(), 'db.zip')
			const error = await downloadDump(out, async () => dto(), async () => answer()).catch((caught: unknown) => caught)
			expect(String(error)).toContain(words)
			expect(String(error)).not.toContain('link-secret')
			expect(await readdir(dir)).toEqual([])
			await rm(dir, { recursive: true, force: true })
		}
	})
})

describe('fabrika control dump', () => {
	test('asks Control with the key, downloads the link, and prints the file, never the link', async () => {
		const out = join(await scratch(), 'notes.zip')
		const sent: { url: string; authorization: string | null; body: unknown }[] = []
		globalThis.fetch = asFetch(async (input, init) => {
			const url = String(input)
			if (url === LINK) {
				expect(new Headers(init?.headers).get('authorization')).toBeNull()
				return new Response(BODY)
			}
			sent.push({ url, authorization: new Headers(init?.headers).get('authorization'), body: JSON.parse(String(init?.body)) })
			return Response.json({ result: dto({ store: 'postgres', shared: true, namespaceId: 'apps-prod', fresh: true }) })
		})
		const lines: string[] = []
		const warnings: string[] = []
		const info = console.info
		const warn = console.warn
		console.info = (...args: unknown[]) => void lines.push(args.join(' '))
		console.warn = (...args: unknown[]) => void warnings.push(args.join(' '))
		try {
			await runControlCli('dump', ['--app=notes', '--env=prod', '--fresh', `--out=${out}`], undefined, CONTROL_ENV)
		} finally {
			console.info = info
			console.warn = warn
		}
		expect(sent).toHaveLength(1)
		expect(sent[0]?.url).toBe('https://control.example/api/rpc')
		expect(sent[0]?.authorization).toBe('Bearer px_test')
		expect(sent[0]?.body).toMatchObject({ method: 'data.dump', input: { kind: 'environment', appId: 'notes', env: 'prod', fresh: true } })
		expect(lines).toEqual([`${out}\t${BODY.byteLength}\tpostgres\t2026-12-05 09:00:06\t2026-12-05T09:00:06.000Z`])
		expect(warnings.join('\n')).toContain("postgres is the namespace's shared database")
		expect([...lines, ...warnings].join('\n')).not.toContain('link-secret')
	})
})

describe('fabrika control dump --backup', () => {
	/** A consistent dump of a small SQLite file, as an object's export writes it. */
	const backupOf = async (directory: string) => {
		const source = join(directory, 'source.sqlite')
		const database = new Database(source, { create: true })
		database.run('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)')
		database.run(`INSERT INTO notes (id, body) VALUES (1, 'kept at T'), (7, 'also kept')`)
		database.close()
		const dumped = await dumpSqliteFile(source, `sha256:${'b'.repeat(64)}`)
		const manifestText = JSON.stringify(dumped.manifest)
		return { ...dumped, manifestText, manifestSha256: sha256Hex(manifestText) }
	}

	/** Control's answer and the two links, the data and the manifest served as given. */
	const serve = (dumped: Awaited<ReturnType<typeof backupOf>>, served: { data?: Uint8Array<ArrayBuffer>; manifest?: string } = {}) =>
		asFetch(async (input) => {
			const url = String(input)
			if (url === DATA_LINK) return new Response(served.data ?? dumped.data.slice())
			if (url === MANIFEST_LINK) return new Response(served.manifest ?? dumped.manifestText)
			return Response.json({ result: dto({ url: DATA_LINK, manifestUrl: MANIFEST_LINK, manifestSha256: dumped.manifestSha256, backup: BACKUP_ID }) })
		})

	test('writes the backup as a 0600 SQLite file, removes the downloaded data and prints neither link', async () => {
		const directory = await scratch()
		const dumped = await backupOf(directory)
		const out = join(directory, 'at-t.sqlite')
		const sent: unknown[] = []
		globalThis.fetch = asFetch(async (input, init) => {
			const url = String(input)
			if (url === DATA_LINK || url === MANIFEST_LINK) {
				expect(init?.redirect).toBe('manual')
				return new Response(url === DATA_LINK ? dumped.data : dumped.manifestText)
			}
			sent.push(JSON.parse(String(init?.body)))
			return Response.json({
				result: dto({
					url: DATA_LINK,
					manifestUrl: MANIFEST_LINK,
					manifestSha256: dumped.manifestSha256,
					store: 'application',
					backup: BACKUP_ID,
					bytes: dumped.data.byteLength,
				}),
			})
		})
		const lines: string[] = []
		const warnings: string[] = []
		const info = console.info
		const warn = console.warn
		console.info = (...args: unknown[]) => void lines.push(args.join(' '))
		console.warn = (...args: unknown[]) => void warnings.push(args.join(' '))
		try {
			await runControlCli('dump', ['--app=notes', '--env=prod', `--backup=${BACKUP_ID}`, `--out=${out}`, '--json'], undefined, CONTROL_ENV)
		} finally {
			console.info = info
			console.warn = warn
		}
		expect(sent).toEqual([{ method: 'data.dump', input: { kind: 'environment', appId: 'notes', env: 'prod', backup: BACKUP_ID } }])
		const restored = new Database(out, { readonly: true })
		expect(restored.query('SELECT id, body FROM notes ORDER BY id').all()).toEqual([{ id: 1, body: 'kept at T' }, { id: 7, body: 'also kept' }])
		restored.close()
		expect((await stat(out)).mode & 0o777).toBe(0o600)
		expect((await readdir(directory)).sort()).toEqual(['at-t.sqlite', 'source.sqlite'])
		expect(JSON.parse(lines.join('\n'))).toMatchObject({ path: out, backup: BACKUP_ID, tables: [{ name: 'notes', rows: 2 }] })
		expect(warnings.join('\n')).toContain('1 tables, 2 rows')
		expect([...lines, ...warnings].join('\n')).not.toMatch(/data-secret|manifest-secret/)
	})

	test('a backup whose data differs from its manifest leaves no file', async () => {
		const directory = await scratch()
		const dumped = await backupOf(directory)
		const out = join(directory, 'at-t.sqlite')
		const tampered = dumped.data.slice()
		tampered[tampered.length - 9] = (tampered[tampered.length - 9] ?? 0) ^ 0xff
		globalThis.fetch = serve(dumped, { data: tampered })
		await expect(runControlCli('dump', ['--app=notes', '--env=prod', `--backup=${BACKUP_ID}`, `--out=${out}`], undefined, CONTROL_ENV)).rejects
			.toThrow('is not the one its manifest lists')
		expect(await readdir(directory)).toEqual(['source.sqlite'])
	})

	test('a manifest other than the one Control checked is refused before the data is fetched', async () => {
		const directory = await scratch()
		const dumped = await backupOf(directory)
		const out = join(directory, 'at-t.sqlite')
		globalThis.fetch = serve(dumped, { manifest: JSON.stringify({ ...dumped.manifest, createdAt: dumped.manifest.createdAt + 1 }) })
		await expect(runControlCli('dump', ['--app=notes', '--env=prod', `--backup=${BACKUP_ID}`, `--out=${out}`], undefined, CONTROL_ENV)).rejects
			.toThrow('not the one the control plane checked')
		expect(await readdir(directory)).toEqual(['source.sqlite'])
	})

	test('a manifest larger than a manifest may be is cut off however it is sent', async () => {
		const directory = await scratch()
		const dumped = await backupOf(directory)
		const out = join(directory, 'at-t.sqlite')
		// A stream carries no Content-Length, so only the count of what arrives bounds it.
		const endless = new ReadableStream<Uint8Array>({ pull: (controller) => controller.enqueue(new Uint8Array(1024 * 1024)) })
		globalThis.fetch = asFetch(async (input) => {
			if (String(input) === MANIFEST_LINK) return new Response(endless)
			return Response.json({ result: dto({ url: DATA_LINK, manifestUrl: MANIFEST_LINK, manifestSha256: dumped.manifestSha256, backup: BACKUP_ID }) })
		})
		await expect(runControlCli('dump', ['--app=notes', '--env=prod', `--backup=${BACKUP_ID}`, `--out=${out}`], undefined, CONTROL_ENV)).rejects
			.toThrow('larger than a manifest may be')
		expect(await readdir(directory)).toEqual(['source.sqlite'])
	})

	test('a file that takes the name meanwhile is kept, and the copy is not written over it', async () => {
		const directory = await scratch()
		const dumped = await backupOf(directory)
		const out = join(directory, 'at-t.sqlite')
		const fetchBackup = serve(dumped)
		globalThis.fetch = asFetch(async (input, init) => {
			// Another process takes the name while the data downloads.
			if (String(input) === DATA_LINK) await writeFile(out, 'someone else')
			return await fetchBackup(input, init)
		})
		await expect(runControlCli('dump', ['--app=notes', '--env=prod', `--backup=${BACKUP_ID}`, `--out=${out}`], undefined, CONTROL_ENV)).rejects
			.toThrow('exists; a copy is never overwritten')
		expect(await readFile(out, 'utf8')).toBe('someone else')
		expect((await readdir(directory)).sort()).toEqual(['at-t.sqlite', 'source.sqlite'])
	})

	test('an empty --backup= is refused rather than read as no backup', async () => {
		const directory = await scratch()
		globalThis.fetch = asFetch(async () => {
			throw new Error('nothing is asked')
		})
		await expect(runControlCli('dump', ['--app=notes', '--env=prod', '--backup=', `--out=${join(directory, 'x')}`], undefined, CONTROL_ENV)).rejects
			.toThrow('--backup= names no backup')
	})

	test('a Control that hands no manifest link is refused before anything is written', async () => {
		const directory = await scratch()
		const out = join(directory, 'at-t.sqlite')
		globalThis.fetch = asFetch(async () => Response.json({ result: dto({ backup: BACKUP_ID }) }))
		await expect(runControlCli('dump', ['--app=notes', '--env=prod', `--backup=${BACKUP_ID}`, `--out=${out}`], undefined, CONTROL_ENV)).rejects
			.toThrow('handed no manifest link')
		expect(await readdir(directory)).toEqual([])
	})
})
