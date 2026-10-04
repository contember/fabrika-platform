import type { SqlDatabase, SqlQueryResult, SqlStatement } from '@fabrika/platform'
import { Database, type SQLQueryBindings } from 'bun:sqlite'

function binding(value: unknown): SQLQueryBindings {
	if (value === null || typeof value === 'string' || typeof value === 'number') return value
	throw new Error('invalid test SQL binding')
}

class Statement implements SqlStatement {
	constructor(private readonly db: Database, private readonly text: string, private readonly values: SQLQueryBindings[] = []) {}
	bind(...values: unknown[]): SqlStatement {
		return new Statement(this.db, this.text, values.map(binding))
	}
	async first<T>(): Promise<T | null> {
		return this.db.query<T, SQLQueryBindings[]>(this.text).get(...this.values)
	}
	async all<T>(): Promise<SqlQueryResult<T>> {
		return { results: this.db.query<T, SQLQueryBindings[]>(this.text).all(...this.values) }
	}
	async run(): Promise<{ meta: { changes: number } }> {
		return { meta: { changes: this.db.query(this.text).run(...this.values).changes } }
	}
}

export class SourceTestDatabase implements SqlDatabase {
	constructor(readonly sqlite = new Database(':memory:')) {}
	prepare(sql: string): SqlStatement {
		return new Statement(this.sqlite, sql)
	}
	async batch<T>(statements: SqlStatement[]): Promise<SqlQueryResult<T>[]> {
		this.sqlite.exec('BEGIN')
		try {
			const results: SqlQueryResult<T>[] = []
			for (const statement of statements) results.push(await statement.all<T>())
			this.sqlite.exec('COMMIT')
			return results
		} catch (error) {
			this.sqlite.exec('ROLLBACK')
			throw error
		}
	}
}
