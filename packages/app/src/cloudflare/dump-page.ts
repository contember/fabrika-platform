// Reading the object's tables for a dump (ADR-0070): the export and the importer's verification page through a table by
// its rowid, and bound a page by how large its rows are, so a page of large rows never sits in memory whole.

import {
	OPS_DUMP_PAGE_ROWS,
	OPS_DUMP_PART_MAX_RAW_BYTES,
	type OpsDumpPageRow,
	type OpsDumpTablePlan,
	opsDumpValueBinding,
	readOpsDumpPage,
} from '@fabrika/auth-core'
import type { SqliteStorage, SqliteValue } from '@fabrika/db/sqlite'

type Storage = Pick<SqliteStorage, 'sql'>

/** `JSON.stringify` adds at most this to a value's text: the quotes, the tag and the separator. */
const VALUE_OVERHEAD = 8
/** A value that is no text or blob is at most this long: `-1.7976931348623157e+308`, `-9223372036854775808`, `null`. */
const SCALAR_BYTES = 32
/** workerd refuses an expression deeper than 100, and a sum is one deeper with each term, so many terms add up in groups. */
const SUM_GROUP = 10

/** One keyset page: its rows, at most how many bytes their lines take, and whether the table ends with it. */
export interface DumpPage {
	readonly rows: readonly OpsDumpPageRow[]
	readonly bytes: number
	readonly last: boolean
}

/**
 * The rows after the rowid `after` that fit `OPS_DUMP_PAGE_ROWS` rows and `OPS_DUMP_PART_MAX_RAW_BYTES` of lines, and at
 * least one, however large it is.
 */
export function readPage(storage: Storage, table: OpsDumpTablePlan, after: string | null): DumpPage {
	const bounds = rowBounds(storage, table, after)
	let count = 0
	let bytes = 0
	for (const bound of bounds) {
		if (count > 0 && bytes + bound > OPS_DUMP_PART_MAX_RAW_BYTES) {
			break
		}
		count++
		bytes += bound
	}
	return {
		rows: count === 0 ? [] : readRows(storage, table, after, count),
		bytes,
		last: count === bounds.length && bounds.length < OPS_DUMP_PAGE_ROWS,
	}
}

/**
 * For each of the next rows of a page, at most how many bytes its line takes. `octet_length` answers from the row's
 * header, where a text's length in characters reads the whole text.
 */
export function rowBounds(storage: Storage, table: OpsDumpTablePlan, after: string | null): number[] {
	const sizes = table.columns.map((column) => {
		const c = quoted(column)
		return `CASE WHEN typeof(${c}) IN ('text', 'blob') THEN 2 * octet_length(${c}) ELSE ${SCALAR_BYTES} END`
	})
	const fixed = `{"table":"${table.name}","row":[]}\n`.length + (table.columns.length + 1) * VALUE_OVERHEAD + SCALAR_BYTES
	const condition = keysetCondition(table, after)
	const groups: string[] = [String(fixed)]
	for (let start = 0; start < sizes.length; start += SUM_GROUP) {
		groups.push(`(${sizes.slice(start, start + SUM_GROUP).join(' + ')})`)
	}
	const query = `SELECT ${groups.join(' + ')} AS bound FROM ${source(table)} ${condition.sql}
		ORDER BY ${quoted(table.keyset)} LIMIT ${OPS_DUMP_PAGE_ROWS}`
	return storage.sql.exec(query, ...condition.bindings).toArray().map((row) => {
		const bound = row['bound']
		if (typeof bound !== 'number') {
			throw new Error("a row's bound reads as a number")
		}
		return bound
	})
}

/** The next `limit` rows: each its rowid as decimal text, then the rowid and every column through the wire's projection. */
export function readRows(storage: Storage, table: OpsDumpTablePlan, after: string | null, limit: number): OpsDumpPageRow[] {
	const condition = keysetCondition(table, after)
	return readOpsDumpPage((query) => storage.sql.exec(query, ...condition.bindings).toArray(), table, condition.sql, limit)
}

/** The keyset condition: the rowid after the cursor's, written back as the integer it was read as. */
function keysetCondition(table: OpsDumpTablePlan, after: string | null): { readonly sql: string; readonly bindings: SqliteValue[] } {
	if (after === null) {
		return { sql: '', bindings: [] }
	}
	const binding = opsDumpValueBinding({ type: 'integer', value: after })
	if (typeof binding.param !== 'string') {
		throw new Error('a rowid binds as its decimal text')
	}
	return { sql: `WHERE ${quoted(table.keyset)} > ${binding.sql}`, bindings: [binding.param] }
}

/** A table as a query reads it: qualified, so no common table expression of the query shadows it. */
function source(table: OpsDumpTablePlan): string {
	return `main.${quoted(table.name)}`
}

function quoted(name: string): string {
	return `"${name.replaceAll('"', '""')}"`
}
