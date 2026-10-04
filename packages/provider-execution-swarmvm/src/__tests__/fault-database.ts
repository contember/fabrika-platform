import type { SqlDatabase, SqlQueryResult, SqlStatement } from '@fabrika/platform'
import { TestDatabase } from './sqlite'

export type FaultPoint = 'prepare' | 'bind' | 'first' | 'all' | 'run' | 'batch' | 'commit'

class FaultStatement implements SqlStatement {
	constructor(private readonly db: FaultDatabase, readonly inner: SqlStatement) {}
	bind(...values: unknown[]): SqlStatement {
		this.db.check('bind')
		return new FaultStatement(this.db, this.inner.bind(...values))
	}
	async first<T>(): Promise<T | null> {
		this.db.check('first')
		return this.inner.first<T>()
	}
	async all<T>(): Promise<SqlQueryResult<T>> {
		this.db.check('all')
		return this.inner.all<T>()
	}
	async run() {
		this.db.check('run')
		return this.inner.run()
	}
}

export class FaultDatabase implements SqlDatabase {
	fault: { point: FaultPoint; error: unknown } | null = null
	constructor(readonly native: TestDatabase) {}
	check(point: FaultPoint): void {
		if (this.fault?.point === point) throw this.fault.error
	}
	prepare(sql: string): SqlStatement {
		this.check('prepare')
		return new FaultStatement(this, this.native.prepare(sql))
	}
	async batch<T>(statements: SqlStatement[]): Promise<SqlQueryResult<T>[]> {
		this.check('batch')
		const inner = statements.map((statement) => {
			if (!(statement instanceof FaultStatement)) throw new Error('Foreign fault-test statement')
			return statement.inner
		})
		const beforeCommit = this.native.beforeCommit
		this.native.beforeCommit = () => this.check('commit')
		try {
			return await this.native.batch<T>(inner)
		} finally {
			this.native.beforeCommit = beforeCommit
		}
	}
}
