import type { BlobStore, SqlDatabase, SqlQueryResult, SqlRunResult, SqlStatement } from '@fabrika/platform'
import { Database, type SQLQueryBindings } from 'bun:sqlite'
import { readFileSync } from 'node:fs'
import { type BuilderLimits, SqlBuilderStore } from './repository'

function binding(value: unknown): SQLQueryBindings {
	if (value === undefined || value === null) return null
	if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') return value
	throw new Error('Unsupported SQLite binding')
}
class Statement implements SqlStatement {
	constructor(private readonly sqlite: Database, private readonly sql: string, private readonly values: SQLQueryBindings[] = []) {}
	bind(...values: unknown[]): SqlStatement {
		return new Statement(this.sqlite, this.sql, values.map(binding))
	}
	async first<T = Record<string, unknown>>(): Promise<T | null> {
		return this.sqlite.query<T, SQLQueryBindings[]>(this.sql).get(...this.values)
	}
	async all<T = Record<string, unknown>>(): Promise<SqlQueryResult<T>> {
		return { results: this.sqlite.query<T, SQLQueryBindings[]>(this.sql).all(...this.values) }
	}
	async run(): Promise<SqlRunResult> {
		return { meta: { changes: this.sqlite.query(this.sql).run(...this.values).changes } }
	}
}
export class SqliteTestDatabase implements SqlDatabase {
	private tail: Promise<unknown> = Promise.resolve()
	constructor(readonly sqlite: Database) {}
	prepare(sql: string): SqlStatement {
		return new Statement(this.sqlite, sql)
	}
	batch<T = Record<string, unknown>>(statements: SqlStatement[]): Promise<SqlQueryResult<T>[]> {
		const result = this.tail.then(async () => {
			this.sqlite.run('BEGIN')
			try {
				const results: SqlQueryResult<T>[] = []
				for (const statement of statements) results.push(await statement.all<T>())
				this.sqlite.run('COMMIT')
				return results
			} catch (error) {
				this.sqlite.run('ROLLBACK')
				throw error
			}
		})
		this.tail = result.catch(() => {})
		return result
	}
}
export function sqliteHarness(limits: Partial<BuilderLimits> = {}, now: () => number = Date.now) {
	const sqlite = new Database(':memory:')
	sqlite.exec('PRAGMA foreign_keys = ON')
	sqlite.exec(readFileSync(`${import.meta.dir}/migrations/0001_builder.sql`, 'utf8'))
	sqlite.exec(readFileSync(`${import.meta.dir}/migrations/0002_execution_handles.sql`, 'utf8'))
	const db = new SqliteTestDatabase(sqlite)
	return { sqlite, db, store: new SqlBuilderStore(db, limits, now) }
}
export class MemoryBlobs implements BlobStore {
	readonly values = new Map<string, Uint8Array>()
	async put(key: string, value: string | ArrayBuffer | ReadableStream): Promise<void> {
		const bytes = typeof value === 'string'
			? new TextEncoder().encode(value)
			: value instanceof ArrayBuffer
			? new Uint8Array(value)
			: new Uint8Array(await new Response(value).arrayBuffer())
		this.values.set(key, bytes)
	}
	async get(key: string) {
		const value = this.values.get(key)
		if (!value) return null
		return { body: new Blob([new Uint8Array(value)]).stream(), text: async () => new TextDecoder().decode(value) }
	}
	async delete(key: string): Promise<void> {
		this.values.delete(key)
	}
}
