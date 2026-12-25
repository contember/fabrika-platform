// The live triggers of a test database (ADR-0106): a deploy puts them in place for the contract, so the kit does too.

import { testKit } from '@fabrika/app/testing'
import type { SqlDialect } from '@fabrika/db'
import { contractLiveTables } from '@fabrika/db/tables'
import * as postgres from '@fabrika/db/testing'
import * as sqlite from '@fabrika/db/testing-sqlite'
import { expect, test } from 'bun:test'
import { runFixedStatement, sessionOf } from '../../../db/src/database'
import { compileContract } from '../contract/compile'
import { liveApp, liveContract, liveTables, quietApp } from './fixtures/live-app'

const url = process.env['FABRIKA_TEST_POSTGRES_URL']
if (url === undefined) console.info('test-kit-live.test.ts: the Postgres half is skipped; set FABRIKA_TEST_POSTGRES_URL to run it')

const label = 'test-kit-live.test.ts'
const COUNTS: Readonly<Record<SqlDialect, string>> = {
	postgres: `select count(*)::int as n from pg_trigger t join pg_class c on c.oid = t.tgrelid
where c.relnamespace = current_schema()::regnamespace and tgname like 'fabrika\\_live\\_%'`,
	sqlite: "select count(*) as n from sqlite_schema where type = 'trigger' and name like 'fabrika_live_%'",
}
const live = contractLiveTables(compileContract(liveContract, liveTables))
const open: Readonly<Record<SqlDialect, (options?: { live: typeof live }) => Promise<postgres.TestDatabase | null>>> = {
	postgres: (options) =>
		postgres.testDatabase({ migrations: new URL('./cloudflare-postgres-fixture/db/migrations/', import.meta.url), label, ...options }),
	sqlite: (options) => sqlite.testDatabase({ migrations: new URL('./cloudflare-fixture/db/migrations/', import.meta.url), label, ...options }),
}

test.each(['sqlite', 'postgres'] as const)('the first call of a kit finds the triggers of its contract in place on %s', async (dialect) => {
	const opened = await open[dialect]()
	if (opened === null) return
	try {
		const { database } = opened
		const triggers = () => runFixedStatement(sessionOf({ database }), COUNTS[dialect], [])
		expect(await triggers()).toEqual([{ n: 0 }])
		const kit = testKit(liveApp(), { database })
		expect((await kit.fetch('/healthz')).status).toBe(200)
		expect(await triggers()).toEqual([{ n: 3 }])
		// The next kit over the same database is of an application without `realtime`, whose deploy leaves none.
		const plain = testKit(quietApp(), { database })
		expect((await plain.fetch('/healthz')).status).toBe(200)
		expect(await triggers()).toEqual([{ n: 0 }])
	} finally {
		await opened.close()
	}
})

test.each(['sqlite', 'postgres'] as const)('a kit without `realtime` leaves none on %s, whoever put them there and however late', async (dialect) => {
	const opened = await open[dialect]({ live })
	if (opened === null) return
	try {
		const { database } = opened
		const triggers = () => runFixedStatement(sessionOf({ database }), COUNTS[dialect], [])
		expect(await triggers()).toEqual([{ n: 3 }])
		expect((await testKit(quietApp(), { database }).fetch('/healthz')).status).toBe(200)
		expect(await triggers()).toEqual([{ n: 0 }])
		// The first kit is still putting its own there when the second one is made.
		testKit(liveApp(), { database })
		expect((await testKit(quietApp(), { database }).fetch('/healthz')).status).toBe(200)
		expect(await triggers()).toEqual([{ n: 0 }])
	} finally {
		await opened.close()
	}
})
