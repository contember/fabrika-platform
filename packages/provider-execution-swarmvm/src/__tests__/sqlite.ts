import type { SqlDatabase, SqlQueryResult, SqlStatement } from '@fabrika/platform'
import { Database, type SQLQueryBindings } from 'bun:sqlite'

function binding(value: unknown): SQLQueryBindings {
	if (value === null || typeof value === 'string' || typeof value === 'number') return value
	throw new Error('Invalid test SQL binding')
}

class Statement implements SqlStatement {
	constructor(readonly db: Database, private readonly sql: string, private readonly values: SQLQueryBindings[] = []) {}
	bind(...values: unknown[]): SqlStatement {
		return new Statement(this.db, this.sql, values.map(binding))
	}
	async first<T>(): Promise<T | null> {
		return this.db.query<T, SQLQueryBindings[]>(this.sql).get(...this.values)
	}
	allSync<T>(): SqlQueryResult<T> {
		return { results: this.db.query<T, SQLQueryBindings[]>(this.sql).all(...this.values) }
	}
	async all<T>(): Promise<SqlQueryResult<T>> {
		return this.allSync<T>()
	}
	async run() {
		return { meta: { changes: this.db.query(this.sql).run(...this.values).changes } }
	}
}

export class TestDatabase implements SqlDatabase {
	readonly sqlite: Database
	beforeCommit: (() => void) | undefined
	constructor(path = ':memory:') {
		this.sqlite = new Database(path)
		this.sqlite.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 10000')
	}
	prepare(sql: string): SqlStatement {
		return new Statement(this.sqlite, sql)
	}
	async batch<T>(statements: SqlStatement[]): Promise<SqlQueryResult<T>[]> {
		return this.sqlite.transaction(() => {
			const results = statements.map((statement) => {
				if (!(statement instanceof Statement) || statement.db !== this.sqlite) throw new Error('Foreign test statement')
				return statement.allSync<T>()
			})
			this.beforeCommit?.()
			return results
		})()
	}
}
