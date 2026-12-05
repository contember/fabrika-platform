import type { DataDumpDto } from '@fabrika/control-contract'
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runControlCli } from '../control.js'
import { downloadDump, dumpInput } from '../dump.js'

const LINK = 'https://proxy.app-prg1.zerops.io/api/rest/public/backup/download?token=link-secret'
const BODY = new TextEncoder().encode('PK\u0003\u0004 a zip of pg_dump files')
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
	})
})

describe('downloadDump', () => {
	test('writes a new 0600 file without following a redirect, and leaves no partial file', async () => {
		const out = join(await scratch(), 'db.zip')
		const seen: RequestInit[] = []
		const written = await downloadDump(dto(), out, async (url, init) => {
			expect(url).toBe(LINK)
			seen.push(init)
			return new Response(BODY, { headers: { 'content-type': 'application/zip' } })
		})
		expect(written).toEqual({ path: out, bytes: BODY.byteLength })
		expect(new Uint8Array(await readFile(out))).toEqual(BODY)
		expect((await stat(out)).mode & 0o777).toBe(0o600)
		expect(seen).toEqual([{ redirect: 'manual' }])
		expect(await readdir(dir)).toEqual(['db.zip'])
	})

	test('refuses an existing file before the link is spent', async () => {
		const out = join(await scratch(), 'db.zip')
		await writeFile(out, 'an earlier copy')
		let fetched = false
		await expect(downloadDump(dto(), out, async () => {
			fetched = true
			return new Response(BODY)
		})).rejects.toThrow('EEXIST')
		expect(fetched).toBe(false)
		expect(await readFile(out, 'utf8')).toBe('an earlier copy')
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
			const error = await downloadDump(dto(), out, async () => answer()).catch((caught: unknown) => caught)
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
		expect(lines).toEqual([`${out} ${BODY.byteLength} postgres 2026-12-05 09:00:06 2026-12-05T09:00:06.000Z`])
		expect(warnings.join('\n')).toContain("postgres is the namespace's shared database")
		expect([...lines, ...warnings].join('\n')).not.toContain('link-secret')
	})
})
