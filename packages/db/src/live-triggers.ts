// The triggers that write down what changed (ADR-0106), from the contract's `LiveTableArtifact` alone: whoever writes a
// row, a handler, a job, `psql` or a trigger of the application's own, its topics land in `fabrika_live_changes` within
// the same transaction. Postgres judges a whole statement at once over its transition tables, SQLite row by row.

import type { ConditionArtifact, LiveStreamArtifact, LiveTableArtifact } from '@fabrika/auth-core'
import { sha256Hex } from '@fabrika/auth-core'
import { PolicyError } from './errors'
import { isPlainIdentifier } from './identifier'
import { LIVE_CHANGES_TABLE } from './migrations'

type Dialect = 'postgres' | 'sqlite'
type Live = Readonly<Record<string, LiveTableArtifact>>

/** Every trigger and function of this file starts so. No migration may take such a name. */
export const LIVE_OBJECT_PREFIX = 'fabrika_live_'

/**
 * The setting under which the triggers do nothing. The runner sets it for a migration's own transaction, since the file
 * may drop a column a trigger reads and then write the table.
 */
export const LIVE_OFF = 'fabrika.live_off'

/** The function of one table, which its three triggers run, with the body the catalog keeps to the letter. */
export interface PostgresLiveFunction {
	readonly name: string
	readonly table: string
	readonly body: string
}

/** One trigger on SQLite, as `sqlite_schema` keeps it. */
export interface SqliteLiveTrigger {
	readonly name: string
	readonly table: string
	readonly sql: string
}

export const quoted = (name: string): string => {
	if (!isPlainIdentifier(name)) throw new PolicyError(`${name} is no plain identifier, so no trigger is made of it`)
	return `"${name}"`
}

function literal(dialect: Dialect, value: unknown): string {
	if (typeof value === 'number' && Number.isFinite(value)) return String(value)
	if (typeof value === 'boolean') return dialect === 'postgres' ? String(value) : value ? '1' : '0'
	if (typeof value !== 'string') throw new PolicyError('a live condition compares with a literal of its own')
	const text = value.replaceAll("'", "''")
	// Read the same whatever the session says of a backslash.
	return dialect === 'postgres' && value.includes('\\') ? `E'${text.replaceAll('\\', '\\\\')}'` : `'${text}'`
}

const COMPARISONS: Readonly<Record<string, string>> = { eq: '=', notEq: '<>', lt: '<', lte: '<=', gt: '>', gte: '>=' }

/** `condition` over the row `row`, as `conditionNode` builds it for a read. */
export function conditionSql(dialect: Dialect, condition: ConditionArtifact, row: string): string {
	const all = (terms: readonly unknown[], joint: string): string => {
		if (terms.length === 0) throw new PolicyError('a live condition states nothing')
		return `(${terms.join(joint)})`
	}
	const tests: string[] = []
	for (const [name, test] of Object.entries(condition)) {
		if (name === 'allOf' && Array.isArray(test)) {
			tests.push(all(test.map((term) => conditionSql(dialect, term, row)), ' and '))
		} else if (name === 'anyOf' && Array.isArray(test)) {
			tests.push(all(test.map((term) => conditionSql(dialect, term, row)), ' or '))
		} else if (name === 'not') {
			tests.push(`not (${conditionSql(dialect, test, row)})`)
		} else {
			const column = `${row}.${quoted(name)}`
			for (const [operator, value] of Object.entries(test)) {
				const comparison = Object.hasOwn(COMPARISONS, operator) ? COMPARISONS[operator] : undefined
				if (operator === 'isNull') tests.push(`${column} is ${value === true ? '' : 'not '}null`)
				else if ((operator === 'in' || operator === 'notIn') && Array.isArray(value)) {
					tests.push(`${column} ${operator === 'in' ? '' : 'not '}in ${all(value.map((item) => literal(dialect, item)), ', ')}`)
				} else if (comparison !== undefined) tests.push(`${column} ${comparison} ${literal(dialect, value)}`)
				else throw new PolicyError(`a live condition has no operator ${operator}`)
			}
		}
	}
	return all(tests, ' and ')
}

/** A column of `row` as a part of a topic: `topicPart` in SQL. */
const partSql = (row: string, column: string): string => `replace(replace(cast(${row}.${quoted(column)} as text), '~', '~0'), '/', '~1')`

/** The topic of `stream` at each node `row` lies at, from the whole table inwards. A node with a value missing has none. */
function topicsSql(live: LiveTableArtifact, stream: string, row: string): string[] {
	const who = live.person === null ? '' : ` || coalesce('#' || ${partSql(row, live.person)}, '')`
	const places = live.nodes.map((node, index) => {
		const values = live.nodes.slice(0, index + 1).map((above) => partSql(row, above.column))
		return `@${node.dimension}/' || ${values.join(" || '/' || ")}`
	})
	return ["@*'", ...places].map((place) => who === '' ? `'${stream}${place}` : `'${stream}'${who} || '${place}`)
}

/**
 * Whether `columns` differ between the row before and after, byte by byte: `1.0` and `1.00` are read as two values. One
 * comparison of two rows, since a Durable Object bounds how deep an expression nests.
 */
function differSql(dialect: Dialect, columns: readonly string[], before: string, after: string): string {
	if (columns.length === 0) return dialect === 'postgres' ? 'false' : '0'
	const row = (name: string): string => `(${columns.map((column) => `${name}.${quoted(column)}`).join(', ')})`
	return dialect === 'postgres'
		? `(cast(row${row(before)} as record) operator(pg_catalog.*<>) cast(row${row(after)} as record))`
		: `(${row(before)} is not ${row(after)})`
}

/** The topics of a row that came or went, each `null` where its stream does not carry the row. */
function wholeRow(dialect: Dialect, live: LiveTableArtifact, row: string): string[] {
	return live.streams.filter((stream) => stream.rows).flatMap((stream) =>
		topicsSql(live, stream.name, row).map((topic) =>
			stream.when === null ? topic : `case when ${conditionSql(dialect, stream.when, row)} then ${topic} end`
		)
	)
}

/**
 * What an update has to be asked, once for each stream: did it carry the row before (`w`), does it now (`n`), and did a
 * column it carries change (`e`). Then its topics: where the row was, if the stream carried it there, and where it is.
 */
function changedRow(
	dialect: Dialect,
	live: LiveTableArtifact,
	before: string,
	after: string,
): { readonly asked: string[]; readonly topics: string[] } {
	const { version } = live
	const moves = [...live.nodes.map((node) => node.column), ...(live.person === null ? [] : [live.person])]
	const own = (stream: LiveStreamArtifact): string => {
		const columns = stream.rows ? [...new Set([...stream.columns, ...moves])] : stream.columns
		const differ = differSql(dialect, columns, before, after)
		return !stream.rows || version === null
			? differ
			: `(${differ} or (${differSql(dialect, [version.column], before, after)} and not ${differSql(dialect, version.unless, before, after)}))`
	}
	const holds = (stream: LiveStreamArtifact, row: string): string => {
		const there = dialect === 'postgres' && live.key !== null ? `${row}.${quoted(live.key)} is not null` : ''
		const admitted = stream.when === null ? '' : `coalesce(${conditionSql(dialect, stream.when, row)}, ${dialect === 'postgres' ? 'false' : '0'})`
		return [there, admitted].filter((term) => term !== '').join(' and ') || (dialect === 'postgres' ? 'true' : '1')
	}
	return {
		asked: live.streams.flatMap((stream, index) => [
			`${holds(stream, before)} as w${index}`,
			`${holds(stream, after)} as n${index}`,
			`${own(stream)} as e${index}`,
		]),
		topics: live.streams.flatMap((stream, index) => {
			const left = stream.rows ? `f.w${index} and (f.e${index} or not f.n${index})` : `f.w${index} and f.n${index} and f.e${index}`
			const came = stream.rows ? `f.n${index} and (f.e${index} or not f.w${index})` : left
			return [
				...topicsSql(live, stream.name, before).map((topic) => `case when ${left} then ${topic} end`),
				...topicsSql(live, stream.name, after).map((topic) => `case when ${came} then ${topic} end`),
			]
		}),
	}
}

/** Picks one topic for each number of `k`, so that every row yields them all from one reading of its columns. */
const pick = (topics: readonly string[], k: string): string => `case ${k}${topics.map((topic, index) => ` when ${index} then ${topic}`).join('')} end`
const numbers = (count: number): string => `(values ${Array.from({ length: count }, (_, index) => `(${index})`).join(', ')})`

/** A name of at most 63 bytes, Postgres's own bound, which still says whose it is. */
const functionName = (table: string): string => {
	const name = `${LIVE_OBJECT_PREFIX}${table}`
	return name.length <= 63 ? name : `${name.slice(0, 50)}_${sha256Hex(table).slice(0, 12)}`
}

/**
 * Whether an update of a table without a key changed what `stream` carries: nothing says there which row became which, so
 * the rows before and after are compared as two bags, whatever types they hold. Such a table lies at no node.
 */
function tableDiffers(stream: LiveStreamArtifact): string {
	const rows = (row: 'o' | 'n'): string => {
		const admitted = stream.when === null ? '' : ` where ${conditionSql('postgres', stream.when, row)}`
		return `select cast(row(${stream.columns.map((column) => `${row}.${quoted(column)}`).join(', ')}) as text) from fabrika_live_${
			row === 'o' ? 'old' : 'new'
		} ${row}${admitted}`
	}
	return `exists ((${rows('o')} except all ${rows('n')}) union all (${rows('n')} except all ${rows('o')}))`
}

function postgresFunction(schema: string, table: string, live: LiveTableArtifact): PostgresLiveFunction {
	const write = (topics: readonly string[], from: string): string =>
		`insert into ${quoted(schema)}.${LIVE_CHANGES_TABLE} (topic)
	select distinct t.topic from (select ${pick(topics, 'k.i')} as topic
	from ${from}${numbers(topics.length)} k (i)) t
	where t.topic is not null
	on conflict (tx, topic) do nothing;`
	const { asked, topics } = changedRow('postgres', live, 'o', 'n')
	const update = live.key === null
		? write(
			live.streams.flatMap((stream) => topicsSql(live, stream.name, 'n').map((topic) => `case when ${tableDiffers(stream)} then ${topic} end`)),
			'',
		)
		: write(
			topics,
			`fabrika_live_old o full join fabrika_live_new n on n.${quoted(live.key)} = o.${quoted(live.key)}
	cross join lateral (select ${asked.join(', ')}) f cross join `,
		)
	return {
		name: functionName(table),
		table,
		body: `
begin
	if current_setting('${LIVE_OFF}', true) = 'on' then
		return null;
	end if;
	if tg_op = 'INSERT' then
	${write(wholeRow('postgres', live, 'n'), 'fabrika_live_new n cross join ')}
	elsif tg_op = 'DELETE' then
	${write(wholeRow('postgres', live, 'o'), 'fabrika_live_old o cross join ')}
	else
	${update}
	end if;
	return null;
end
`,
	}
}

/** Each live table's function, by the contract; the three triggers that run it are always the same (`POSTGRES_LIVE_TRIGGERS`). */
export function postgresLiveFunctions(schema: string, tables: Live): readonly PostgresLiveFunction[] {
	return Object.entries(tables).map(([table, live]) => postgresFunction(schema, table, live))
}

/** What fires a table's function. Postgres hands a trigger that names transition tables one kind of write only. */
export const POSTGRES_LIVE_TRIGGERS = [
	{ name: `${LIVE_OBJECT_PREFIX}insert`, event: 'insert', old: null, new: `${LIVE_OBJECT_PREFIX}new` },
	{ name: `${LIVE_OBJECT_PREFIX}update`, event: 'update', old: `${LIVE_OBJECT_PREFIX}old`, new: `${LIVE_OBJECT_PREFIX}new` },
	{ name: `${LIVE_OBJECT_PREFIX}delete`, event: 'delete', old: `${LIVE_OBJECT_PREFIX}old`, new: null },
] as const

/** The statements that put a table's function and triggers in place, over whatever stands there. */
export function installPostgresLive(schema: string, made: PostgresLiveFunction): string[] {
	const table = `${quoted(schema)}.${quoted(made.table)}`
	const run = `${quoted(schema)}.${quoted(made.name)}`
	const tag = '$fabrika_live$'
	if (made.body.includes(tag)) throw new PolicyError(`${made.table}: a live condition holds ${tag}`)
	return [
		`create or replace function ${run}() returns trigger language plpgsql as ${tag}${made.body}${tag}`,
		...POSTGRES_LIVE_TRIGGERS.map((trigger) => {
			const tables = [
				...(trigger.old === null ? [] : [`old table as ${trigger.old}`]),
				...(trigger.new === null ? [] : [`new table as ${trigger.new}`]),
			].join(' ')
			return `create or replace trigger ${trigger.name} after ${trigger.event} on ${table}
	referencing ${tables} for each statement execute function ${run}()`
		}),
	]
}

/** Each live table's three triggers on SQLite, by the contract. */
export function sqliteLiveTriggers(tables: Live): readonly SqliteLiveTrigger[] {
	const now = "cast((julianday('now') - 2440587.5) * 86400000 as integer)"
	const write = (topics: readonly string[], from: string): string =>
		`	insert into ${LIVE_CHANGES_TABLE} (topic, at)
	select t.topic, ${now} from (select ${pick(topics, 'k.column1')} as topic
	from ${from}${numbers(topics.length)} k) t
	where t.topic is not null
	on conflict do nothing;`
	return Object.entries(tables).flatMap(([table, live]) => {
		const { asked, topics } = changedRow('sqlite', live, 'old', 'new')
		const trigger = (event: string, statement: string): SqliteLiveTrigger => {
			const name = `${LIVE_OBJECT_PREFIX}${table}_${event}`
			return { name, table, sql: `CREATE TRIGGER ${quoted(name)} after ${event} on ${quoted(table)}\nbegin\n${statement}\nend` }
		}
		return [
			trigger('insert', write(wholeRow('sqlite', live, 'new'), '')),
			trigger('update', write(topics, `(select ${asked.join(', ')}) f cross join `)),
			trigger('delete', write(wholeRow('sqlite', live, 'old'), '')),
		]
	})
}
