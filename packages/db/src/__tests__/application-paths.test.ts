// A `when` path between application tables, against a REAL Postgres: the line of a closed order is refused, and until
// a line's insert commits, its order stays as the condition read it. Skips cleanly (with a reason) when
// FABRIKA_TEST_POSTGRES_URL is unset:
//
//   docker run --rm -d --network host --tmpfs /var/lib/postgresql/data -e PGPORT=55433 -e POSTGRES_PASSWORD=postgres -e POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256 postgres:17 -c listen_addresses=127.0.0.1
//   FABRIKA_TEST_POSTGRES_URL=postgres://postgres:postgres@127.0.0.1:55433/postgres bun test packages/db
//
// The URL is a credential: it is never logged.

import type { TypedColumnList } from '@fabrika/db'
import { openPostgres } from '@fabrika/db/postgres'
import { SQL } from 'bun'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import type { ColumnType } from 'kysely'
import type { Database } from '../database'
import { QueryRefusedError } from '../errors'
import { bindScopedDatabaseProvisionally, dataAccessOf, type DataSite } from '../framework'
import { defineTables } from '../policy'
import { scoped } from '../store'
import { TestAuthority } from './fixtures/authority'
import { call } from './fixtures/harness'

const URL_VAR = 'FABRIKA_TEST_POSTGRES_URL'
const url = process.env[URL_VAR]
const hasPostgres = url !== undefined && url !== ''

if (!hasPostgres) {
	console.warn(`application-paths.test.ts skipped: set ${URL_VAR} to run the Postgres-backed tests`)
}

const schema = `db_${Bun.randomUUIDv7().replaceAll('-', '').slice(-12)}`
const alice = new TestAuthority('user:alice')
let database: Database

const migration = `
create table orders (id text not null primary key, closed boolean not null);
create table order_lines (id text not null primary key, order_id text not null references orders (id), qty integer not null);
insert into orders (id, closed) values ('o-open', false), ('o-spare', false), ('o-closed', true);
insert into order_lines (id, order_id, qty) values ('l-closed', 'o-closed', 1);
`

interface DB {
	orders: { id: string; closed: ColumnType<boolean, boolean, boolean> }
	order_lines: { id: string; order_id: string; qty: number }
}

const columns: TypedColumnList<DB> = {
	orders: { columns: ['id', 'closed'], foreignKeys: [], booleans: ['closed'], notNull: ['id', 'closed'] },
	order_lines: {
		columns: ['id', 'order_id', 'qty'],
		foreignKeys: [{ columns: ['order_id'], table: 'orders', references: ['id'] }],
		notNull: ['id', 'order_id', 'qty'],
	},
}

const vocabulary = {
	app: 'orders',
	dimensions: {},
	actions: { 'orders.read': 'Read the orders', 'lines.write': 'Edit the lines of an open order' },
	roles: {},
} as const

const tables = defineTables(vocabulary, columns)({
	orders: { scope: { app: 'the orders' }, actions: { read: 'orders.read' } },
	order_lines: {
		scope: { app: 'the lines of an order' },
		actions: { read: 'orders.read', insert: 'lines.write', update: 'lines.write' },
		insert: ['order_id', 'qty'],
		update: ['qty'],
		when: { 'lines.write': { 'order_id.closed': { eq: false } } },
	},
})

async function admin<T>(work: (sql: SQL) => Promise<T>): Promise<T> {
	const sql = new SQL({ url, adapter: 'postgres', max: 1 })
	try {
		return await work(sql)
	} finally {
		await sql.close()
	}
}

/** Runs `statement` in a transaction of its own that waits at most 300 ms for a lock: what a concurrent writer gets. */
function concurrently(statement: string): Promise<string> {
	return admin((sql) =>
		sql.begin(async (tx) => {
			await tx.unsafe(`set local search_path to ${schema}; set local lock_timeout = '300ms'`)
			await tx.unsafe(statement)
		})
	).then(() => 'written', () => 'blocked')
}

/** Runs `method` of the `lines.write` handle of order_lines and keeps its transaction open while `meanwhile` runs; then commits. */
async function whileWriting<T>(method: string, args: readonly unknown[], meanwhile: () => Promise<T>): Promise<T> {
	const layer = scoped(tables)
	bindScopedDatabaseProvisionally(layer, { database, capabilities: alice })
	const data = dataAccessOf(layer)
	const transaction = data.invocation(false)
	const site: DataSite = {
		kind: 'mutation',
		unscoped: {},
		principal: 'user:alice',
		check() {
			if (transaction.ended) throw new QueryRefusedError('ended', 'this invocation has ended')
		},
		session: () => transaction.session(),
	}
	try {
		await call(Reflect.get(data.handles(site).app(alice.app('lines.write')), 'order_lines'), method, ...args)
		const result = await meanwhile()
		await transaction.commit()
		return result
	} catch (error) {
		await transaction.rollback()
		throw error
	}
}

beforeAll(async () => {
	if (!hasPostgres) return
	await admin(async (sql) => {
		await sql.unsafe(`create schema ${schema}`)
		await sql.unsafe(`set search_path to ${schema}; ${migration}`)
	})
	database = openPostgres({ url: url ?? '', schema, max: 2 })
})

afterAll(async () => {
	if (!hasPostgres) return
	await database.close()
	await admin((sql) => sql.unsafe(`drop schema ${schema} cascade`))
})

describe.skipIf(!hasPostgres)("an application table's condition along a key into another application table", () => {
	test("a closed order's line is neither inserted nor updated", async () => {
		await expect(whileWriting('insert', [{ order_id: 'o-closed', qty: 2 }], async () => undefined)).rejects.toThrow(
			'outside what lines.write inserts into order_lines',
		)
		await expect(whileWriting('update', ['l-closed', { qty: 2 }], async () => undefined)).rejects.toThrow('order_lines not found')
		expect(await admin((sql) => sql.unsafe(`select order_id, qty from ${schema}.order_lines order by id`))).toEqual([{ order_id: 'o-closed', qty: 1 }])
	})

	test('an update that names the order is refused before the database, since no update writes a path column', async () => {
		await expect(whileWriting('update', ['l-closed', { order_id: 'o-open' }], async () => undefined)).rejects.toThrow(
			'order_id is not an update column of order_lines (update columns: qty)',
		)
		expect(await admin((sql) => sql.unsafe(`select order_id from ${schema}.order_lines where id = 'l-closed'`))).toEqual([{ order_id: 'o-closed' }])
	})

	test('an insert holds the order it read until the commit, and no other order', async () => {
		const outcome = await whileWriting('insert', [{ order_id: 'o-open', qty: 3 }], async () => ({
			named: await concurrently("update orders set closed = true where id = 'o-open'"),
			other: await concurrently("update orders set closed = true where id = 'o-spare'"),
		}))
		expect(outcome).toEqual({ named: 'blocked', other: 'written' })
	})
})
