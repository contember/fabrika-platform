// Which role families `testDatabase` drops when several working copies test on one server, each in a database of its
// own: roles are the server's, the lock that holds a family is one database's. Every case creates its own databases.
// Needs FABRIKA_TEST_POSTGRES_URL (a superuser) and skips cleanly without it; no assertion prints the URL.

import { SQL } from 'bun'
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod/v4'
import { testDatabase } from '../testing'

// Each case migrates several test databases, which outlasts the 5 s default on a loaded host.
setDefaultTimeout(30_000)

const URL_VAR = 'FABRIKA_TEST_POSTGRES_URL'
const url = process.env[URL_VAR] ?? ''
const hasPostgres = url !== ''
if (!hasPostgres) console.warn(`testing-reclaim.test.ts skipped: set ${URL_VAR} to run the Postgres-backed tests`)

const migrations = mkdtempSync(join(tmpdir(), 'fabrika-db-reclaim-'))
writeFileSync(join(migrations, '20261009120000_init.sql'), 'CREATE TABLE notes (id TEXT PRIMARY KEY);')
afterAll(() => rmSync(migrations, { recursive: true, force: true }))

const hex = (length: number) => crypto.randomUUID().replaceAll('-', '').slice(0, length)
const nameRows = z.array(z.object({ name: z.string() }))

/** Opens a test database in the database `databaseUrl` names, as one test file does, closes it and answers its schema. */
async function run(databaseUrl: string): Promise<string> {
	process.env[URL_VAR] = databaseUrl
	const opening = testDatabase({ migrations, label: 'reclaim.test.ts' })
	process.env[URL_VAR] = url
	const opened = await opening
	if (opened === null) throw new Error('a test database was expected')
	await opened.close()
	return opened.schema
}

describe.skipIf(!hasPostgres)("a run's cleanup on a server that several databases share", () => {
	let admin: SQL
	const databases = new Set<string>()
	const roles = new Set<string>()

	beforeAll(() => {
		admin = new SQL({ url, adapter: 'postgres', max: 1 })
	})

	afterEach(async () => {
		for (const name of databases) await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
		for (const name of roles) await admin.unsafe(`DROP ROLE IF EXISTS ${name}`)
		databases.clear()
		roles.clear()
	})

	afterAll(() => admin.close())

	async function database(): Promise<{ readonly name: string; readonly url: string }> {
		const name = `fabrika_reclaim_${hex(12)}`
		databases.add(name)
		await admin.unsafe(`CREATE DATABASE ${name}`)
		const own = new URL(url)
		own.pathname = `/${name}`
		return { name, url: own.toString() }
	}

	/** The roles of a run that has created nothing else yet, named as the run of `schema` named its own. */
	async function createRoles(schema: string): Promise<readonly string[]> {
		const family = schema.slice('app_'.length).replace(/[0-9a-f]{16}$/, hex(16))
		const names = [`app_${family}`, `run_${family}`]
		for (const name of names) {
			roles.add(name)
			await admin.unsafe(`CREATE ROLE ${name}`)
		}
		return names
	}

	const existing = async (names: readonly string[]): Promise<readonly string[]> =>
		nameRows.parse(await admin.unsafe('SELECT rolname AS name FROM pg_roles WHERE rolname IN ($1, $2) ORDER BY 1', [...names])).map((row) => row.name)

	test("leaves the roles another database's run has just created, and drops them in that database once nothing holds them", async () => {
		const one = await database()
		const other = await database()
		const created = await createRoles(await run(one.url))
		await run(other.url)
		expect(await existing(created)).toEqual(created)
		await run(one.url)
		expect(await existing(created)).toEqual([])
	})

	test('drops the roles of a database that is gone, also when the run of another database drops them first', async () => {
		const gone = await database()
		const other = await database()
		const schema = await run(gone.url)
		// Both exist before their database goes: from then on any run on this server may drop them.
		const alone = await createRoles(schema)
		const contested = await createRoles(schema)
		const first = new SQL({ url, adapter: 'postgres', max: 1 })
		let running: Promise<string> | undefined
		try {
			await first.begin(async (tx) => {
				await tx.unsafe(`DROP ROLE ${contested.join(', ')}`)
				await admin.unsafe(`DROP DATABASE ${gone.name}`)
				let settled = false
				running = run(other.url)
				running.then(() => settled = true, () => settled = true)
				// The run reads the roles as still there, so its own drop waits for this transaction.
				const waiting = async () =>
					nameRows.parse(await admin.unsafe(`SELECT datname AS name FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock'`, [other.name]))
						.length > 0
				while (!settled && !(await waiting())) await Bun.sleep(10)
				expect(settled).toBe(false)
			})
			await running
		} finally {
			await first.close()
		}
		expect(await existing(alone)).toEqual([])
		expect(await existing(contested)).toEqual([])
	})

	test('drops no schema whose name carries the id of another database, not even of one that is gone', async () => {
		const gone = await database()
		const other = await database()
		const schema = await run(gone.url)
		await admin.unsafe(`DROP DATABASE ${gone.name}`)
		const inside = new SQL({ url: other.url, adapter: 'postgres', max: 1 })
		try {
			await inside.unsafe(`CREATE SCHEMA ${schema}`)
			await run(other.url)
			expect(nameRows.parse(await inside.unsafe('SELECT nspname AS name FROM pg_namespace WHERE nspname = $1', [schema]))).toEqual([{ name: schema }])
		} finally {
			await inside.close()
		}
	})

	test('a schema it could not drop is an error, also when no role of its family is left', async () => {
		const one = await database()
		// Every session of this database gives a lock up soon, so the drop fails instead of waiting for the reader.
		await admin.unsafe(`ALTER DATABASE ${one.name} SET lock_timeout = '200ms'`)
		const schema = `app_test_${hex(16)}`
		const inside = new SQL({ url: one.url, adapter: 'postgres', max: 1 })
		try {
			await inside.unsafe(`CREATE SCHEMA ${schema}; CREATE TABLE ${schema}.notes (id TEXT)`)
			await inside.begin(async (tx) => {
				await tx.unsafe(`SELECT * FROM ${schema}.notes`)
				await expect(run(one.url)).rejects.toThrow('canceling statement due to lock timeout')
			})
		} finally {
			await inside.close()
		}
	})

	test('drops a family an earlier release named where its schema is, and leaves it alone where it is not', async () => {
		const one = await database()
		const other = await database()
		const family = `test_${hex(16)}`
		const names = [`app_${family}`, `run_${family}`] as const
		for (const name of names) roles.add(name)
		const inside = new SQL({ url: one.url, adapter: 'postgres', max: 1 })
		await inside.begin(async (tx) => {
			for (const name of names) await tx.unsafe(`CREATE ROLE ${name}`)
			await tx.unsafe(`CREATE SCHEMA ${names[0]} AUTHORIZATION ${names[0]}`)
		})
		await inside.close()
		await run(other.url)
		expect(await existing(names)).toEqual(names)
		await run(one.url)
		expect(await existing(names)).toEqual([])
	})
})
