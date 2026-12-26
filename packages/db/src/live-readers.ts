// Who reads the rows that a transaction marked for the readers of an access view (`live.readers`, ADR-0106). A trigger
// writes a mark and asks nobody; the view is asked here, once for a transaction and only after its commit. So a write
// pays no more than the mark, a view that fails takes no write with it, and whoever has lost a right by then is not named.

import type { LiveAccessArtifact, LiveStreamArtifact } from '@fabrika/auth-core'
import { runFixedStatement, type Session } from './database'
import { DatabaseError, QueryRefusedError } from './errors'
import { EVERYWHERE, LIVE_MANY, LIVE_MOST, type LiveTables, manyOf, topicNode, topicOf } from './live-tables'
import { conditionSql, LIVE_GAINED, LIVE_LOST, LIVE_MARK, LIVE_MARKS, LIVE_TOPIC_BYTES, markedKey, markedRowSql, quoted } from './live-triggers'

/** How many readers, counted for each row, a view may answer with: past that none is told by name, and their pages ask by the clock. */
export const LIVE_READERS = 1000
/** How long one view may take to answer on Postgres: it holds a connection that a write may be waiting for. */
export const LIVE_READERS_MS = 2_000

/** The marks of one view in one transaction. */
export interface MarkedRows {
	readonly table: string
	readonly view: string
	/** Tells this question from the others of the transaction: a view may be asked of two columns that name a person. */
	readonly name: string
	/** What stands for them in the table. */
	readonly marks: readonly string[]
	/** Asks the view who reads the rows now, in a session that sees the commit, and names each of them in a topic. */
	readonly topics: (session: Session) => Promise<readonly string[]>
}

/** People whose access a transaction changed, some of them named by the row of another table that holds their id. */
export type ChangedAccess<Everybody = never> = (session: Session) => Promise<readonly string[] | Everybody>

/** What one transaction wrote into `fabrika_live_changes`. */
export interface Told {
	/** The topics to tell as they are. */
	readonly topics: readonly string[]
	/** The rows to ask a view about. */
	readonly marked: readonly MarkedRows[]
	/** Whoever lost access to something by it, which may be anybody: that answers `null`. And `null` itself where nobody did. */
	readonly lost: ChangedAccess<null> | null
	/** Whoever has access to something more. */
	readonly gained: ChangedAccess | null
}

/**
 * Takes the marks out of `written`. A stream that `tables` does not have is another release's: its pages ask by the clock.
 * A transaction that marked more than `LIVE_MARKS.rows` rows for one view, or told more than `LIVE_MARKS.topics` topics
 * once it was done, is an import, and nobody is asked about it.
 */
export function toldOf(tables: LiveTables, written: readonly string[], many = LIVE_MANY): Told {
	const streams = new Map(Object.entries(tables).flatMap(([table, live]) => live.streams.map((stream) => [stream.name, { table, stream }] as const)))
	const topics: string[] = []
	const views = new Map<
		string,
		{ readonly table: string; readonly readers: Readers; readonly marks: string[]; readonly rows: Map<string, Set<string>> }
	>()
	const [lost, gained]: [string[], string[]] = [[], []]
	for (const topic of written) {
		if (topic.startsWith(LIVE_LOST) || topic.startsWith(LIVE_GAINED)) {
			;(topic.startsWith(LIVE_LOST) ? lost : gained).push(topic.slice(1))
			continue
		}
		const at = topic.indexOf(LIVE_MARK)
		const name = topic.slice(0, Math.max(at, 0))
		// The sign may stand in a person's or a node's id too, which follows the stream's name and its own sign.
		if (at === -1 || name.includes('#') || name.includes('@')) {
			topics.push(topic)
			continue
		}
		const { table, stream } = streams.get(name) ?? {}
		if (table === undefined || stream === undefined || stream.readers === null) continue
		const key = JSON.stringify([table, stream.readers])
		const view = views.get(key) ?? { table, readers: stream.readers, marks: [], rows: new Map<string, Set<string>>() }
		views.set(key, view)
		view.marks.push(topic)
		const row = topic.slice(at + LIVE_MARK.length)
		view.rows.set(row, (view.rows.get(row) ?? new Set<string>()).add(stream.name))
	}
	// Only a path of the contract is asked, whatever stands in the table.
	const paths = new Map(
		Object.values(tables).flatMap(({ access = [] }) => access.flatMap(({ through }) => through === null ? [] : [through]))
			.map((path) => [`${path.table}.${path.key}.${path.column}${LIVE_MARK}`, path] as const),
	)
	return {
		topics: fewer(topics, (name) => tables[streams.get(name)?.table ?? '']?.nodes.length ?? 0, many),
		marked: [...views].filter(([, { rows }]) => rows.size <= LIVE_MARKS.rows && written.length <= LIVE_MARKS.topics).map((
			[name, { table, readers, marks, rows }],
		) => ({
			table,
			view: readers.view,
			name,
			marks,
			topics: (session) =>
				session.dialect === 'sqlite' ? askView(tables, session, table, readers, rows) : session.transaction(async (own) => {
					await runFixedStatement(own, `set local statement_timeout = ${LIVE_READERS_MS}`, [])
					return await askView(tables, own, table, readers, rows)
				}),
		})),
		// `LIVE_EVERYBODY` leads to nobody, and neither does what another release wrote by a relation that this one lacks.
		lost: lost.every((name) => name.startsWith('#') || [...paths.keys()].some((path) => name.startsWith(path)))
			? lostBy(accessOf(paths, lost))
			: async () => null,
		gained: accessOf(paths, gained),
	}
}

/**
 * `topics` with one for all the innermost nodes, as the tasks of a project, of which one transaction changed more than
 * `many` under the same node: an import must not push everything else out of what a hub remembers. Counted for each node
 * by itself, so that how a change is told says nothing of what else changed elsewhere.
 *
 * Only where that leaves more than `LIVE_MOST` is there one for the innermost nodes under every other, and past that
 * nothing for what lies deepest: whoever looks at one place then reads it when their grant ends. Rows for one person each
 * are told to nobody where there are more than that of them alone: they lie under no node. That is counted for the whole
 * transaction, so whoever may read every task of a project learns there that much changed at once, not where or what.
 */
function fewer(topics: readonly string[], depthOf: (stream: string) => number, many: number): readonly string[] {
	let told = topics.length <= many ? topics : folded(topics, depthOf, many)
	if (told.length > LIVE_MOST) told = folded(told, depthOf, 0)
	if (told.length > LIVE_MOST) told = withoutPeople(told, LIVE_MOST)
	// Not `Math.max(...)`: there may be more of them than a call takes arguments.
	let deepest = 0
	for (const topic of told) deepest = Math.max(deepest, depthIn(topic))
	for (let depth = deepest; told.length > LIVE_MOST && depth > 0; depth--) told = told.filter((topic) => depthIn(topic) < depth)
	return told.length > LIVE_MOST ? withoutPeople(told, 0) : told
}

/** `topics` without those that name a person, where these alone are more than `few`. */
function withoutPeople(topics: readonly string[], few: number): readonly string[] {
	// An id holds neither sign unescaped.
	const others = topics.filter((topic) => !topic.slice(0, Math.max(topic.indexOf('@'), 0)).includes('#'))
	return topics.length - others.length > few ? others : topics
}

/** How many nodes the name of a topic goes through. An id holds no such sign unescaped. */
const depthIn = (topic: string): number => topic.split('/').length - 1

function folded(topics: readonly string[], depthOf: (stream: string) => number, many: number): readonly string[] {
	const beside = new Map<string, string[]>()
	const others: string[] = []
	for (const topic of topics) {
		// An id holds no such sign unescaped, and what comes before the first of them no other of the two.
		const [head = '', ...values] = topic.split('/')
		if (values.length < 2 || values.length !== depthOf(head.slice(0, head.search(/[#@]/)))) {
			others.push(topic)
			continue
		}
		const all = manyOf(topic)
		const found = beside.get(all)
		if (found === undefined) beside.set(all, [topic])
		else found.push(topic)
	}
	return [...others, ...[...beside].flatMap(([all, each]) => each.length > many ? [all] : each)]
}

/**
 * A key that the column does not take any more, as one retyped since, leads to nobody, and an end that cannot be looked up
 * would hold back every change until somebody deleted its row. So it ends everybody's access.
 */
const lostBy = (access: ChangedAccess | null): ChangedAccess<null> | null =>
	access && (async (session) => {
		try {
			return await access(session)
		} catch (error) {
			if (error instanceof DatabaseError && error.sqlState?.startsWith(DATA_EXCEPTION) === true) return null
			throw error
		}
	})
/** The class of what Postgres says of a value it cannot take. */
const DATA_EXCEPTION = '22'

/** The people `named` says: `#<principal>`, or `<table>.<key>.<column>=<value>` for the row that holds the id of one. */
function accessOf(paths: ReadonlyMap<string, NonNullable<LiveAccessArtifact['through']>>, named: readonly string[]): ChangedAccess | null {
	if (named.length === 0) return null
	return async (session) => {
		const people = new Set(named.filter((name) => name.startsWith('#')).map((name) => name.slice(1)))
		for (const [prefix, { table, key, column }] of paths) {
			const keys = named.filter((name) => name.startsWith(prefix)).map((name) => name.slice(prefix.length))
			for (let from = 0; from < keys.length; from += KEYS_AT_ONCE) {
				const { listed, bound } = keysOf(session, keys.slice(from, from + KEYS_AT_ONCE))
				const found = await runFixedStatement(
					session,
					`select distinct cast(p.${quoted(column)} as text) as person from ${quoted(table)} p where p.${quoted(key)} in (${listed})`,
					bound,
				)
				for (const row of found) {
					const person: unknown = typeof row === 'object' && row !== null ? Reflect.get(row, 'person') : undefined
					// Whoever it names is told to a hub, and no text of any length is a person's.
					if (typeof person === 'string' && person.length <= LIVE_TOPIC_BYTES) people.add(person)
				}
			}
		}
		// The empty id is nobody's.
		return [...people].filter((person) => person !== '')
	}
}

/** How many keys one statement takes. */
const KEYS_AT_ONCE = 1_000

/**
 * `keys`, as text, for a column of any type. Values of the statement on Postgres, which it takes down into whatever a view
 * is made of. SQLite takes one list, as a Durable Object binds a hundred values at most, with a whole number as both: a
 * column that a view computes has no type to compare the text by.
 */
function keysOf(session: Session, keys: readonly string[]): { readonly listed: string; readonly bound: readonly string[] } {
	if (session.dialect === 'postgres') return { listed: keys.map((_, index) => `$${index + 1}`).join(', '), bound: keys }
	const both = keys.flatMap((key) => /^(0|-?[1-9]\d{0,18})$/.test(key) ? [JSON.stringify(key), key] : [JSON.stringify(key)])
	return { listed: 'select value from json_each(?1)', bound: [`[${both.join(',')}]`] }
}

type Readers = NonNullable<LiveStreamArtifact['readers']>

async function askView(
	tables: LiveTables,
	session: Session,
	table: string,
	readers: Readers,
	rows: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<readonly string[]> {
	const live = tables[table]
	if (live === undefined || live.key === null) return []
	const columns = [`v.${quoted(readers.principal)}`, ...live.nodes.map((node) => `t.${quoted(node.column)}`)]
	// A later statement of the transaction, or somebody since, may have taken the row out of a stream that marked it.
	const streams = live.streams.filter(({ name }) => [...rows.values()].some((marked) => marked.has(name)))
	const carried = streams.map(({ when }) => when === null ? "'yes'" : `case when ${conditionSql(session.dialect, when, 't')} then 'yes' end`)
	// A row for one person is news to nobody else, whomever the view lists for it.
	const alone = live.person === null ? '' : ` and (t.${quoted(live.person)} is null or t.${quoted(live.person)} = v.${quoted(readers.principal)})`
	const marks = [...rows.keys()]
	// By the join alone Postgres would first work out who reads every row there is.
	const { listed, bound } = keysOf(session, [...new Set(marks.map(markedKey))])
	// The view lists rows by their key, which one in another node may share: only a row that was marked is told of.
	const row = markedRowSql(session.dialect, live, 't')
	const [marked, named] = session.dialect === 'postgres'
		? [marks.map((_, index) => `$${bound.length + index + 1}`).join(', '), marks]
		: ['select value from json_each(?2)', [JSON.stringify(marks)]]
	const found = await runFixedStatement(
		session,
		`select ${[row, ...columns.map((column) => `cast(${column} as text)`), ...carried].map((column, index) => `${column} as c${index}`).join(', ')}
from ${quoted(readers.view)} v join ${quoted(table)} t on t.${quoted(live.key)} = v.${quoted(readers.row)}
where v.${quoted(readers.row)} in (${listed}) and ${row} in (${marked})${alone} limit ${LIVE_READERS + 1}`,
		[...bound, ...named],
	)
	if (found.length > LIVE_READERS) return []
	const topics = new Set<string>()
	for (const answer of found) {
		if (typeof answer !== 'object' || answer === null) {
			throw new QueryRefusedError('unexpected_row', `the readers ${readers.view} lists came back as no row`)
		}
		const [mark, person, ...values]: unknown[] = Object.values(answer)
		const by = typeof mark === 'string' ? rows.get(mark) : undefined
		if (typeof person !== 'string' || by === undefined) continue
		const nodes = live.nodes.flatMap((node, index) => {
			const above = values.slice(0, index + 1).filter((value) => typeof value === 'string')
			return above.length === index + 1 ? [topicNode(node.dimension, above)] : []
		})
		for (const [index, { name }] of streams.entries()) {
			if (!by.has(name) || values[live.nodes.length + index] !== 'yes') continue
			for (const node of [EVERYWHERE, ...nodes]) topics.add(topicOf(name, node, person))
		}
	}
	return [...topics]
}
