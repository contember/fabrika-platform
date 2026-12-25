// The vault KEK rotation on a Cloudflare installation: `rotate-vault-key` against Control's D1 over the D1 HTTP API.
// The API is a fake `fetch` that runs each query on an in-memory SQLite with Control's shipped migrations, a batch in
// one transaction; Control's concurrent writes go to the same database between the run's read and its re-wrap.

import { refuseOverD1Limit } from '@fabrika/platform/testing'
import type { Database, SQLQueryBindings } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { D1HttpDatabase, D1HttpError } from '../bun/d1-http'
import { connectVaultDatabase, D1_REWRAP_BATCH_SIZE, rotateVaultKey } from '../bun/rotate-vault-key'
import { proxySecretPurpose } from '../proxy-secret'
import { appSecretPurpose } from '../secret-resolver'
import { Vault, vaultKeyCensus } from '../vault'
import { createHarness } from './helpers/harness'

function key(seed: number): string {
	return btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => (i * 11 + seed) % 256)))
}

const OLD = key(1)
const NEW = key(2)
const ACCOUNT = 'account-1'
const TOKEN = 'cf-token-secret'
const DATABASE = 'prod-fabrika-control'
const DATABASE_ID = 'd1-uuid-1'
const quiet = (): void => {}

interface Sent {
	readonly url: string
	readonly method: string
	readonly redirect: RequestRedirect | undefined
	readonly authorization: string | null
	readonly body: string
}

interface Statement {
	readonly sql: string
	readonly params: unknown[]
}

const statementSchema = (value: unknown): Statement | null => {
	if (typeof value !== 'object' || value === null || !('sql' in value) || typeof value.sql !== 'string') return null
	const params = 'params' in value ? value.params : []
	return Array.isArray(params) ? { sql: value.sql, params } : null
}

const envelope = (result: unknown, status = 200): Response =>
	Response.json({ success: status === 200, errors: status === 200 ? [] : [{ code: 7500, message: 'bad query' }], messages: [], result }, { status })

function execute(sqlite: Database, statement: Statement): { results: unknown[]; success: true; meta: { changes: number } } {
	refuseOverD1Limit(statement.params)
	const params: SQLQueryBindings[] = []
	for (const param of statement.params) {
		// The API takes every parameter as a string.
		if (typeof param !== 'string') throw new Error(`a parameter is not a string: ${typeof param}`)
		params.push(param)
	}
	if (/^\s*select/i.test(statement.sql)) {
		return { results: sqlite.query(statement.sql).all(...params), success: true, meta: { changes: 0 } }
	}
	return { results: [], success: true, meta: { changes: sqlite.query(statement.sql).run(...params).changes } }
}

/** The D1 HTTP API of one account holding one database, over `sqlite`. `beforeBatch` runs before a batch executes. */
function fakeD1Api(sqlite: Database, beforeBatch: () => Promise<void> = () => Promise.resolve(), maxBatch = Number.POSITIVE_INFINITY) {
	const sent: Sent[] = []
	const fetch = async (url: string, init: RequestInit): Promise<Response> => {
		const headers = new Headers(init.headers)
		const body = typeof init.body === 'string' ? init.body : ''
		sent.push({ url, method: init.method ?? 'GET', redirect: init.redirect, authorization: headers.get('authorization'), body })
		if (headers.get('authorization') !== `Bearer ${TOKEN}`) return envelope(null, 403)
		const base = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/d1/database`
		if (init.method === 'GET' && url.startsWith(`${base}?name=`)) {
			const name = new URL(url).searchParams.get('name')
			return envelope(name === DATABASE ? [{ uuid: DATABASE_ID, name: DATABASE }, { uuid: 'other', name: `${DATABASE}-staging` }] : [])
		}
		if (init.method !== 'POST' || url !== `${base}/${DATABASE_ID}/query`) return envelope(null, 404)
		const parsed: unknown = JSON.parse(body)
		if (typeof parsed === 'object' && parsed !== null && 'batch' in parsed && Array.isArray(parsed.batch)) {
			const statements = parsed.batch.map(statementSchema)
			// D1 bounds a batch (by its duration); the fake bounds it by its statement count.
			if (statements.length > maxBatch) return envelope(null, 400)
			await beforeBatch()
			sqlite.run('BEGIN')
			try {
				const results = statements.map((statement) => {
					if (statement === null) throw new Error('not a statement')
					return execute(sqlite, statement)
				})
				sqlite.run('COMMIT')
				return envelope(results)
			} catch {
				sqlite.run('ROLLBACK')
				return envelope(null, 400)
			}
		}
		const statement = statementSchema(parsed)
		if (statement === null) return envelope(null, 400)
		try {
			return envelope([execute(sqlite, statement)])
		} catch {
			return envelope(null, 400)
		}
	}
	return { fetch, sent }
}

/** Control's database with one row of each kind Control seals, under `OLD`; `control` is Control's own vault on it. */
async function installation() {
	const { sqlite, d1 } = createHarness()
	const control = await Vault.create(d1, OLD)
	const rows = [
		{ purpose: appSecretPurpose('acme', null, 'API_KEY'), value: 'all-env-value' },
		{ purpose: appSecretPurpose('acme', 'prod', 'API_KEY'), value: 'prod-value' },
		{ purpose: proxySecretPurpose('acme', 'prod'), value: 'proxy-secret-value' },
	]
	const seeded = await Promise.all(
		rows.map(async ({ purpose, value }) => ({ ref: await control.putSecret(purpose.scope, purpose.label, value), value })),
	)
	return { sqlite, d1, seeded }
}

/** The statement count of every batch request sent, in order. */
function batchSizes(sent: readonly Sent[]): number[] {
	return sent.flatMap((request) => {
		const parsed: unknown = request.body === '' ? null : JSON.parse(request.body)
		return typeof parsed === 'object' && parsed !== null && 'batch' in parsed && Array.isArray(parsed.batch) ? [parsed.batch.length] : []
	})
}

function open(fetch: ReturnType<typeof fakeD1Api>['fetch']): Promise<D1HttpDatabase> {
	return D1HttpDatabase.open({ accountId: ACCOUNT, apiToken: TOKEN, databaseName: DATABASE, fetch })
}

describe('rotate-vault-key on Cloudflare D1 over the HTTP API', () => {
	test('every row opens with the new key and none with the old one afterwards', async () => {
		const { sqlite, d1, seeded } = await installation()
		const api = fakeD1Api(sqlite)
		const lines: string[] = []

		const result = await rotateVaultKey({ db: await open(api.fetch), currentKey: OLD, newKey: NEW, check: false, log: (line) => lines.push(line) })

		expect(result.complete).toBe(true)
		expect(result.rewrapped).toBe(3)
		expect(result.after).toEqual({ rows: 3, openWithCurrent: 0, openWithNew: 3, unreadable: [] })
		expect(await vaultKeyCensus(d1, OLD, NEW)).toEqual({ rows: 3, openWithCurrent: 0, openWithNew: 3, unreadable: [] })
		const rotated = await Vault.create(d1, NEW)
		const old = await Vault.create(d1, OLD)
		for (const { ref, value } of seeded) {
			expect(await rotated.getSecret(ref)).toBe(value)
			await expect(old.getSecret(ref)).rejects.toThrow()
		}
		// Every request carries the token as a bearer and follows no redirect; no key and no value leaves the machine or
		// reaches the log.
		expect(api.sent.length).toBeGreaterThan(0)
		for (const request of api.sent) {
			expect(request.redirect).toBe('manual')
			expect(request.authorization).toBe(`Bearer ${TOKEN}`)
			for (const secret of [OLD, NEW, TOKEN, 'prod-value']) expect(request.body).not.toContain(secret)
		}
		for (const secret of [OLD, NEW, TOKEN, 'prod-value']) expect(lines.join('\n')).not.toContain(secret)
	})

	test('a row Control writes under the old key during the run fails the census, and a re-run finishes it', async () => {
		const { sqlite, d1 } = await installation()
		const control = await Vault.create(d1, OLD)
		let late = ''
		const api = fakeD1Api(sqlite, async () => {
			if (late === '') late = await control.putSecret('app', 'app:acme/*/LATE', 'late-value')
		})
		const db = await open(api.fetch)

		const first = await rotateVaultKey({ db, currentKey: OLD, newKey: NEW, check: false, log: quiet })

		expect(first.complete).toBe(false)
		expect(first.after).toEqual({ rows: 4, openWithCurrent: 1, openWithNew: 3, unreadable: [] })
		const rerun = await rotateVaultKey({ db, currentKey: OLD, newKey: NEW, check: false, log: quiet })
		expect(rerun.rewrapped).toBe(1)
		expect(rerun.complete).toBe(true)
		expect(await (await Vault.create(d1, NEW)).getSecret(late)).toBe('late-value')
	})

	test('a value Control rotates under the old key during the run keeps its new value and fails the census', async () => {
		const { sqlite, d1, seeded } = await installation()
		const control = await Vault.create(d1, OLD)
		const target = seeded[1]
		if (target === undefined) throw new Error('no seeded row')
		let rotated = false
		const api = fakeD1Api(sqlite, async () => {
			if (rotated) return
			rotated = true
			await control.rotate(target.ref, 'prod-value-2')
		})
		const db = await open(api.fetch)

		const first = await rotateVaultKey({ db, currentKey: OLD, newKey: NEW, check: false, log: quiet })

		// The re-wrap is guarded on the data key it read, so it skips the rotated row instead of breaking it.
		expect(first.complete).toBe(false)
		expect(first.after).toEqual({ rows: 3, openWithCurrent: 1, openWithNew: 2, unreadable: [] })
		expect(await control.getSecret(target.ref)).toBe('prod-value-2')
		expect((await rotateVaultKey({ db, currentKey: OLD, newKey: NEW, check: false, log: quiet })).complete).toBe(true)
		expect(await (await Vault.create(d1, NEW)).getSecret(target.ref)).toBe('prod-value-2')
	})

	test('a row Control writes under the new key during the run is kept and the run completes', async () => {
		const { sqlite, d1 } = await installation()
		const control = await Vault.create(d1, NEW)
		let written = ''
		const api = fakeD1Api(sqlite, async () => {
			if (written === '') written = await control.putSecret('app', 'app:acme/*/NEW', 'new-key-value')
		})

		const result = await rotateVaultKey({ db: await open(api.fetch), currentKey: OLD, newKey: NEW, check: false, log: quiet })

		expect(result.complete).toBe(true)
		expect(result.after).toEqual({ rows: 4, openWithCurrent: 0, openWithNew: 4, unreadable: [] })
		expect(await control.getSecret(written)).toBe('new-key-value')
	})

	test("--check over the API writes nothing, and sends a batch of the re-wrap's shape", async () => {
		const { sqlite, d1 } = await installation()
		const api = fakeD1Api(sqlite)
		const stored = (): string => JSON.stringify(sqlite.query('SELECT * FROM vault ORDER BY id').all())
		const before = stored()

		const result = await rotateVaultKey({ db: await open(api.fetch), currentKey: OLD, newKey: NEW, check: true, log: quiet })

		expect(result.complete).toBe(false)
		expect(await vaultKeyCensus(d1, OLD, NEW)).toEqual({ rows: 3, openWithCurrent: 3, openWithNew: 0, unreadable: [] })
		expect(stored()).toBe(before)
		const probes = api.sent.filter((request) => request.body.includes('"batch"'))
		expect(probes).toHaveLength(1)
		expect(probes[0]?.body).toContain('UPDATE vault SET wrapped_dek = ?, dek_iv = ?, rotated_at = ?')
		expect(batchSizes(api.sent)).toEqual([3])
	})

	test('a vault larger than one batch is re-wrapped in batches the database takes, then counted once', async () => {
		const { sqlite, d1 } = createHarness()
		const control = await Vault.create(d1, OLD)
		for (let index = 0; index < 120; index++) await control.putSecret('app', `app:acme/*/KEY_${index}`, `value-${index}`)
		const api = fakeD1Api(sqlite, () => Promise.resolve(), D1_REWRAP_BATCH_SIZE)
		const db = await open(api.fetch)

		const check = await rotateVaultKey({ db, currentKey: OLD, newKey: NEW, check: true, log: quiet, batchSize: D1_REWRAP_BATCH_SIZE })
		const run = await rotateVaultKey({ db, currentKey: OLD, newKey: NEW, check: false, log: quiet, batchSize: D1_REWRAP_BATCH_SIZE })

		expect(check.complete).toBe(false)
		expect(run.complete).toBe(true)
		expect(run.rewrapped).toBe(120)
		expect(run.after).toEqual({ rows: 120, openWithCurrent: 0, openWithNew: 120, unreadable: [] })
		// The check's probe is the run's largest batch.
		expect(batchSizes(api.sent)).toEqual([50, 50, 50, 20])
	})

	test('--check refuses a batch size the database does not take, before any change', async () => {
		const { sqlite, d1 } = createHarness()
		const control = await Vault.create(d1, OLD)
		for (let index = 0; index < 60; index++) await control.putSecret('app', `app:acme/*/KEY_${index}`, `value-${index}`)
		const api = fakeD1Api(sqlite, () => Promise.resolve(), 10)
		const db = await open(api.fetch)

		await expect(rotateVaultKey({ db, currentKey: OLD, newKey: NEW, check: true, log: quiet, batchSize: D1_REWRAP_BATCH_SIZE })).rejects
			.toThrow('HTTP 400')
		expect(await vaultKeyCensus(d1, OLD, NEW)).toEqual({ rows: 60, openWithCurrent: 60, openWithNew: 0, unreadable: [] })
	})

	test('--check fails when the API refuses the batch, before any change', async () => {
		const { sqlite } = await installation()
		const api = fakeD1Api(sqlite)
		const fetch = (url: string, init: RequestInit): Promise<Response> =>
			typeof init.body === 'string' && init.body.includes('"batch"')
				? Promise.resolve(Response.json({ success: false, result: null, errors: [{ code: 10000, message: 'Authentication error' }] }, { status: 403 }))
				: api.fetch(url, init)

		await expect(rotateVaultKey({ db: await open(fetch), currentKey: OLD, newKey: NEW, check: true, log: quiet })).rejects.toThrow(
			'HTTP 403, error 10000',
		)
	})
})

describe('the D1 HTTP database', () => {
	test('refuses a database name the account does not hold', async () => {
		const { sqlite } = createHarness()
		const { fetch } = fakeD1Api(sqlite)

		await expect(D1HttpDatabase.open({ accountId: ACCOUNT, apiToken: TOKEN, databaseName: 'prod-other', fetch })).rejects.toThrow(
			'holds 0 D1 databases named prod-other',
		)
	})

	test('refuses a redirect instead of following it, naming no token', async () => {
		const fetch = (): Promise<Response> => Promise.resolve(new Response(null, { status: 307, headers: { location: 'https://elsewhere.example/' } }))

		const refused = D1HttpDatabase.open({ accountId: ACCOUNT, apiToken: TOKEN, databaseName: DATABASE, fetch })

		await expect(refused).rejects.toBeInstanceOf(D1HttpError)
		await expect(refused).rejects.toThrow('unexpected response (HTTP 307)')
		await refused.catch((error: unknown) => expect(String(error)).not.toContain(TOKEN))
	})

	test('refuses a lookup that does not fit one page', async () => {
		const fetch = (): Promise<Response> =>
			Promise.resolve(Response.json({ success: true, errors: [], result: [{ uuid: DATABASE_ID, name: DATABASE }], result_info: { total_count: 101 } }))

		await expect(D1HttpDatabase.open({ accountId: ACCOUNT, apiToken: TOKEN, databaseName: DATABASE, fetch })).rejects.toThrow(
			'does not fit one page',
		)
	})

	test('a refusal names the status and the error codes, never the text, which may echo a value or the token', async () => {
		const { sqlite } = createHarness()
		const api = fakeD1Api(sqlite)
		const fetch = (url: string, init: RequestInit): Promise<Response> =>
			init.method === 'POST'
				? Promise.resolve(
					Response.json({ success: false, result: null, errors: [{ code: 7500, message: `near "bound-value": ${TOKEN}` }] }, { status: 400 }),
				)
				: api.fetch(url, init)
		const db = await open(fetch)

		const refused = db.prepare('SELECT * FROM vault WHERE id = ?').bind('bound-value').all()

		await expect(refused).rejects.toThrow('querying the D1 database failed: HTTP 400, error 7500')
		await refused.catch((error: unknown) => {
			expect(String(error)).not.toContain('bound-value')
			expect(String(error)).not.toContain(TOKEN)
		})
	})

	// A failed answer must never read as an empty vault: a census of no rows counts as complete.
	const failedAnswers: ReadonlyArray<{ readonly name: string; readonly answer: unknown }> = [
		{ name: 'a failed envelope', answer: { success: false, errors: [], result: [{ success: true, results: [], meta: { changes: 0 } }] } },
		{ name: 'a failed statement', answer: { success: true, errors: [], result: [{ success: false, meta: { changes: 0 } }] } },
		{ name: 'a statement without rows', answer: { success: true, errors: [], result: [{ success: true, meta: { changes: 0 } }] } },
		{ name: 'no result for the statement', answer: { success: true, errors: [], result: [] } },
		{ name: 'no result at all', answer: { success: true, errors: [] } },
	]
	for (const { name, answer } of failedAnswers) {
		test(`a census over ${name} fails instead of reporting complete`, async () => {
			const { sqlite } = await installation()
			const api = fakeD1Api(sqlite)
			const fetch = (url: string, init: RequestInit): Promise<Response> =>
				init.method === 'POST' ? Promise.resolve(Response.json(answer)) : api.fetch(url, init)
			const db = await open(fetch)

			await expect(rotateVaultKey({ db, currentKey: OLD, newKey: NEW, check: true, log: quiet })).rejects.toBeInstanceOf(D1HttpError)
			await expect(rotateVaultKey({ db, currentKey: OLD, newKey: NEW, check: false, log: quiet })).rejects.toBeInstanceOf(D1HttpError)
		})
	}
})

describe('connectVaultDatabase', () => {
	const unused = (): Promise<Response> => Promise.reject(new Error('no request expected'))

	test('refuses both databases, and neither', async () => {
		await expect(connectVaultDatabase({ FABRIKA_CONTROL_DATABASE_URL: 'postgres://x', FABRIKA_CONTROL_D1_DATABASE: DATABASE }, unused)).rejects
			.toThrow('not both')
		await expect(connectVaultDatabase({}, unused)).rejects.toThrow('FABRIKA_CONTROL_D1_DATABASE (Cloudflare D1) is required')
	})

	test('a D1 database needs the account id and token', async () => {
		await expect(connectVaultDatabase({ FABRIKA_CONTROL_D1_DATABASE: DATABASE, CLOUDFLARE_API_TOKEN: TOKEN }, unused)).rejects.toThrow(
			'CLOUDFLARE_ACCOUNT_ID is required',
		)
		await expect(connectVaultDatabase({ FABRIKA_CONTROL_D1_DATABASE: DATABASE, CLOUDFLARE_ACCOUNT_ID: ACCOUNT }, unused)).rejects.toThrow(
			'CLOUDFLARE_API_TOKEN is required',
		)
	})

	test('opens the named D1 database with the account token', async () => {
		const { sqlite } = await installation()
		const api = fakeD1Api(sqlite)

		const connection = await connectVaultDatabase(
			{ FABRIKA_CONTROL_D1_DATABASE: DATABASE, CLOUDFLARE_ACCOUNT_ID: ACCOUNT, CLOUDFLARE_API_TOKEN: TOKEN },
			api.fetch,
		)

		expect(await vaultKeyCensus(connection.db, OLD, NEW)).toMatchObject({ rows: 3, openWithCurrent: 3 })
	})
})
