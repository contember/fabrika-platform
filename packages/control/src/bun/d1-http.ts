// Control's D1 database reached over Cloudflare's D1 HTTP API with the account token, for an operator command that runs
// outside Control's Worker (`rotate-vault-key` on a Cloudflare installation). The token is a credential: no message
// raised here names it or a bound value, and no request follows a redirect.

import type { SqlDatabase, SqlQueryResult, SqlRunResult, SqlStatement } from '@fabrika/platform'
import { z } from 'zod'

const CF_API = 'https://api.cloudflare.com/client/v4'
const REQUEST_TIMEOUT_MS = 60_000

/** The one request shape this module sends; the global `fetch` in production, a fake in tests. */
export type D1HttpFetch = (url: string, init: RequestInit) => Promise<Response>

export interface D1HttpOptions {
	readonly accountId: string
	readonly apiToken: string
	/** The database's remote name, as `wrangler d1 list` shows it. */
	readonly databaseName: string
	readonly fetch: D1HttpFetch
}

/** A refusal whose message names no token and no bound value, so the process may print it. */
export class D1HttpError extends Error {
	constructor(message: string) {
		super(message)
		this.name = 'D1HttpError'
	}
}

const envelopeSchema = z.object({
	success: z.boolean(),
	result: z.unknown(),
	errors: z.array(z.object({ code: z.number().optional() }).passthrough()).nullish(),
	result_info: z.object({ total_count: z.number().int().min(0) }).passthrough().nullish(),
})
const databasesSchema = z.array(z.object({ uuid: z.string().min(1), name: z.string() }).passthrough())
/** The page size the database lookup asks for; a lookup that does not fit one page is refused. */
const LOOKUP_PAGE_SIZE = 100

const isRow = (value: unknown): boolean => typeof value === 'object' && value !== null && !Array.isArray(value)

/** One result per statement, in order, each a statement D1 ran: its rows (an empty list for a write) and its changes. */
const queryResultsSchema = <T>() =>
	z.array(
		z.object({
			success: z.literal(true),
			results: z.array(z.custom<T>(isRow)),
			meta: z.object({ changes: z.number().int().min(0) }).passthrough(),
		}).passthrough(),
	)

interface QueryResult<T> {
	readonly results: T[]
	readonly changes: number
}

/**
 * The API takes every parameter as a string. SQLite gives a bound text the numeric affinity of the column it is
 * stored in or compared with, so a number sent as its decimal text lands as the number.
 */
function toParam(value: unknown): string {
	if (typeof value === 'string') return value
	if ((typeof value === 'number' && Number.isFinite(value)) || typeof value === 'bigint') return String(value)
	throw new D1HttpError(`D1 over HTTP binds only strings and numbers, not ${value === null ? 'null' : typeof value}`)
}

class D1HttpStatement implements SqlStatement {
	constructor(private readonly database: D1HttpDatabase, readonly sql: string, readonly params: readonly string[]) {}

	bind(...values: unknown[]): SqlStatement {
		return new D1HttpStatement(this.database, this.sql, values.map(toParam))
	}

	async first<T = Record<string, unknown>>(): Promise<T | null> {
		return (await this.database.single<T>(this)).results[0] ?? null
	}

	async all<T = Record<string, unknown>>(): Promise<SqlQueryResult<T>> {
		return { results: (await this.database.single<T>(this)).results }
	}

	async run(): Promise<SqlRunResult> {
		return { meta: { changes: (await this.database.single(this)).changes } }
	}
}

/** `SqlDatabase` over the D1 HTTP API. `batch()` sends its statements in one request, which D1 runs as one batch. */
export class D1HttpDatabase implements SqlDatabase {
	private constructor(private readonly options: D1HttpOptions, private readonly queryUrl: string) {}

	/** The database named `databaseName` in the account; refused when the account holds none, or more than one. */
	static async open(options: D1HttpOptions): Promise<D1HttpDatabase> {
		const account = `${CF_API}/accounts/${encodeURIComponent(options.accountId)}`
		const what = `looking up the D1 database ${options.databaseName}`
		const url = `${account}/d1/database?name=${encodeURIComponent(options.databaseName)}&page=1&per_page=${LOOKUP_PAGE_SIZE}`
		const envelope = await request(options, what, url, { method: 'GET' })
		const listed = databasesSchema.safeParse(envelope.result)
		if (!listed.success) throw new D1HttpError(`cloudflare: ${what}: unexpected response`)
		const total = envelope.result_info?.total_count
		if (total === undefined ? listed.data.length >= LOOKUP_PAGE_SIZE : total > listed.data.length) {
			throw new D1HttpError(`cloudflare: ${what}: the answer does not fit one page; name the database exactly`)
		}
		const matches = listed.data.filter((database) => database.name === options.databaseName)
		const database = matches[0]
		if (database === undefined || matches.length > 1) {
			throw new D1HttpError(`cloudflare: the account holds ${matches.length} D1 databases named ${options.databaseName}, not one`)
		}
		return new D1HttpDatabase(options, `${account}/d1/database/${encodeURIComponent(database.uuid)}/query`)
	}

	prepare(sql: string): SqlStatement {
		return new D1HttpStatement(this, sql, [])
	}

	async batch<T = Record<string, unknown>>(statements: SqlStatement[]): Promise<SqlQueryResult<T>[]> {
		const own = statements.map((statement) => {
			if (!(statement instanceof D1HttpStatement)) throw new Error('batch() accepts only statements created by this database')
			return statement
		})
		if (own.length === 0) return []
		const answers = await this.query<T>({ batch: own.map(body) }, own.length)
		return answers.map((answer) => ({ results: answer.results }))
	}

	async single<T>(statement: D1HttpStatement): Promise<QueryResult<T>> {
		const [answer] = await this.query<T>(body(statement), 1)
		if (answer === undefined) throw new D1HttpError('cloudflare: the D1 query answered no result')
		return answer
	}

	private async query<T>(json: unknown, statements: number): Promise<QueryResult<T>[]> {
		const envelope = await request(this.options, 'querying the D1 database', this.queryUrl, { method: 'POST', json })
		const checked = queryResultsSchema<T>().safeParse(envelope.result)
		if (!checked.success || checked.data.length !== statements) {
			throw new D1HttpError(`cloudflare: querying the D1 database: unexpected response (${statements} statement(s) sent)`)
		}
		return checked.data.map((result) => ({ results: result.results, changes: result.meta.changes }))
	}
}

const body = (statement: D1HttpStatement): { sql: string; params: readonly string[] } => ({ sql: statement.sql, params: statement.params })

/**
 * One API call with the account token, no redirect followed: its envelope, only when it answers success. A refusal names
 * the operation, the HTTP status and Cloudflare's numeric error codes, never their text, which may echo a value.
 */
async function request(
	options: D1HttpOptions,
	what: string,
	url: string,
	init: { readonly method: string; readonly json?: unknown },
): Promise<z.infer<typeof envelopeSchema>> {
	const response = await options.fetch(url, {
		method: init.method,
		headers: {
			authorization: `Bearer ${options.apiToken}`,
			...(init.json === undefined ? {} : { 'content-type': 'application/json' }),
		},
		...(init.json === undefined ? {} : { body: JSON.stringify(init.json) }),
		redirect: 'manual',
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
	})
	const envelope = envelopeSchema.safeParse(await response.json<unknown>().catch(() => null))
	if (!envelope.success) throw new D1HttpError(`cloudflare: ${what}: unexpected response (HTTP ${response.status})`)
	if (!response.ok || !envelope.data.success) {
		const codes = (envelope.data.errors ?? []).flatMap((error) => error.code === undefined ? [] : [String(error.code)])
		throw new D1HttpError(`cloudflare: ${what} failed: HTTP ${response.status}${codes.length === 0 ? '' : `, error ${codes.join(', ')}`}`)
	}
	return envelope.data
}
