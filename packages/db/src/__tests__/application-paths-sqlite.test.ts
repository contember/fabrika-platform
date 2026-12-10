// A `when` path between application tables, on SQLite: the lines of a closed order are frozen by the policy, on every
// write the condition's action makes. Application tables have no tenant, so the hop needs no key that holds one; a
// dimension table's row still never hops into an application table.

import { beforeEach, describe, expect, test } from 'bun:test'
import type { ConditionPolicy } from '../conditions'
import { bindScopedDatabase, type DataAccess, dataAccessOf, type DataHandles, type DataSite } from '../framework'
import type { DataKind } from '../orm-types'
import { defineTables } from '../policy'
import { openSqlite } from '../sqlite'
import { type BunSqliteStorage, bunSqliteStorage } from '../sqlite-bun'
import { scoped } from '../store'
import type { TypedColumnList } from '../vocabulary-tables'
import { TestAuthority } from './fixtures/authority'

const vocabulary = {
	app: 'orders',
	dimensions: { shop: {} },
	actions: {
		'orders.read': 'Read the orders',
		'orders.close': 'Close an order',
		'lines.write': 'Edit the lines of an open order',
		'lines.move': 'Move a line to another order',
	},
	roles: {},
} as const

interface DB {
	shops: { id: string; version: number }
	orders: { id: string; closed: number }
	order_lines: { id: string; order_id: string; qty: number }
	notes: { id: string; shop_id: string; order_id: string; body: string }
}

const columns: TypedColumnList<DB> = {
	shops: { columns: ['id', 'version'], foreignKeys: [], notNull: ['id', 'version'] },
	orders: { columns: ['id', 'closed'], foreignKeys: [], notNull: ['id', 'closed'] },
	order_lines: {
		columns: ['id', 'order_id', 'qty'],
		foreignKeys: [{ columns: ['order_id'], table: 'orders', references: ['id'] }],
		notNull: ['id', 'order_id', 'qty'],
	},
	notes: {
		columns: ['id', 'shop_id', 'order_id', 'body'],
		foreignKeys: [
			{ columns: ['shop_id'], table: 'shops', references: ['id'] },
			{ columns: ['order_id'], table: 'orders', references: ['id'] },
		],
		notNull: ['id', 'shop_id', 'order_id', 'body'],
	},
}

const OPEN: ConditionPolicy<'id' | 'order_id' | 'qty'> = { 'order_id.closed': { eq: 0 } }

interface Conditions {
	readonly orders?: ConditionPolicy<'id' | 'closed'>
	readonly notes?: ConditionPolicy<'id' | 'shop_id' | 'order_id' | 'body'>
	/** What the lines' updates write; by default only the quantity. */
	readonly update?: readonly ('qty' | 'order_id')[]
	readonly orderWriters?: readonly ('lines.write' | 'lines.move')[]
}

function tablesWith(lines: ConditionPolicy<'id' | 'order_id' | 'qty'>, { orders, notes, update = ['qty'], orderWriters }: Conditions = {}) {
	return defineTables(vocabulary, columns)({
		shops: { scope: { dimension: 'shop' }, actions: { read: 'orders.read' }, version: 'version' },
		orders: {
			scope: { app: 'the orders' },
			actions: { read: 'orders.read', update: 'orders.close' },
			update: ['closed'],
			...(orders === undefined ? {} : { when: { 'orders.close': orders } }),
		},
		order_lines: {
			scope: { app: 'the lines of an order' },
			actions: { read: 'orders.read', insert: 'lines.write', update: 'lines.write', delete: 'lines.write' },
			insert: ['order_id', 'qty'],
			update,
			when: { 'lines.write': lines },
			...(orderWriters === undefined ? {} : { columns: { order_id: { write: orderWriters } } }),
		},
		notes: {
			scope: { child: 'shops' },
			actions: { read: 'orders.read', insert: 'lines.write' },
			insert: ['order_id', 'body'],
			...(notes === undefined ? {} : { when: { 'lines.write': notes } }),
		},
	})
}

const alice = new TestAuthority('user:alice')
let storage: BunSqliteStorage
let data: DataAccess

beforeEach(() => {
	storage = bunSqliteStorage()
	storage.sql.exec(`
		create table shops (id text not null primary key, version integer not null);
		create table orders (id text not null primary key, closed integer not null);
		create table order_lines (id text not null primary key, order_id text not null references orders (id), qty integer not null);
		create table notes (
			id text not null primary key,
			shop_id text not null references shops (id),
			order_id text not null references orders (id),
			body text not null
		);
		insert into shops (id, version) values ('s1', 1);
		insert into orders (id, closed) values ('o-open', 0), ('o-closed', 1);
		insert into order_lines (id, order_id, qty) values ('l-open', 'o-open', 1), ('l-closed', 'o-closed', 1);
	`)
	const layer = scoped(tablesWith(OPEN))
	bindScopedDatabase(layer, { database: openSqlite(storage), capabilities: alice })
	data = dataAccessOf(layer)
})

async function invoke<T>(kind: DataKind, work: (handles: DataHandles) => Promise<T>): Promise<T> {
	const transaction = data.invocation(kind === 'query')
	const site: DataSite = { kind, unscoped: {}, principal: 'user:alice', check: () => undefined, session: () => transaction.session() }
	try {
		const result = await work(data.handles(site))
		await transaction.commit()
		return result
	} catch (error) {
		await transaction.rollback()
		throw error
	}
}

async function call(handle: unknown, path: string, ...args: unknown[]): Promise<unknown> {
	const parts = path.split('.')
	const name = parts.pop() ?? ''
	const target = parts.reduce<unknown>((node, part) => (typeof node === 'object' && node !== null ? Reflect.get(node, part) : undefined), handle)
	const method: unknown = typeof target === 'object' && target !== null ? Reflect.get(target, name) : undefined
	if (typeof method !== 'function') throw new TypeError(`${path} is not a method of the handle`)
	return Reflect.apply(method, target, args)
}

const lines = (action: 'lines.write' | 'orders.close', path: string, ...args: unknown[]) =>
	invoke('mutation', (db) => call(db.app(alice.app(action)), path, ...args))
const stored = () => storage.sql.exec('select id, order_id, qty from order_lines order by id').toArray()

describe("an application table's condition along a key into another application table", () => {
	test('an insert under a closed order is refused, and one under an open order is written', async () => {
		await lines('lines.write', 'order_lines.insert', { order_id: 'o-open', qty: 2 })
		await expect(lines('lines.write', 'order_lines.insert', { order_id: 'o-closed', qty: 2 })).rejects.toThrow(
			'outside what lines.write inserts into order_lines',
		)
		expect(stored().filter((row) => Reflect.get(Object(row), 'qty') === 2)).toEqual([expect.objectContaining({ order_id: 'o-open' })])
	})

	test("an update and a removal of a closed order's line find no row, and an open order's line is written", async () => {
		await expect(lines('lines.write', 'order_lines.update', 'l-closed', { qty: 5 })).rejects.toThrow('order_lines not found')
		await expect(lines('lines.write', 'order_lines.remove', 'l-closed')).rejects.toThrow('order_lines not found')
		await lines('lines.write', 'order_lines.update', 'l-open', { qty: 5 })
		expect(stored()).toEqual([
			{ id: 'l-closed', order_id: 'o-closed', qty: 1 },
			{ id: 'l-open', order_id: 'o-open', qty: 5 },
		])
	})

	test('an update that names the order is refused before it reaches the database, so a line never moves under a closed order', async () => {
		await expect(lines('lines.write', 'order_lines.update', 'l-open', { order_id: 'o-closed' })).rejects.toThrow(
			'order_id is not an update column of order_lines (update columns: qty)',
		)
		expect(stored()).toEqual([
			{ id: 'l-closed', order_id: 'o-closed', qty: 1 },
			{ id: 'l-open', order_id: 'o-open', qty: 1 },
		])
	})

	test('closing the order freezes its lines from the next statement on', async () => {
		await lines('orders.close', 'orders.update', 'o-open', { closed: 1 })
		await expect(lines('lines.write', 'order_lines.update', 'l-open', { qty: 7 })).rejects.toThrow('order_lines not found')
		await expect(lines('lines.write', 'order_lines.insert', { order_id: 'o-open', qty: 7 })).rejects.toThrow(
			'outside what lines.write inserts into order_lines',
		)
		expect(stored()).toEqual([
			{ id: 'l-closed', order_id: 'o-closed', qty: 1 },
			{ id: 'l-open', order_id: 'o-open', qty: 1 },
		])
	})

	test('a some reads the rows of another application table naming the row: only an order with a line closes', async () => {
		const layer = scoped(tablesWith(OPEN, { orders: { some: { order_lines: { qty: { gt: 0 } } } } }))
		bindScopedDatabase(layer, { database: openSqlite(storage), capabilities: alice })
		data = dataAccessOf(layer)
		storage.sql.exec("insert into orders (id, closed) values ('o-empty', 0)")
		await expect(lines('orders.close', 'orders.update', 'o-empty', { closed: 1 })).rejects.toThrow('orders not found')
		await lines('orders.close', 'orders.update', 'o-open', { closed: 1 })
		expect(storage.sql.exec('select id, closed from orders order by id').toArray()).toEqual([
			{ id: 'o-closed', closed: 1 },
			{ id: 'o-empty', closed: 0 },
			{ id: 'o-open', closed: 1 },
		])
	})
})

describe('the policy keeps the column a path starts from out of every write', () => {
	const refusal = (writer: string) =>
		`order_lines: when.lines.write follows a path from order_id, so no update writes order_id: an update would point the row at rows the condition never judged; remove order_id from ${writer}, or drop the path`

	test('an update list that names it is refused, and an upsert, which updates that list, with it', () => {
		expect(() => tablesWith(OPEN, { update: ['qty', 'order_id'] })).toThrow(refusal('update'))
	})

	test('a column write action on it is refused', () => {
		expect(() => tablesWith(OPEN, { orderWriters: ['lines.move'] })).toThrow(refusal('its write actions'))
		expect(() => tablesWith(OPEN, { orderWriters: ['lines.move', 'lines.write'] })).toThrow(refusal('its write actions'))
	})

	test('a some of the rows naming the row starts from its key, which no update writes', () => {
		expect(() => tablesWith(OPEN, { orders: { some: { order_lines: { qty: { gt: 0 } } } } })).not.toThrow()
	})

	test('a policy whose writes leave the path column out parses', () => {
		expect(() => tablesWith(OPEN)).not.toThrow()
		// Without a path, the key is an ordinary column: an update or its own write action writes it.
		expect(() => tablesWith({ qty: { gt: 0 } }, { update: ['qty', 'order_id'] })).not.toThrow()
		expect(() => tablesWith({ qty: { gt: 0 } }, { orderWriters: ['lines.move'] })).not.toThrow()
	})
})

describe('the policy keeps a hop into an application table between application tables', () => {
	test("a dimension or child table's path does not reach an application table", () => {
		expect(() => tablesWith(OPEN, { notes: { 'order_id.closed': { eq: 0 } } })).toThrow(
			"notes: when.lines.write.order_id.closed: notes.order_id leads to orders, outside the row's own containment",
		)
	})

	test("an application table's some does not read the rows of a child table naming it", () => {
		expect(() => tablesWith(OPEN, { orders: { some: { notes: { body: { eq: 'ok' } } } } })).toThrow(
			"orders: when.orders.close.some: notes.order_id is outside orders's containment",
		)
	})
})
