// A row `seedRow` seeds references an empty seeded file in each file column it fills. A test stocks those objects from
// `seededObjects()` under `SEEDED_OBJECT_VERSION` into its `MemoryFileObjects`, as `references/tests.md` shows, and a
// download then serves the file. On the SQLite test database, so it never skips.

import { createClient } from '@fabrika/app/client'
import { defineApp, defineVocabulary, file } from '@fabrika/app/contract'
import { serve } from '@fabrika/app/implement'
import { testKit } from '@fabrika/app/testing'
import { scoped, type TypedColumnList } from '@fabrika/db'
import { defineTables } from '@fabrika/db/tables'
import { SEEDED_OBJECT_VERSION, testDatabase } from '@fabrika/db/testing-sqlite'
import { MemoryFileObjects } from '@fabrika/platform/testing'
import { afterAll, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod/v4'

interface DocumentsTable {
	id: string
	title: string
	original: string
	cover: string | null
}

const columns: TypedColumnList<{ documents: DocumentsTable }> = {
	documents: { columns: ['id', 'title', 'original', 'cover'], foreignKeys: [], timestamps: [] },
}

const vocabulary = defineVocabulary({
	app: 'documents',
	dimensions: {},
	actions: { 'documents.read': 'Read documents' },
	roles: { reader: { grants: ['documents.read'] } },
})

const tables = defineTables(vocabulary, columns)({
	documents: {
		scope: { app: 'the documents of the application' },
		actions: { read: 'documents.read' },
		files: { original: 'documents', cover: 'documents' },
	},
})

const app = defineApp(vocabulary, tables)

const documents = app.group({ callers: ['human'] }, (r) => ({
	original: r.query({
		input: z.strictObject({ id: z.string() }),
		output: file('documents'),
		access: { action: 'documents.read', app: true },
	}).handle(async ({ input, ctx }) => (await ctx.db.app.documents.get(input.id)).original),
	cover: r.query({
		input: z.strictObject({ id: z.string() }),
		output: z.strictObject({ cover: z.boolean() }),
		access: { action: 'documents.read', app: true },
	}).handle(async ({ input, ctx }) => ({ cover: (await ctx.db.app.documents.get(input.id)).cover !== null })),
}))

const contract = app.contract((c) => ({
	api: c.rpc('/api', { documents }),
	files: { documents: c.files({ types: ['application/pdf'], maxBytes: 65536 }) },
}))

const directory = mkdtempSync(join(tmpdir(), 'fabrika-seeded-files-'))
mkdirSync(join(directory, 'migrations'))
writeFileSync(
	join(directory, 'migrations', '20261210120000_documents.sql'),
	`CREATE TABLE documents (
	id TEXT PRIMARY KEY,
	title TEXT NOT NULL,
	original TEXT NOT NULL REFERENCES fabrika_files (id),
	cover TEXT REFERENCES fabrika_files (id)
) STRICT;
CREATE INDEX documents_original ON documents (original);
CREATE INDEX documents_cover ON documents (cover);
`,
)
const database = await testDatabase({ migrations: join(directory, 'migrations'), label: 'seeded-files.test.ts' })
const files = new MemoryFileObjects()
const kit = testKit(serve(contract, { database: scoped(tables) }), { database: database.database, files })
const reader = kit.browser(kit.testCaller([{ action: 'documents.read' }]))

afterAll(async () => {
	await database.close()
	rmSync(directory, { recursive: true, force: true })
})

const stockSeededObjects = (): void => {
	for (const key of database.seededObjects()) {
		files.objects.set(key, { bytes: new Uint8Array(0), contentType: 'application/octet-stream', version: SEEDED_OBJECT_VERSION })
	}
}

test('a seeded row serves its file once the test stocks the seeded objects', async () => {
	const { key } = await database.seedRow(tables, 'documents', { title: 'Brief' })
	// Not stocked, the seeded file has no object: a server fault (`file_object_missing`).
	expect((await reader(`/api/documents.original?id=${key}`)).status).toBe(500)
	stockSeededObjects()
	const download = await reader(`/api/documents.original?id=${key}`)
	expect(download.status).toBe(200)
	expect(download.headers.get('Content-Disposition')).toStartWith('attachment')
	expect((await download.arrayBuffer()).byteLength).toBe(0)
})

test('a nullable file column seeded null holds no file', async () => {
	const { key } = await database.seedRow(tables, 'documents', { title: 'Draft', cover: null })
	expect(await createClient(contract, 'api', { fetch: reader }).documents.cover({ id: key })).toEqual({ cover: false })
})
