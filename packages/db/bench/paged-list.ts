/**
 * One keyset page of `ctx.db.within(…).<table>.list`, on SQLite (a Durable Object's engine, over bun:sqlite), timed per
 * page and split into its statements: what a page costs beside the rows it answers.
 *
 * The fixture is a findings-like table: BENCH_ROWS rows of one organization, each with a ~1 KB JSON column, an index on the
 * order's leading columns, and a read ordered by two columns descending with the key as the tiebreak. A walk reads BENCH_WALK
 * pages of BENCH_LIMIT rows each, following `next`, as an application that filters rows out and reads on does.
 *
 *   cpu-lease run -n 2 --no-smt -- bun packages/db/bench/paged-list.ts
 *
 * BENCH_ROWS (default 3000), BENCH_LIMIT (10), BENCH_WALK (4), BENCH_RUNS (200 walks after 30 warm-up walks); BENCH_PLAN=1
 * prints the query plan of the first page's select and of a later page's.
 */
import { TestAuthority } from '../src/__tests__/fixtures/authority'
import { sqliteMigration, sqliteTables } from '../src/__tests__/fixtures/sqlite-layer'
import { bindScopedDatabase, dataAccessOf, type DataHandles, type DataSite } from '../src/framework'
import { SQLITE_FRAMEWORK_MIGRATIONS } from '../src/migrations-sqlite'
import { openSqlite, type SqliteStorage, type SqliteValue } from '../src/sqlite'
import { bunSqliteStorage } from '../src/sqlite-bun'
import { scoped } from '../src/store'

const ROWS = Number(process.env['BENCH_ROWS'] ?? '3000')
const LIMIT = Number(process.env['BENCH_LIMIT'] ?? '10')
const WALK = Number(process.env['BENCH_WALK'] ?? '4')
const RUNS = Number(process.env['BENCH_RUNS'] ?? '200')
const WARMUP = 30

const inner = bunSqliteStorage()
inner.sql.exec(SQLITE_FRAMEWORK_MIGRATIONS.map((file) => file.sql).join('\n'))
inner.sql.exec(sqliteMigration)
inner.sql.exec('create index projects_rank on projects (rank, created_at)')
inner.sql.exec("insert into organizations (id, name) values ('o1', 'One')")
const evidence = JSON.stringify({
	packages: Array.from({ length: 12 }, (_, index) => ({ name: `package-${index}`, version: '1.2.3', path: '/usr/lib/x' })),
})
inner.transactionSync(() => {
	for (let index = 0; index < ROWS; index++) {
		const created = new Date(Date.UTC(2026, 0, 1) + index * 60_000).toISOString()
		inner.sql.exec(
			'insert into projects (id, organization_id, name, rank, settings, version, created_at) values (?, ?, ?, ?, ?, 1, ?)',
			`p${String(index).padStart(6, '0')}`,
			'o1',
			`project ${index}`,
			index % 97,
			evidence,
			created,
		)
	}
})

/** Every statement the engine sends, with its time; the key read and the page's read told apart by their text. */
const statements: { readonly kind: string; readonly ms: number }[] = []
/** With BENCH_PLAN set, the query plan of the first page's select and of a later page's, printed once each. */
const planned = new Set<string>()
const storage: SqliteStorage = {
	...inner,
	sql: {
		exec(query: string, ...bindings: SqliteValue[]) {
			const start = performance.now()
			const cursor = inner.sql.exec(query, ...bindings)
			const kind = query.includes('fabrika_list_cursor_key') ? 'cursor key' : query.startsWith('select') ? 'page select' : 'other'
			const page = query.includes(' or ') ? 'later page' : 'first page'
			if (process.env['BENCH_PLAN'] !== undefined && kind === 'page select' && !planned.has(page)) {
				planned.add(page)
				const plan = inner.sql.exec(`explain query plan ${query}`, ...bindings).toArray().map((row) => String(row['detail']))
				console.log(`${page}: ${query}\n  ${plan.join('\n  ')}`)
			}
			statements.push({ kind, ms: performance.now() - start })
			return cursor
		},
	},
}

const authority = new TestAuthority('user:alice')
const layer = scoped(sqliteTables)
bindScopedDatabase(layer, { database: openSqlite(storage), capabilities: authority })
const data = dataAccessOf(layer)

async function query<T>(work: (handles: DataHandles) => Promise<T>): Promise<T> {
	const transaction = data.invocation(true)
	const site: DataSite = { kind: 'query', unscoped: {}, principal: 'user:alice', check() {}, session: () => transaction.session() }
	try {
		return await work(data.handles(site))
	} finally {
		await transaction.commit()
	}
}

interface Page {
	readonly items: readonly unknown[]
	readonly next: string | null
}

function pageOf(value: unknown): Page {
	const items: unknown = typeof value === 'object' && value !== null ? Reflect.get(value, 'items') : undefined
	const next: unknown = typeof value === 'object' && value !== null ? Reflect.get(value, 'next') : undefined
	if (!Array.isArray(items) || (typeof next !== 'string' && next !== null)) {
		throw new TypeError('a list answers { items, next }')
	}
	return { items, next }
}

async function list(after: string | null): Promise<Page> {
	const within = authority.within('organization', 'projects.read', ['o1'])
	return await query(async (db) => {
		const handle: unknown = Reflect.get(db.within(within), 'projects')
		const method: unknown = typeof handle === 'object' && handle !== null ? Reflect.get(handle, 'list') : undefined
		if (typeof method !== 'function') {
			throw new TypeError('projects.list is not a method')
		}
		const options = { orderBy: [['rank', 'desc'], ['created_at', 'desc']], limit: LIMIT, ...(after === null ? {} : { after }) }
		return pageOf(await Reflect.apply(method, handle, [options]))
	})
}

const median = (values: readonly number[]): number => {
	const sorted = [...values].sort((a, b) => a - b)
	return sorted[Math.floor(sorted.length / 2)] ?? Number.NaN
}

const pageTimes: number[][] = Array.from({ length: WALK }, () => [])
const statementTimes = new Map<string, number[]>()
for (let run = 0; run < WARMUP + RUNS; run++) {
	let after: string | null = null
	for (let page = 0; page < WALK; page++) {
		statements.length = 0
		const start = performance.now()
		after = (await list(after)).next
		const ms = performance.now() - start
		if (run >= WARMUP) {
			pageTimes[page]?.push(ms)
			for (const statement of statements) {
				const times = statementTimes.get(`${page === 0 ? 'first' : 'later'} page: ${statement.kind}`) ?? []
				times.push(statement.ms)
				statementTimes.set(`${page === 0 ? 'first' : 'later'} page: ${statement.kind}`, times)
			}
		}
		if (after === null) {
			break
		}
	}
}

const statementCounts = new Map<string, number>()
for (const [kind, times] of statementTimes) {
	statementCounts.set(kind, times.length / RUNS / (kind.startsWith('first') ? 1 : WALK - 1))
}
console.log(`rows ${ROWS}, limit ${LIMIT}, walk ${WALK} pages, ${RUNS} walks (median ms)`)
pageTimes.forEach((times, page) => console.log(`  page ${page + 1}: ${median(times).toFixed(3)}`))
for (const [kind, times] of statementTimes) {
	console.log(`  ${kind}: ${median(times).toFixed(3)} per statement, ${statementCounts.get(kind)?.toFixed(2)} per page`)
}
