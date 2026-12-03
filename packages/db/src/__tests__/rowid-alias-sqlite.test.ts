// A column declared `INTEGER PRIMARY KEY DESC` on SQLite is not the rowid: it holds NULL. Codegen renders it nullable,
// so a list and `all()` order its NULL as Postgres does, and a page walk reads the same rows as the whole read.

import { beforeEach, describe, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateSqliteSchema } from '../codegen-sqlite'
import { QueryRefusedError } from '../errors'
import { bindScopedDatabase, type DataAccess, dataAccessOf, type DataHandles, type DataSite } from '../framework'
import { SQLITE_FRAMEWORK_MIGRATIONS } from '../migrations-sqlite'
import type { DataKind } from '../orm-types'
import { defineTables } from '../policy'
import { openSqlite } from '../sqlite'
import { bunSqliteStorage } from '../sqlite-bun'
import { scoped } from '../store'
import type { TypedColumnList } from '../vocabulary-tables'
import { TestAuthority } from './fixtures/authority'

const migration = 'CREATE TABLE marks (seq INTEGER PRIMARY KEY DESC, label TEXT NOT NULL);'

const vocabulary = {
	app: 'marks',
	dimensions: { board: {} },
	actions: { 'marks.read': 'Read the marks' },
	roles: {},
} as const

interface DB {
	marks: { seq: number | null; label: string }
}

/** What `generateSqliteSchema` renders for `migration`; the first test compares. */
const columns: TypedColumnList<DB> = {
	'marks': {
		columns: [
			'seq',
			'label',
		],
		foreignKeys: [],
		notNull: ['label'],
	},
}

const tables = defineTables(vocabulary, columns)({
	marks: { scope: { app: 'the marks of every board', key: 'seq' }, actions: { read: 'marks.read' } },
})

const alice = new TestAuthority('user:alice')
let data: DataAccess

beforeEach(() => {
	const storage = bunSqliteStorage()
	storage.sql.exec(SQLITE_FRAMEWORK_MIGRATIONS.map((file) => file.sql).join('\n'))
	storage.sql.exec(migration)
	storage.sql.exec("insert into marks (seq, label) values (2, 'two'), (null, 'none'), (3, 'three'), (1, 'one')")
	const layer = scoped(tables)
	bindScopedDatabase(layer, { database: openSqlite(storage), capabilities: alice })
	data = dataAccessOf(layer)
})

/** `marks.<method>(options)` through an `app` capability of `marks.read`, in a read-only invocation. */
async function readMarks(method: 'list' | 'all', options: Record<string, unknown>): Promise<unknown> {
	const transaction = data.invocation(true)
	const kind: DataKind = 'query'
	const site: DataSite = {
		kind,
		unscoped: {},
		principal: 'user:alice',
		check() {
			if (transaction.ended) {
				throw new QueryRefusedError('ended', 'this invocation has ended')
			}
		},
		session: () => transaction.session(),
	}
	try {
		const handles: DataHandles = data.handles(site)
		const marks: unknown = Reflect.get(handles.app(alice.app('marks.read')), 'marks')
		const run: unknown = typeof marks === 'object' && marks !== null ? Reflect.get(marks, method) : undefined
		if (typeof run !== 'function') {
			throw new TypeError(`marks.${method} is not a method of the handle`)
		}
		const answer: unknown = await Reflect.apply(run, marks, [options])
		await transaction.commit()
		return answer
	} catch (error) {
		await transaction.rollback()
		throw error
	}
}

const field = (value: unknown, name: string): unknown => (typeof value === 'object' && value !== null ? Reflect.get(value, name) : undefined)
const labels = (rows: unknown): unknown[] => (Array.isArray(rows) ? rows.map((row) => field(row, 'label')) : [])

/** Every page of the list, `limit` rows at a time, as the labels of its rows in the order read. */
async function walk(orderBy: unknown, limit: number): Promise<unknown[]> {
	const read: unknown[] = []
	let after: unknown = null
	do {
		const page = await readMarks('list', { orderBy, limit, ...(after === null ? {} : { after }) })
		read.push(...labels(field(page, 'items')))
		after = field(page, 'next')
	} while (after !== null)
	return read
}

describe('INTEGER PRIMARY KEY DESC on SQLite', () => {
	test('codegen renders the column nullable and not generated', async () => {
		const { source } = await generateSqliteSchema([{ bundle: 'app', migrations: [{ name: '0001_init.sql', sql: migration }] }])
		expect(source).toContain('export interface MarksTable {\n\tseq: number | null\n\tlabel: string\n}\n')
		const directory = await mkdtemp(join(tmpdir(), 'rowid-alias-'))
		try {
			const file = join(directory, 'schema.generated.ts')
			await writeFile(file, source)
			const generated: unknown = await import(file)
			expect(typeof generated === 'object' && generated !== null ? Reflect.get(generated, 'columns') : undefined).toEqual(columns)
		} finally {
			await rm(directory, { recursive: true, force: true })
		}
	})

	test('all() puts the NULL last ascending and first descending, as Postgres does', async () => {
		expect(labels(await readMarks('all', { orderBy: [['seq', 'asc']] }))).toEqual(['one', 'two', 'three', 'none'])
		expect(labels(await readMarks('all', { orderBy: [['seq', 'desc']] }))).toEqual(['none', 'three', 'two', 'one'])
	})

	test('a page walk reads the rows of all() in its order, in both directions', async () => {
		for (const direction of ['asc', 'desc'] as const) {
			const orderBy = [['seq', direction]]
			const expected = labels(await readMarks('all', { orderBy }))
			for (const limit of [1, 2, 3]) {
				expect({ direction, limit, labels: await walk(orderBy, limit) }).toEqual({ direction, limit, labels: expected })
			}
		}
	})
})
