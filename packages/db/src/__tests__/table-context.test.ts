// A layer builds each table's context once: `ctx.db` asks for every table's on every request, and a context depends on
// the layer's tables alone. Two layers over the same tables never share one, since each has its own connection.

import { describe, expect, spyOn, test } from 'bun:test'
import { QueryRefusedError } from '../errors'
import { bindScopedDatabase, dataAccessOf, type DataSite } from '../framework'
import * as policy from '../policy'
import { frameworkSideOf } from '../registry'
import { openSqlite } from '../sqlite'
import { bunSqliteStorage } from '../sqlite-bun'
import { scoped } from '../store'
import { TestAuthority } from './fixtures/authority'
import { viewMigration, viewTables } from './fixtures/view-layer'

function sideOf(layer: object) {
	const side = frameworkSideOf(layer)
	if (side === undefined) {
		throw new TypeError('not a layer')
	}
	return side
}

describe('table contexts of a layer', () => {
	test('a dimension and a child table answer the same context on every request', () => {
		const side = sideOf(scoped(viewTables))
		expect(side.tableContext('projects', 'dimension')).toBe(side.tableContext('projects', 'dimension'))
		expect(side.tableContext('events', 'child')).toBe(side.tableContext('events', 'child'))
	})

	test('a view read through its parent keeps the parent context it was built with', () => {
		const side = sideOf(scoped(viewTables))
		const view = side.tableContext('event_notes', 'child')
		expect(view.through?.table).toBe('projects')
		expect(side.tableContext('event_notes', 'child').through).toBe(view.through)
	})

	test('two layers over the same tables keep their own contexts', () => {
		const one = sideOf(scoped(viewTables)).tableContext('projects', 'dimension')
		const other = sideOf(scoped(viewTables)).tableContext('projects', 'dimension')
		expect(other).not.toBe(one)
		expect(other.connection).not.toBe(one.connection)
	})

	test('an unknown table or a table of another scope is still refused', () => {
		const side = sideOf(scoped(viewTables))
		expect(() => side.tableContext('nope', 'dimension')).toThrow(QueryRefusedError)
		expect(() => side.tableContext('events', 'dimension')).toThrow(QueryRefusedError)
		side.tableContext('projects', 'dimension')
		expect(() => side.tableContext('projects', 'child')).toThrow(QueryRefusedError)
	})

	test('a second request builds no table context again', () => {
		const storage = bunSqliteStorage()
		storage.sql.exec(viewMigration)
		const layer = scoped(viewTables)
		const alice = new TestAuthority('user:alice')
		bindScopedDatabase(layer, { database: openSqlite(storage), capabilities: alice })
		const data = dataAccessOf(layer)
		const request = () => {
			const transaction = data.invocation(true)
			const site: DataSite = { kind: 'query', unscoped: {}, principal: 'user:alice', check: () => undefined, session: () => transaction.session() }
			const app = data.handles(site).app(alice.app('projects.read'))
			expect(Reflect.get(app, 'projects')).toBeDefined()
		}
		const built = spyOn(policy, 'pathWriters')
		try {
			request()
			const first = built.mock.calls.length
			expect(first).toBeGreaterThan(0)
			request()
			expect(built.mock.calls.length).toBe(first)
		} finally {
			built.mockRestore()
		}
	})
})
