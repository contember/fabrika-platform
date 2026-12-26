// The triggers that write down what changed (ADR-0106), from the contract's `LiveTableArtifact` alone: whoever writes a
// row, a handler, a job, `psql` or a trigger of the application's own, its topics land in `fabrika_live_changes` within
// the same transaction. Postgres judges a whole statement at once over its transition tables, SQLite row by row.

import type { ConditionArtifact, LiveAccessArtifact, LiveStreamArtifact, LiveTableArtifact } from '@fabrika/auth-core'
import { canonicalJson, sha256Hex } from '@fabrika/auth-core'
import {
	LIVE_EVERYBODY,
	LIVE_NEW_ROWS,
	LIVE_OBJECT_PREFIX,
	LIVE_OFF_SETTING,
	LIVE_OLD_ROWS,
	type LiveTriggerFunction,
} from '@fabrika/platform-node/sql'
import { PolicyError } from './errors'
import { isPlainIdentifier } from './identifier'
import type { LiveTables } from './live-tables'
import { LIVE_CHANGES_TABLE } from './migrations'

type Dialect = 'postgres' | 'sqlite'

/** One trigger on SQLite, as `sqlite_schema` keeps it. */
export interface SqliteLiveTrigger {
	readonly name: string
	readonly table: string
	/** `LiveTriggerFunction.standing`: names all triggers of the contract. */
	readonly standing: string
	/** The columns of the table it reads: without one of them a write there would fail. */
	readonly reads: readonly string[]
	readonly sql: string
}

/**
 * What the triggers write down and what it means, beside the contract: on Cloudflare the platform's release writes the
 * triggers, and the application's own reads what they wrote, and either may be the older one. So it moves in both
 * directions (`live-form.test.ts`): when a release makes something else of the same contract that one from before it would
 * miss or read as something else, and when a release relies on what the triggers of one from before it do not write down,
 * an end above all, since nobody would hear of what is missing.
 */
const LIVE_FORM = 1

/** `LiveTriggerFunction.standing` of the triggers of `tables`: their form, and what they were made of. */
export const liveStanding = (tables: LiveTables): string => `!${LIVE_FORM}.${sha256Hex(canonicalJson(tables))}`

/** Whether the triggers that `standing` names are of the form this release reads. */
export const readsStanding = (standing: string): boolean => standing.startsWith(`!${LIVE_FORM}.`)

/**
 * How many changes the triggers mark for the readers of an access view (`live.readers`, `live-readers.ts`): none of a
 * statement that would mark more than `rows` rows on Postgres, and none once the transaction has told `topics` topics. The
 * readers' pages ask by the clock, as they do anyway, so an import is not asked about row by row.
 */
export const LIVE_MARKS = { rows: 100, topics: 1000 } as const

/**
 * What marks a row for the readers a view names: the stream, and the row as `markedRowSql` names it. No stream's name holds
 * the sign.
 */
export const LIVE_MARK = '='

/**
 * How many bytes a topic has at most. An entry of an index on Postgres takes 2,704, and a longer topic would fail the write
 * of its row, or the deletion of one from before the triggers. A longer one is not written: a row in a node of such a name
 * is told for the whole table only, so nobody is granted that node, and the readers of a row of such a key ask by the clock.
 */
export const LIVE_TOPIC_BYTES = 2_000
/** Whether `topic` is one, and no longer. */
const fits = (dialect: Dialect, topic: string): string =>
	`${dialect === 'postgres' ? `pg_catalog.octet_length(${topic})` : `length(cast(${topic} as blob))`} <= ${LIVE_TOPIC_BYTES}`

/** What stands for a node that a marked row does not name; no part of a topic is this alone. */
const NO_NODE = '~'

/** The nodes that hold a row, beside its key: a key may be unique only within them. */
const placesOf = (live: LiveTableArtifact): LiveTableArtifact['nodes'] => live.nodes.filter(({ column }) => column !== live.key)

/**
 * What says that a person lost or gained access to something, before `#<principal>`, or before the row that names them,
 * `<table>.<key>.<column>=<value of the key>`. No table's name begins with either sign, and so no stream's.
 */
export const LIVE_LOST = '-'
export const LIVE_GAINED = '+'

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

/**
 * A column of `row` as a part of a topic: `topicPart` in SQL. On Postgres by the catalog's own names, since the
 * application's schema comes first in the search path and a table of it is a type too.
 */
const partSql = (dialect: Dialect, row: string, column: string): string => {
	const own = dialect === 'postgres' ? 'pg_catalog.' : ''
	return `${own}replace(${own}replace(cast(${row}.${quoted(column)} as ${own}text), '~', '~0'), '/', '~1')`
}

/** Whom a topic of `row` is for beside its name: nobody, or the person the row names. */
const personSql = (dialect: Dialect, live: LiveTableArtifact, row: string): string =>
	live.person === null ? '' : ` || coalesce('#' || ${partSql(dialect, row, live.person)}, '')`

/** The topic of `stream` at each node `row` lies at, from the whole table inwards. A node with a value missing has none. */
function topicsSql(dialect: Dialect, nodes: LiveTableArtifact['nodes'], stream: string, row: string, who: string): string[] {
	const places = nodes.map((node, index) => {
		const values = nodes.slice(0, index + 1).map((above) => partSql(dialect, row, above.column))
		return `@${node.dimension}/' || ${values.join(" || '/' || ")}`
	})
	return ["@*'", ...places].map((place) => who === '' ? `'${stream}${place}` : `'${stream}'${who} || '${place}`)
}

/**
 * Whether `columns` differ between the row before and after, byte by byte: `1.0` and `1.00` are read as two values, and so
 * are two texts the column's collation takes for one. One comparison of two rows, since a Durable Object bounds how deep an
 * expression nests.
 */
function differSql(dialect: Dialect, columns: readonly string[], before: string, after: string): string {
	if (columns.length === 0) return dialect === 'postgres' ? 'false' : '0'
	const exact = dialect === 'postgres' ? '' : ' collate binary'
	const row = (name: string): string => `(${columns.map((column) => `${name}.${quoted(column)}${exact}`).join(', ')})`
	return dialect === 'postgres'
		? `(cast(row${row(before)} as pg_catalog.record) operator(pg_catalog.*<>) cast(row${row(after)} as pg_catalog.record))`
		: `(${row(before)} is not ${row(after)})`
}

const yes = (dialect: Dialect): string => dialect === 'postgres' ? 'true' : '1'
const when = (terms: readonly string[], topic: string): string => {
	const stated = terms.filter((term) => term !== '')
	return stated.length === 0 ? topic : `case when ${stated.join(' and ')} then ${topic} end`
}

/**
 * A stream whose readers a view names is told to nobody here: the row is marked, and whoever delivers asks the view once
 * the write is committed.
 */
const markSql = (dialect: Dialect, live: LiveTableArtifact, { name }: LiveStreamArtifact, row: string): string =>
	`'${name}${LIVE_MARK}' || ${markedRowSql(dialect, live, row)}`

/** The name of `row` in a mark: the nodes that hold it, and its key. */
export const markedRowSql = (dialect: Dialect, live: LiveTableArtifact, row: string): string =>
	[...placesOf(live).map(({ column }) => `coalesce(${partSql(dialect, row, column)}, '${NO_NODE}')`), partSql(dialect, row, live.key ?? '')]
		.join(" || '/' || ")

/** The key of a row that a mark names. */
export const markedKey = (row: string): string => row.slice(row.lastIndexOf('/') + 1).replaceAll('~1', '/').replaceAll('~0', '~')

/**
 * Whom `row` gives access by one rule: their id, or the row of another table that holds it. An id that is too long is
 * nobody's, but behind a key that is too long somebody may stand, whom the end of everybody's names too.
 */
const givenTo = (dialect: Dialect, sign: string, { person, through }: LiveAccessArtifact, row: string): string => {
	const via = through === null ? '#' : `${[through.table, through.key, through.column].join('.')}${LIVE_MARK}`
	const given = `'${sign}${via}' || cast(${row}.${quoted(person)} as ${dialect === 'postgres' ? 'pg_catalog.' : ''}text)`
	return sign === LIVE_LOST && through !== null ? `case when ${fits(dialect, given)} is false then '${LIVE_EVERYBODY}' else ${given} end` : given
}

/**
 * Whether `row` gives access by one rule. One that ended by itself long ago gives none. For at least a day it counts all
 * the same, since whoever still holds what it gave was told of its end by another clock; on SQLite up to two, as a date
 * alone compares with every form a time is stored in.
 */
function gives(dialect: Dialect, { when, expires }: LiveAccessArtifact, row: string): string[] {
	const ends = `${row}.${expires === null ? '' : quoted(expires)}`
	return [
		...(when === null ? [] : [conditionSql(dialect, when, row)]),
		...(expires === null ? [] : [
			dialect === 'postgres'
				? `(${ends} is null or ${ends} > pg_catalog.now() - interval '1 day')`
				: `(typeof(${ends}) <> 'text' or ${ends} > date('now', '-1 day'))`,
		]),
	]
}

/** Whose access a row that came or went gave or took away. */
const wholeRowAccess = (dialect: Dialect, live: LiveTableArtifact, row: string, sign: string): string[] =>
	(live.access ?? []).map((access) => when(gives(dialect, access, row), givenTo(dialect, sign, access, row)))

/** The topics of a row that came or went, each `null` where its stream does not carry the row, or its mark for the readers of a view. */
function wholeRowTopics(dialect: Dialect, live: LiveTableArtifact, row: string): string[] {
	const person = personSql(dialect, live, row)
	return live.streams.filter((stream) => stream.kind !== 'columns').flatMap((stream) => {
		const carried = stream.when === null ? '' : conditionSql(dialect, stream.when, row)
		const topics = stream.readers === null ? topicsSql(dialect, live.nodes, stream.name, row, person) : [markSql(dialect, live, stream, row)]
		return topics.map((topic) => when([carried], topic))
	})
}

/**
 * Whether a row may move, or take another key, by a column that `stream` does not carry. Postgres pairs no such row with
 * the one it was, and its readers see it move only where a topic of theirs ends: `movedUnseen` tells of it.
 */
const movesUnseen = (live: LiveTableArtifact, stream: LiveStreamArtifact): boolean =>
	stream.kind !== 'columns' && live.key !== null
	&& [live.key, ...live.nodes.map((node) => node.column)].some((column) => !stream.columns.includes(column))

/**
 * What an update has to be asked, once for each question that streams share: did the stream carry the row before, does it
 * now, and did a column it carries change. A topic's own name counts too, the nodes down to its own and the person: a row
 * that comes to the topic or leaves it is news there, and a move further in is none, unless the stream carries the column
 * that says it. `left` and `came` have an answer for each topic of `topicsSql`.
 */
function askedOf(dialect: Dialect, live: LiveTableArtifact, before: string, after: string) {
	const { version } = live
	const own = (stream: LiveStreamArtifact, depth: number): string => {
		const named = stream.kind === 'columns'
			? []
			: [...live.nodes.slice(0, depth).map((node) => node.column), ...(live.person === null ? [] : [live.person])]
		const differ = differSql(dialect, [...new Set([...stream.columns, ...named])], before, after)
		return stream.kind !== 'rows' || version === null
			? differ
			: `(${differ} or (${differSql(dialect, [version.column], before, after)} and not ${differSql(dialect, version.unless, before, after)}))`
	}
	const holds = (terms: readonly string[], row: string): string => {
		const there = dialect === 'postgres' && live.key !== null ? [`${row}.${quoted(live.key)} is not null`] : []
		const admitted = terms.map((term) => `coalesce(${term}, ${dialect === 'postgres' ? 'false' : '0'})`)
		return [...there, ...admitted].join(' and ') || yes(dialect)
	}
	const carries = ({ when }: LiveStreamArtifact, row: string): string => holds(when === null ? [] : [conditionSql(dialect, when, row)], row)
	const asked: string[] = []
	const ask = (question: string): string => {
		const known = asked.indexOf(question)
		return `f.a${known === -1 ? asked.push(question) - 1 : known}`
	}
	const streams = live.streams.map((stream) => {
		const [was, is] = [ask(carries(stream, before)), ask(carries(stream, after))]
		const paired = dialect === 'postgres' && live.key !== null && movesUnseen(live, stream)
			? `${ask(`${before}.${quoted(live.key)} is not null and ${after}.${quoted(live.key)} is not null`)} and `
			: ''
		const asks = Array.from({ length: live.nodes.length + 1 }, (_, depth) => {
			const changed = ask(own(stream, depth))
			const stayed = `${was} and ${is} and ${changed}`
			return stream.kind === 'columns'
				? { left: stayed, came: stayed }
				: { left: `${paired}${was} and (${changed} or not ${is})`, came: `${paired}${is} and (${changed} or not ${was})` }
		})
		return { stream, left: asks.map(({ left }) => left), came: asks.map(({ came }) => came) }
	})
	const access = (live.access ?? []).map((given) => {
		const [was, is] = [before, after].map((row) => ask(holds(gives(dialect, given, row), row)))
		const differ = (columns: readonly string[]): string => ask(differSql(dialect, columns, before, after))
		// Whom it names, what else the access rests on, and where the row lies, which is what it gives access to. On Postgres a
		// row that moved pairs with none, as `sameRow` says.
		const another = differ([...new Set([given.person, ...given.columns, ...live.nodes.map((node) => node.column)])])
		const told = given.tells === undefined ? [] : [differ(given.tells)]
		const ends = (sooner: string, later: string): string[] => {
			if (given.expires === null) return []
			const [first, second] = [`${sooner}.${quoted(given.expires)}`, `${later}.${quoted(given.expires)}`]
			return [ask(`${first} is not null and (${second} is null or ${first} < ${second})`)]
		}
		return {
			given,
			lost: `${was} and (${['not ' + is, another, ...ends(after, before)].join(' or ')})`,
			// A row that gives access to something else takes the one away and gives the other.
			gained: `${is} and (${['not ' + was, another, ...told, ...ends(before, after)].join(' or ')})`,
		}
	})
	return { answers: `(select ${asked.map((question, index) => `${question} as a${index}`).join(', ')}) f`, streams, access }
}

/**
 * The topics of a row that changed, by `askedOf`: where it was, if the stream carried it there, and where it is. And whose
 * access it took away, whom it named before, and to whom it gives any now.
 */
const changedRowTopics = (
	dialect: Dialect,
	live: LiveTableArtifact,
	{ streams, access }: Pick<ReturnType<typeof askedOf>, 'streams' | 'access'>,
	before: string,
	after: string,
): string[] => [
	...streams.flatMap(({ stream, left, came }) =>
		stream.readers === null
			? [
				...topicsSql(dialect, live.nodes, stream.name, before, personSql(dialect, live, before)).map((topic, depth) => when([left[depth] ?? ''], topic)),
				...topicsSql(dialect, live.nodes, stream.name, after, personSql(dialect, live, after)).map((topic, depth) => when([came[depth] ?? ''], topic)),
			]
			// One mark stands for every node, since a policy with readers shows them where a row lies (`parseLive`).
			: [when([came.at(-1) ?? ''], markSql(dialect, live, stream, after))]
	),
	...access.flatMap(({ given, lost, gained }) => [
		when([lost], givenTo(dialect, LIVE_LOST, given, before)),
		when([gained], givenTo(dialect, LIVE_GAINED, given, after)),
	]),
]

/** The table with what is told here, and with the streams whose rows are marked for the readers of a view. */
const told = (live: LiveTableArtifact): LiveTableArtifact => ({ ...live, streams: live.streams.filter((stream) => stream.readers === null) })
const marked = (live: LiveTableArtifact): LiveTableArtifact => ({
	...live,
	streams: live.streams.filter((stream) => stream.readers !== null),
	access: [],
})

/** Every column a trigger reads. */
function readsOf(live: LiveTableArtifact): readonly string[] {
	const conditions = (condition: ConditionArtifact): string[] =>
		Object.entries(condition).flatMap(([name, test]) =>
			name === 'not' ? conditions(test) : (name === 'allOf' || name === 'anyOf') && Array.isArray(test) ? test.flatMap(conditions) : [name]
		)
	return [
		...new Set([
			...(live.key === null ? [] : [live.key]),
			...live.nodes.map((node) => node.column),
			...(live.person === null ? [] : [live.person]),
			...(live.version === null ? [] : [live.version.column, ...live.version.unless]),
			...live.streams.flatMap((stream) => [...stream.columns, ...(stream.when === null ? [] : conditions(stream.when))]),
			...(live.access ?? []).flatMap(({ person, when, columns, tells = [], expires }) => [
				person,
				...(when === null ? [] : conditions(when)),
				...columns,
				...tells,
				...(expires === null ? [] : [expires]),
			]),
		]),
	].sort()
}

/** Picks one topic for each number of `k`, so that every row yields them all from one reading of its columns. */
const pick = (topics: readonly string[], k: string): string => `case ${k}${topics.map((topic, index) => ` when ${index} then ${topic}`).join('')} end`
const numbers = (count: number): string => `(values ${Array.from({ length: count }, (_, index) => `(${index})`).join(', ')})`

/** A name of at most 63 bytes, Postgres's own bound, which still says whose it is. */
const objectName = (table: string, event = ''): string => {
	const name = `${LIVE_OBJECT_PREFIX}${table}${event}`
	return name.length <= 63 ? name : `${name.slice(0, 50 - event.length)}_${sha256Hex(table).slice(0, 12)}${event}`
}

/** What `stream` carries of `row`, as one text on Postgres. */
const rowText = (stream: LiveStreamArtifact, row: string): string =>
	`cast(row(${stream.columns.map((column) => `${row}.${quoted(column)}`).join(', ')}) as pg_catalog.text)`

/**
 * Whether an update of a table without a key changed what `stream` carries: nothing says there which row became which, so
 * the rows before and after are compared as two bags, whatever types they hold. Such a table lies at no node.
 */
function tableDiffers(stream: LiveStreamArtifact): string {
	const rows = (row: 'o' | 'n'): string => {
		const admitted = stream.when === null ? '' : ` where ${conditionSql('postgres', stream.when, row)}`
		return `select ${rowText(stream, row)} from ${row === 'o' ? LIVE_OLD_ROWS : LIVE_NEW_ROWS} ${row}${admitted}`
	}
	return `exists ((${rows('o')} except all ${rows('n')}) union all (${rows('n')} except all ${rows('o')}))`
}

/**
 * Which row of `n` a row of `o` became. A key may be unique only within the node that holds the row, so the nodes count
 * too: a row that moved pairs with none, and is told as one that went there and came here.
 */
const sameRow = (live: LiveTableArtifact, key: string): string =>
	[
		`n.${quoted(key)} = o.${quoted(key)}`,
		...placesOf(live).map(({ column }) => `n.${quoted(column)} is not distinct from o.${quoted(column)}`),
	].join(' and ')

function postgresFunction(schema: string, table: string, live: LiveTableArtifact, standing: string): LiveTriggerFunction {
	const changes = `${quoted(schema)}.${LIVE_CHANGES_TABLE}`
	const transaction = 'pg_catalog.pg_current_xact_id()'
	const writeAll = (selected: string): string =>
		`insert into ${changes} (tx, topic)
	select distinct ${transaction}, t.topic collate pg_catalog."C" from (${selected}) t
	where ${fits('postgres', 't.topic')}
	on conflict (tx, topic) do nothing;`
	const write = (topics: readonly string[], from: string): string =>
		topics.length === 0 ? '' : writeAll(`select ${pick(topics, 'k.i')} as topic
	from ${from}${numbers(topics.length)} k (i)`)
	/**
	 * The marks, unless the statement has too many for one stream, or its transaction for all: a statement of its own, because
	 * how many rows really changed is known only once they are compared. Each stream stops at its first one over.
	 */
	const mark = (marks: readonly string[], from: string): string =>
		marks.length === 0 ? '' : `
	if (select pg_catalog.count(*) from (select 1 from ${changes} where tx = ${transaction} limit ${LIVE_MARKS.topics}) c) < ${LIVE_MARKS.topics} then
	insert into ${changes} (tx, topic)
	select ${transaction}, m.topic from ${numbers(marks.length)} k (i) cross join lateral (select t.topic, pg_catalog.count(*) over () as marks
	from (select r.topic from (select ${pick(marks, 'k.i')} as topic
	from ${from}(values (0)) one) r where ${fits('postgres', 'r.topic')} limit ${LIVE_MARKS.rows + 1}) t) m
	where m.marks <= ${LIVE_MARKS.rows}
	on conflict (tx, topic) do nothing;
	end if;`
	/** Of an update, by the key that pairs each row before with the one it became. */
	const updated = (key: string): string => {
		const changed = (streams: LiveTableArtifact, into: (topics: readonly string[], from: string) => string): string => {
			const asked = askedOf('postgres', streams, 'o', 'n')
			return into(
				changedRowTopics('postgres', live, asked, 'o', 'n'),
				`${LIVE_OLD_ROWS} o full join ${LIVE_NEW_ROWS} n on ${sameRow(live, key)}
	cross join lateral ${asked.answers} cross join `,
			)
		}
		return `${changed(marked(live), mark)}
	${changed(told(live), write)}${movedUnseen(key)}`
	}
	/**
	 * Of the rows an update moved, which it pairs with none, for the streams that do not carry what moved them. Each topic is
	 * asked whether what its readers see differs: the rows it had and the rows it has, as two bags of the columns it carries.
	 */
	const movedUnseen = (key: string): string => {
		const streams = told(live).streams.filter((stream) => movesUnseen(live, stream))
		if (streams.length === 0) return ''
		const depths = live.nodes.length + 1
		const rows = (row: 'o' | 'n'): string => {
			const [own, other] = row === 'o' ? [LIVE_OLD_ROWS, `${LIVE_NEW_ROWS} n`] : [LIVE_NEW_ROWS, `${LIVE_OLD_ROWS} o`]
			const topics = streams.flatMap((stream) => {
				const carried = stream.when === null ? '' : conditionSql('postgres', stream.when, row)
				return topicsSql('postgres', live.nodes, stream.name, row, personSql('postgres', live, row)).map((topic) => when([carried], topic))
			})
			const seen = streams.map((stream) => rowText(stream, row))
			return `select t.topic, t.seen collate pg_catalog."C" from (select ${pick(topics, 'k.i')} collate pg_catalog."C" as topic, ${
				pick(seen, `k.i / ${depths}`)
			} as seen
	from ${own} ${row} cross join ${numbers(topics.length)} k (i) where not exists (select from ${other} where ${sameRow(live, key)})) t
	where t.topic is not null`
		}
		return `
	with had as materialized (${rows('o')}), has as materialized (${rows('n')})
	insert into ${changes} (tx, topic) select distinct ${transaction}, d.topic
	from ((select * from had except all select * from has) union all (select * from has except all select * from had)) d
	where ${fits('postgres', 'd.topic')}
	on conflict (tx, topic) do nothing;`
	}
	const compared = (): string[] =>
		live.streams.flatMap((stream) =>
			topicsSql('postgres', live.nodes, stream.name, 'n', '').map((topic) => `case when ${tableDiffers(stream)} then ${topic} end`)
		)
	/** The same for whose access it changed: what the rows before gave and the ones after do not, and the other way round. */
	const regiven = (): string[] =>
		(live.access ?? []).flatMap((given) =>
			([[LIVE_LOST, 'o', 'n'], [LIVE_GAINED, 'n', 'o']] as const).map(([sign, more, less]) => {
				const rows = (row: 'o' | 'n'): string => {
					const told = sign === LIVE_GAINED ? given.tells ?? [] : []
					const held = [given.person, ...given.columns, ...told, ...(given.expires === null ? [] : [given.expires])]
					const admitted = gives('postgres', given, row)
					return `select ${givenTo('postgres', sign, given, row)} as topic, cast(row(${
						held.map((column) => `${row}.${quoted(column)}`).join(', ')
					}) as pg_catalog.text) as held from ${row === 'o' ? LIVE_OLD_ROWS : LIVE_NEW_ROWS} ${row}${
						admitted.length === 0 ? '' : ` where ${admitted.join(' and ')}`
					}`
				}
				return writeAll(`${rows(more)} except all ${rows(less)}`)
			})
		)
	return {
		name: objectName(table),
		table,
		standing,
		reads: readsOf(live),
		body: `begin
	if pg_catalog.current_setting('${LIVE_OFF_SETTING}', true) = 'on' then
		return null;
	end if;
	if tg_op = 'INSERT' then${mark(wholeRowTopics('postgres', marked(live), 'n'), `${LIVE_NEW_ROWS} n cross join `)}
	${write([...wholeRowTopics('postgres', told(live), 'n'), ...wholeRowAccess('postgres', live, 'n', LIVE_GAINED)], `${LIVE_NEW_ROWS} n cross join `)}
	elsif tg_op = 'DELETE' then
	${write([...wholeRowTopics('postgres', told(live), 'o'), ...wholeRowAccess('postgres', live, 'o', LIVE_LOST)], `${LIVE_OLD_ROWS} o cross join `)}
	else${live.key === null ? ['', write(compared(), ''), ...regiven()].join('\n	') : updated(live.key)}
	end if;
	return null;
end
`,
	}
}

/** The function of each live table by the contract, for the step after the migrations (`installLiveTriggers`). */
export function postgresLiveTriggers(schema: string, tables: LiveTables): readonly LiveTriggerFunction[] {
	const standing = liveStanding(tables)
	return Object.entries(tables).map(([table, live]) => postgresFunction(schema, table, live, standing))
}

/** How many bytes a statement may have; a Durable Object takes 100 KB. */
const SQLITE_STATEMENT = 96_000

/**
 * Each live table's triggers on SQLite, by the contract: one for each event, and more of them where a policy of many rights
 * makes a statement that a Durable Object would not take.
 */
export function sqliteLiveTriggers(tables: LiveTables): readonly SqliteLiveTrigger[] {
	const now = "cast((julianday('now') - 2440587.5) * 86400000 as integer)"
	const write = (topics: readonly string[], from: string): string =>
		topics.length === 0 ? '' : `	insert into ${LIVE_CHANGES_TABLE} (topic, at)
	select t.topic, ${now} from (select ${pick(topics, 'k.column1')} as topic
	from ${from}${numbers(topics.length)} k) t
	where ${fits('sqlite', 't.topic')}
	on conflict do nothing;`
	// A trigger sees one row here and never the statement, so what the transaction has told so far stands for its size. Once
	// that is too much, the sign of a mark alone says so, and no later row counts again.
	const waiting = `from ${LIVE_CHANGES_TABLE} where batch is null`
	const few = (topics: readonly string[]): string[] =>
		topics.map((topic) =>
			`case when exists (select 1 ${waiting} and topic = '${LIVE_MARK}') then null
	when (select count(*) from (select 1 ${waiting} limit ${LIVE_MARKS.topics})) < ${LIVE_MARKS.topics} then ${topic} else '${LIVE_MARK}' end`
		)
	const standing = liveStanding(tables)
	return Object.entries(tables).flatMap(([table, live]) => {
		const reads = readsOf(live)
		const triggers = (event: string, statement: (live: LiveTableArtifact) => string): SqliteLiveTrigger[] => {
			const made: SqliteLiveTrigger[] = []
			const add = (part: LiveTableArtifact): void => {
				const name = objectName(table, `_${event}${made.length === 0 ? '' : made.length + 1}`)
				const body = statement(part)
				const sql = `CREATE TRIGGER ${quoted(name)} after ${event} on ${quoted(table)}\nbegin\n${body}\nend`
				if (part.streams.length > 1 && new TextEncoder().encode(sql).length > SQLITE_STATEMENT) {
					const half = Math.ceil(part.streams.length / 2)
					add({ ...part, streams: part.streams.slice(0, half) })
					add({ ...part, streams: part.streams.slice(half), access: [] })
				} else if (body !== '') made.push({ name, table, standing, reads, sql })
			}
			add(live)
			return made
		}
		return [
			...triggers('insert', (part) =>
				write(
					[
						...wholeRowTopics('sqlite', told(part), 'new'),
						...few(wholeRowTopics('sqlite', marked(part), 'new')),
						...wholeRowAccess('sqlite', part, 'new', LIVE_GAINED),
					],
					'',
				)),
			...triggers('update', (part) => {
				const asked = askedOf('sqlite', part, 'old', 'new')
				const changed = asked.streams.flatMap((stream) => {
					const topics = changedRowTopics('sqlite', part, { streams: [stream], access: [] }, 'old', 'new')
					return stream.stream.readers === null ? topics : few(topics)
				})
				const access = changedRowTopics('sqlite', part, { streams: [], access: asked.access }, 'old', 'new')
				return write([...changed, ...access], `${asked.answers} cross join `)
			}),
			// Nobody is asked who read a row that is gone.
			...triggers('delete', (part) => write([...wholeRowTopics('sqlite', told(part), 'old'), ...wholeRowAccess('sqlite', part, 'old', LIVE_LOST)], '')),
		]
	})
}
