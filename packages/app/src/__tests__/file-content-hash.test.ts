// A file reference carries the SHA-256 of the file's bytes: an input file, a `ctx.files.put` and a file column read
// through `ctx.db` all answer it, so two files of one name, type and size are told apart by their content. On the
// SQLite test database, so it never skips.

import { defineApp, defineVocabulary, file } from '@fabrika/app/contract'
import { serve } from '@fabrika/app/implement'
import { testKit } from '@fabrika/app/testing'
import { scoped, type TypedColumnList } from '@fabrika/db'
import { defineTables } from '@fabrika/db/tables'
import { testDatabase } from '@fabrika/db/testing-sqlite'
import { MemoryFileObjects } from '@fabrika/platform/testing'
import { afterAll, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod/v4'

interface DocumentsTable {
	id: string
	file: string
}

const columns: TypedColumnList<{ documents: DocumentsTable }> = {
	documents: { columns: ['id', 'file'], foreignKeys: [], notNull: ['id', 'file'] },
}

const vocabulary = defineVocabulary({
	app: 'documents',
	dimensions: {},
	actions: { 'documents.read': 'Read documents', 'documents.write': 'Store documents' },
	roles: {},
})

const tables = defineTables(vocabulary, columns)({
	documents: {
		scope: { app: 'one archive per application' },
		actions: { read: 'documents.read', insert: 'documents.write' },
		insert: ['file'],
		files: { file: 'documents' },
	},
})

const app = defineApp(vocabulary, tables)

const Hashed = z.strictObject({ sha256: z.nullable(z.string()) })

const documents = app.group({ callers: ['human'] }, (r) => ({
	upload: r.mutation({
		input: z.strictObject({ file: file('documents') }),
		output: Hashed,
		access: { action: 'documents.write', app: true },
	}).handle(async ({ input, ctx }) => {
		await ctx.db.app.documents.insert({ file: input.file })
		return { sha256: input.file.sha256 }
	}),
	put: r.mutation({
		input: z.strictObject({ text: z.string(), name: z.string() }),
		output: Hashed,
		access: { action: 'documents.write', app: true },
	}).handle(async ({ input, ctx }) => {
		const put = await ctx.files.put('documents', new TextEncoder().encode(input.text), { type: 'application/pdf', name: input.name })
		await ctx.db.app.documents.insert({ file: put })
		return { sha256: put.sha256 }
	}),
	list: r.query({
		input: z.strictObject({}),
		output: z.strictObject({ items: z.array(z.strictObject({ name: z.nullable(z.string()), sha256: z.nullable(z.string()) })) }),
		access: { action: 'documents.read', app: true },
	}).handle(async ({ ctx }) => {
		const page = await ctx.db.app.documents.list()
		return { items: page.items.map((row) => ({ name: row.file.name, sha256: row.file.sha256 })) }
	}),
}))

const contract = app.contract((c) => ({
	api: c.rpc('/api', { documents }),
	files: { documents: c.files({ types: ['application/pdf'], maxBytes: 1048576 }) },
}))

const directory = mkdtempSync(join(tmpdir(), 'fabrika-file-content-hash-'))
mkdirSync(join(directory, 'migrations'))
writeFileSync(
	join(directory, 'migrations', '20261210120000_documents.sql'),
	`CREATE TABLE documents (id TEXT PRIMARY KEY, file TEXT NOT NULL REFERENCES fabrika_files (id)) STRICT;
CREATE INDEX documents_file ON documents (file);
`,
)
const database = await testDatabase({ migrations: join(directory, 'migrations'), label: 'file-content-hash.test.ts' })
const kit = testKit(serve(contract, { database: scoped(tables) }), { database: database.database, files: new MemoryFileObjects() })
const call = kit.browser(kit.testCaller([{ action: 'documents.read' }, { action: 'documents.write' }]))

afterAll(async () => {
	await database.close()
	rmSync(directory, { recursive: true, force: true })
})

// Two PDFs of one length: only their bytes differ.
const FIRST = '%PDF-1.7\n%first\n%%EOF\n'
const SECOND = '%PDF-1.7\n%other\n%%EOF\n'
const hashOf = (text: string) => createHash('sha256').update(text).digest('hex')

async function result(response: Response): Promise<unknown> {
	expect(response.status).toBe(200)
	const body: unknown = await response.json()
	return typeof body === 'object' && body !== null ? Reflect.get(body, 'result') : undefined
}

async function upload(text: string, name: string): Promise<string | null> {
	const form = new FormData()
	form.append('input', '{}')
	form.append('file', new File([text], name, { type: 'application/pdf' }))
	return Hashed.parse(await result(await call('/api/documents.upload', { method: 'POST', body: form }))).sha256
}

async function put(text: string, name: string): Promise<string | null> {
	const response = await call('/api/documents.put', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ text, name }),
	})
	return Hashed.parse(await result(response)).sha256
}

describe("a file reference's content hash", () => {
	test('an input file: the same bytes under two names hash alike, other bytes of the same length do not', async () => {
		expect(FIRST.length).toBe(SECOND.length)
		const first = await upload(FIRST, 'a.pdf')
		expect(first).toBe(hashOf(FIRST))
		expect(await upload(FIRST, 'b.pdf')).toBe(first)
		expect(await upload(SECOND, 'a.pdf')).toBe(hashOf(SECOND))
	})

	test('a put hashes the bytes it wrote', async () => {
		expect(await put(FIRST, 'c.pdf')).toBe(hashOf(FIRST))
		expect(await put(SECOND, 'c.pdf')).toBe(hashOf(SECOND))
	})

	test('a file column read through ctx.db answers the hash recorded when the file was written', async () => {
		// Its own rows, by names no other test uses.
		await upload(FIRST, 'listed-upload.pdf')
		await put(SECOND, 'listed-put.pdf')
		const listed = z.strictObject({ items: z.array(z.strictObject({ name: z.nullable(z.string()), sha256: z.nullable(z.string()) })) }).parse(
			await result(await call('/api/documents.list', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })),
		)
		const own = listed.items.filter((item) => item.name?.startsWith('listed-'))
		expect(own.map((item) => [item.name, item.sha256]).sort()).toEqual([
			['listed-put.pdf', hashOf(SECOND)],
			['listed-upload.pdf', hashOf(FIRST)],
		])
	})
})
