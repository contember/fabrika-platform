// What a table's `live` may say (ADR-0106): the refusals, on values nobody type-checked, and the streams it leads to.

import { describe, expect, test } from 'bun:test'
import { liveTables } from '../live-tables'
import { readTables } from '../policy'

const vocabulary = {
	dimensions: { shelf: {} },
	actions: { 'books.read': 'Read', 'price.read': 'See the price' },
	relations: { borrowed: { dimension: 'shelf' }, keeps: { dimension: 'shelf' } },
}
const read = { read: ['books.read', 'price.read'] }

/** The streams of `books` with this `live`. */
function told(live: unknown, more: Record<string, unknown> = {}) {
	const columns = {
		shelves: { columns: ['id', 'name'], foreignKeys: [] },
		books: {
			columns: ['id', 'shelf_id', 'title', 'state', 'price', 'reader', 'opened', 'version'],
			foreignKeys: [{ columns: ['shelf_id'], table: 'shelves', references: ['id'] }],
		},
		borrowers: { columns: ['book', 'who'], foreignKeys: [], view: true },
		keepers: { columns: ['book', 'shelf'], foreignKeys: [], view: true },
	}
	const policies = {
		shelves: { scope: { dimension: 'shelf' }, actions: read },
		books: {
			scope: { child: 'shelves' },
			actions: read,
			version: 'version',
			columns: { price: { read: 'price.read' } },
			access: {
				borrowed: { view: 'borrowers', row: 'book', principal: 'who' },
				keeps: { view: 'keepers', row: 'book', member: 'shelf' },
			},
			live,
			...more,
		},
	}
	return liveTables(readTables(columns, policies, vocabulary))['books']
}

describe('live refuses', () => {
	test.each<[string, unknown, string]>([
		['a field it does not know', { audience: ['x'] }, 'audience'],
		['nothing said', {}, 'live declares nothing'],
		['a column the table lacks', { ignore: ['pages'] }, 'live.ignore names pages, which is not a column'],
		['a list that is no list', { ignore: 'opened' }, 'live.ignore takes a plain array of column names'],
		['to ignore whom a row is for', { ignore: ['reader'], person: 'reader' }, 'live.ignore names reader, which says which row it is'],
		['to ignore where a row lies', { ignore: ['shelf_id'] }, 'live.ignore names shelf_id, which says which row it is'],
		['a relation no view serves', { readers: ['owns'] }, 'live.readers names owns, which no access view of the table serves (borrowed, keeps)'],
		['a view that names a node', { readers: ['keeps'] }, 'live.readers names keeps, whose view lists a row for the members of a node'],
		['readers that are no list', { readers: 'borrowed' }, 'live.readers takes a plain array of relations'],
		['to publish no column', { published: { columns: [] } }, 'live.published.columns names no column'],
		['to publish and say no column', { published: { when: { state: { eq: 'out' } } } }, 'live.published.columns names no column'],
		['to publish a column the table lacks', { published: { columns: ['pages'] } }, 'live.published.columns names pages, which is not a column'],
		["to publish the row's version", { published: { columns: ['title', 'version'] } }, "live.published.columns names version, the row's version"],
		['to publish what it ignores', { ignore: ['opened'], published: { columns: ['opened'] } }, 'live.ignore names opened, which live.published shows'],
		['to publish by another row', { published: { when: { 'shelf_id.name': { eq: 'A' } }, columns: ['title'] } }, 'reads more than the row itself'],
		['a field of published it does not know', { published: { columns: ['title'], to: 'all' } }, 'to'],
	])('%s', (_name, live, message) => {
		expect(() => told(live)).toThrow(message)
	})

	test('a person some of its readers may not see', () => {
		expect(() => told({ person: 'reader' }, { columns: { reader: { read: 'price.read' } } })).toThrow(
			'live.person names reader, which has a read action of its own',
		)
	})

	test('readers of a row that lies somewhere they may not see', () => {
		expect(() => told({ readers: ['borrowed'] }, { columns: { shelf_id: { read: 'price.read' } } })).toThrow(
			'live.readers takes no table whose shelf_id, which says which row it is or where it lies, has a read action of its own',
		)
	})

	test('a view: the tables it reads say what changed', () => {
		const columns = { shelves: { columns: ['id'], foreignKeys: [] }, full: { columns: ['id', 'shelf_id'], foreignKeys: [], view: true } }
		const policies = {
			shelves: { scope: { dimension: 'shelf' }, actions: read },
			full: { scope: { child: 'shelves', key: 'id', column: 'shelf_id' }, actions: read, live: false },
		}
		expect(() => readTables(columns, policies, { ...vocabulary, relations: {} })).toThrow('full: a view takes no live')
	})
})

describe('live says', () => {
	const kinds = (table: ReturnType<typeof told>) =>
		table?.streams.map(({ name, kind, columns }) => [name.replace(/:[0-9a-f]{12}/, ':price'), kind, columns])
	const open = ['id', 'reader', 'shelf_id', 'state', 'title']

	test('a stream beside each of its own for the readers of a view, and one of what is published', () => {
		expect(kinds(told({ ignore: ['opened'], readers: ['borrowed'], published: { when: { state: { eq: 'out' } }, columns: ['title', 'state'] } })))
			.toEqual([
				['books', 'rows', open],
				['books%borrowed', 'rows', open],
				['books%borrowed:price', 'columns', ['price']],
				['books.published', 'published', ['state', 'title']],
				['books:price', 'columns', ['price']],
			])
	})

	test('a column every action reads is kept apart where two of them read by a condition of their own', () => {
		const everybody = { columns: { price: { read: ['price.read', 'books.read'] } } }
		const out = { state: { eq: 'out' } }
		expect(kinds(told(undefined, { ...everybody, when: { 'books.read': out } }))).not.toContainEqual([expect.any(String), 'columns', ['price']])
		const apart = kinds(told(undefined, { ...everybody, when: { 'books.read': out, 'price.read': { state: { eq: 'new' } } } }))
		expect(apart?.filter(([, kind]) => kind === 'columns')).toHaveLength(2)
		expect(apart?.filter(([, kind]) => kind === 'rows').map(([, , columns]) => columns)).toEqual([
			[...open, 'opened'].sort(),
			[...open, 'opened'].sort(),
		])
	})

	test('the view of a stream and the rows that are published, and nothing of either where neither is declared', () => {
		const table = told({ readers: ['borrowed'], published: { when: { state: { eq: 'out' } }, columns: ['title'] } })
		const readers = { view: 'borrowers', row: 'book', principal: 'who' }
		expect(table?.streams.map(({ name, readers }) => [name.includes('%'), readers])).toEqual([
			[false, null],
			[true, readers],
			[true, readers],
			[false, null],
			[false, null],
		])
		expect(table?.streams.find((stream) => stream.kind === 'published')?.when).toEqual({ state: { eq: 'out' } })
		expect(kinds(told(undefined))?.map(([name]) => name)).toEqual(['books', 'books:price'])
	})
})
