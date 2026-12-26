// Who reads the rows that a transaction marked for the readers of an access view (`live.readers`, ADR-0106). A trigger
// writes a mark and asks nobody; the view is asked here, once for a transaction and only after its commit. So a write
// pays no more than the mark, a view that fails takes no write with it, and whoever has lost a right by then is not named.

import type { LiveStreamArtifact } from '@fabrika/auth-core'
import { runFixedStatement, type Session } from './database'
import { QueryRefusedError } from './errors'
import { EVERYWHERE, type LiveTables, topicNode, topicOf } from './live-tables'
import { conditionSql, LIVE_MARK, LIVE_MARKS, markedKey, markedRowSql, quoted } from './live-triggers'

/** How many readers, counted for each row, a view may answer with: past that none is told by name, and their pages ask by the clock. */
export const LIVE_READERS = 1000

/** The marks of one view in one transaction. */
export interface MarkedRows {
	readonly table: string
	readonly view: string
	/** Asks the view who reads the rows now, in a session that sees the commit, and names each of them in a topic. */
	readonly topics: (session: Session) => Promise<readonly string[]>
}

/** What one transaction wrote into `fabrika_live_changes`: the topics to tell as they are, and the rows to ask a view about. */
export interface Told {
	readonly topics: readonly string[]
	readonly marked: readonly MarkedRows[]
}

/**
 * Takes the marks out of `written`. A stream that `tables` does not have is another release's: its pages ask by the clock.
 * A transaction that marked more than `LIVE_MARKS.rows` rows for one view, or told more than `LIVE_MARKS.topics` topics
 * once it was done, is an import, and nobody is asked about it.
 */
export function toldOf(tables: LiveTables, written: readonly string[]): Told {
	const streams = new Map(Object.entries(tables).flatMap(([table, live]) => live.streams.map((stream) => [stream.name, { table, stream }] as const)))
	const topics: string[] = []
	const views = new Map<string, { readonly table: string; readonly readers: Readers; readonly rows: Map<string, Set<string>> }>()
	for (const topic of written) {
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
		const view = views.get(key) ?? { table, readers: stream.readers, rows: new Map<string, Set<string>>() }
		views.set(key, view)
		const row = topic.slice(at + LIVE_MARK.length)
		view.rows.set(row, (view.rows.get(row) ?? new Set<string>()).add(stream.name))
	}
	return {
		topics,
		marked: [...views.values()].filter(({ rows }) => rows.size <= LIVE_MARKS.rows && written.length <= LIVE_MARKS.topics).map((
			{ table, readers, rows },
		) => ({
			table,
			view: readers.view,
			topics: (session) => askView(tables, session, table, readers, rows),
		})),
	}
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
	const keys = [...new Set(marks.map(markedKey))]
	// The keys are values of the statement on Postgres, which it takes down into whatever the view is made of; by the join
	// alone it would first work out who reads every row there is. SQLite takes one list, as a Durable Object binds a hundred
	// values at most, with a whole number as both: a column the view computes has no type to compare the text by.
	const postgres = session.dialect === 'postgres'
	const listed = (values: readonly string[], before: number): string => values.map((_, index) => `$${before + index + 1}`).join(', ')
	const list = (): string =>
		`[${keys.flatMap((key) => /^(0|-?[1-9]\d{0,18})$/.test(key) ? [JSON.stringify(key), key] : [JSON.stringify(key)]).join(',')}]`
	// The view lists rows by their key, which one in another node may share: only a row that was marked is told of.
	const row = markedRowSql(session.dialect, live, 't')
	const found = await runFixedStatement(
		session,
		`select ${[row, ...columns.map((column) => `cast(${column} as text)`), ...carried].map((column, index) => `${column} as c${index}`).join(', ')}
from ${quoted(readers.view)} v join ${quoted(table)} t on t.${quoted(live.key)} = v.${quoted(readers.row)}
where v.${quoted(readers.row)} in (${postgres ? listed(keys, 0) : 'select value from json_each(?1)'})
	and ${row} in (${postgres ? listed(marks, keys.length) : 'select value from json_each(?2)'})${alone} limit ${LIVE_READERS + 1}`,
		postgres ? [...keys, ...marks] : [list(), JSON.stringify(marks)],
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
