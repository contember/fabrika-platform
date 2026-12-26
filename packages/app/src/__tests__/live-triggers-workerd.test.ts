// The live triggers in workerd (ADR-0106), whose SQLite bounds an expression and a statement more tightly than Bun's and
// refuses more: the object keeps them as they are written, and they tell of random writes what they tell in Bun.

import { sqliteLiveTriggers } from '@fabrika/db/live-triggers'
import { SQLITE_FRAMEWORK_MIGRATIONS } from '@fabrika/db/migrations-sqlite'
import { contractLiveTables, tablePolicies } from '@fabrika/db/tables'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'
import { z } from 'zod/v4'
import { liveMigration, liveWorld } from '../../../db/src/__tests__/fixtures/live-world'
import { insertion, randomWrite, rowList, TABLES, worldOf, Writes } from '../../../db/src/__tests__/fixtures/live-writes'
import { bunSqliteStorage } from '../../../db/src/sqlite-bun'
import { bundleWorker, serveWorkerd, type WorkerdServer } from './workerd-server'

const CONFIG = `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
	services = [(name = "main", worker = .main), (name = "disk", disk = (path = ".", writable = true))],
	sockets = [(name = "http", http = (), service = "main")],
);
const main :Workerd.Worker = (
	modules = [(name = "worker.mjs", esModule = embed "worker.mjs")],
	compatibilityDate = "2025-10-01",
	compatibilityFlags = ["nodejs_compat_v2"],
	durableObjectNamespaces = [(className = "LiveTriggers", uniqueKey = "triggers", enableSql = true)],
	durableObjectStorage = (localDisk = "disk"),
	bindings = [(name = "OBJECT", durableObjectNamespace = "LiveTriggers")],
);
`

const answerSchema = z.object({ wrote: z.boolean(), told: z.array(z.array(z.string())) })
const triggers = sqliteLiveTriggers(contractLiveTables({ tables: tablePolicies(liveWorld) }))
const migrations = [{ name: '20260101000000_init.sql', sql: liveMigration('sqlite') }]

let server: WorkerdServer
beforeAll(async () => {
	server = await serveWorkerd({ 'config.capnp': CONFIG, 'worker.mjs': bundleWorker(join(import.meta.dir, 'fixtures', 'live-triggers-worker.ts')) })
})
afterAll(() => server.stop())

const send = async (statements: readonly string[]) => {
	const response = await fetch(`http://${server.host}/`, { method: 'POST', body: JSON.stringify({ migrations, triggers, statements }) })
	if (!response.ok) throw new Error(`the object answered ${response.status}: ${server.output()}`)
	return answerSchema.parse(await response.json())
}

test('it keeps every trigger as written, so the next boot writes nothing, and each write tells what it tells in Bun', async () => {
	const { sql } = bunSqliteStorage()
	for (const { sql: text } of [...SQLITE_FRAMEWORK_MIGRATIONS, ...migrations, ...triggers]) sql.exec(text)
	const rows = async (text: string) => rowList.parse(sql.exec(text).toArray())
	const statements: string[] = []
	const told: string[][] = []
	const write = (statement: string): void => {
		sql.exec('delete from fabrika_live_changes')
		try {
			sql.exec(statement)
		} catch (error) {
			if (error instanceof Error && /constraint/i.test(error.message)) return
			throw error
		}
		statements.push(statement)
		told.push(sql.exec('select topic from fabrika_live_changes order by topic').toArray().map((row) => String(row['topic'])))
	}
	const writes = new Writes('sqlite', 7)
	for (const table of [...Object.keys(TABLES), ...Object.keys(TABLES)]) {
		const statement = insertion(writes, await worldOf({ rows }), table)
		if (statement !== undefined) write(statement)
	}
	for (let step = 0; step < 400; step++) write(randomWrite(writes, await worldOf({ rows })))
	expect(told.filter((topics) => topics.length > 0).length).toBeGreaterThan(200)

	const first = await send(statements)
	expect(first.wrote).toBe(true)
	expect(first.told).toEqual(told)
	expect((await send([])).wrote).toBe(false)
})
