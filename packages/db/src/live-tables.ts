// What a change of a row is told as (ADR-0106). A topic names a stream at a node: `notes@project/o1/p1` says that a
// note of that project changed. Each stream carries what one right reads and nothing else: the rows its condition
// admits, the columns it shows. So whoever holds the right at the node may hear the whole topic, and a change that only
// others may see is told under a name they do not have. The triggers write these names and the grants carry them; both
// take them from here. No Kysely and no Bun API: `@fabrika/db/tables` loads this in a browser.

import {
	type ConditionArtifact,
	type LiveAccessArtifact,
	type LiveStreamArtifact,
	type LiveTableArtifact,
	sha256Hex,
	type TablePolicyArtifact,
} from '@fabrika/auth-core'
import { freeze, hasOwn, inSet, nameSet, namesOf, ownEntry, ownKeys, setOwn } from './builtins'
import { byRowAlone, conditionArtifact, type ConditionModel } from './conditions'
import { type Container, includes, modelOf, type ReaderView, type TableModel, tableModels, type Tables } from './policy'

/** What is told of each table's changes, by table: only the tables somebody hears of. */
export type LiveTables = Readonly<Record<string, LiveTableArtifact>>

/** The rows one stream carries: `when` is `undefined` for every row of the table. */
export interface RowStream {
	readonly name: string
	readonly when: ConditionModel | undefined
	/** The view that says to whom each change is told, by name. */
	readonly readers?: ReaderView
}

const shortHash = (text: string): string => sha256Hex(text).slice(0, 12)

/**
 * The stream of the rows `action` reads, or of those of them that `relation` reaches where the table narrows it
 * (`relationWhen`). `undefined` where a condition reads more than the row itself: other rows, or the clock. No trigger
 * of the table sees such a change, so its readers are told nothing.
 */
export function rowStream(model: TableModel, action: string, relation?: string): RowStream | undefined {
	const terms: ConditionModel[] = []
	const own = model.actions.readAny ? undefined : ownEntry(model.when, action)
	if (own !== undefined) terms[terms.length] = own
	const narrowing = relation === undefined ? undefined : ownEntry(model.relationWhen, relation)
	const narrowed = narrowing === undefined ? undefined : ownEntry(narrowing, action)
	if (narrowed !== undefined) terms[terms.length] = narrowed
	const [first] = terms
	if (first === undefined) {
		return { name: model.name, when: undefined }
	}
	const when: ConditionModel = terms.length === 1 ? first : freeze({ kind: 'all', terms: freeze(terms) })
	return byRowAlone(when) ? { name: `${model.name}?${shortHash(JSON.stringify(conditionArtifact(when)))}`, when } : undefined
}

/** The rows of `rows` as the access view of `relation` lists them, told to each reader by name; `undefined` unless declared. */
export function readerStream(model: TableModel, rows: RowStream, relation: string): RowStream | undefined {
	const readers = model.live?.readers.find((view) => view.relation === relation)
	return readers === undefined ? undefined : { ...rows, name: `${rows.name}%${relation}`, readers }
}

/** The stream of what the application shows of the table beside its own readers (`live.published`). */
export function publishedStream(model: TableModel): RowStream | undefined {
	return model.live?.published === undefined ? undefined : { name: `${model.name}.published`, when: model.live.published.when }
}

/** The stream of the columns that `actions` alone read, in the rows of `rows`. */
export function columnStream(rows: RowStream, actions: readonly string[]): string {
	return `${rows.name}:${shortHash(JSON.stringify([...actions].sort()))}`
}

/** The actions that read the table's rows: an `app` endpoint's own beside those of every site. */
export function readers(model: TableModel): readonly string[] {
	return [...model.actions.read, ...model.actions.appRead]
}

/**
 * The lists of actions that columns are kept for, each with its columns; a column every reader sees is in none. One that
 * every read action names is still kept from whoever holds two of them that a `when` narrows (`readsAsAction`).
 */
export function restrictedColumns(model: TableModel): readonly { readonly actions: readonly string[]; readonly columns: readonly string[] }[] {
	const every = readers(model)
	let conditioned = 0
	for (let index = 0; index < every.length; index++) {
		if (hasOwn(model.when, every[index] ?? '')) conditioned++
	}
	const groups: Record<string, { readonly actions: readonly string[]; readonly columns: string[] }> = {}
	const names = ownKeys(model.columnReads)
	for (let index = 0; index < names.length; index++) {
		const name = names[index] ?? ''
		const actions = ownEntry(model.columnReads, name) ?? []
		let open = every.length > 0 && conditioned < 2
		for (let position = 0; position < every.length; position++) {
			if (!includes(actions, every[position])) open = false
		}
		if (open || (model.live !== undefined && inSet(model.live.ignore, name))) continue
		const key = JSON.stringify([...actions].sort())
		const group = ownEntry(groups, key) ?? { actions, columns: [] }
		group.columns[group.columns.length] = name
		setOwn(groups, key, group)
	}
	return ownKeys(groups).flatMap((key) => ownEntry(groups, key) ?? [])
}

/** The nodes a row lies at, outermost first; none for an application or a reference table. */
export function nodesOf(model: TableModel): readonly Container[] {
	const own = model.scope.mode === 'dimension' ? [{ dimension: model.scope.dimension, column: model.scope.key }] : []
	return [...own, ...model.chain].reverse()
}

const placesOf = (model: TableModel): LiveTableArtifact['nodes'] => nodesOf(model).map(({ dimension, column }) => ({ dimension, column }))

const conditionOf = (rows: { readonly when: ConditionModel | undefined }): ConditionArtifact | null =>
	rows.when === undefined ? null : conditionArtifact(rows.when)

/** What the triggers of a table write of its rows; `undefined` where nobody learns of its changes: `live: false`, and a view. */
export function liveTableOf(model: TableModel): LiveTableArtifact | undefined {
	if (model.view || model.live?.off === true) {
		return undefined
	}
	const person = model.live?.person ?? null
	const restricted = restrictedColumns(model)
	const quiet = [...namesOf(model.live?.ignore ?? freeze({})), ...restricted.flatMap((group) => group.columns)].sort()
	const version = model.version === undefined || quiet.length === 0 ? null : { column: model.version, unless: quiet }
	const kept = nameSet(version === null ? quiet : [...quiet, version.column])
	const open = namesOf(model.columns).filter((name) => !inSet(kept, name)).sort()
	const streams: Record<string, LiveStreamArtifact> = {}
	const add = (rows: RowStream | undefined, action: string | undefined): void => {
		if (rows === undefined) return
		const when = conditionOf(rows)
		const readers = rows.readers === undefined ? null : { view: rows.readers.view, row: rows.readers.row, principal: rows.readers.principal }
		if (!hasOwn(streams, rows.name)) setOwn(streams, rows.name, { name: rows.name, when, columns: open, kind: 'rows', readers })
		for (const group of restricted) {
			if (action !== undefined && !includes(group.actions, action)) continue
			const name = columnStream(rows, group.actions)
			if (!hasOwn(streams, name)) setOwn(streams, name, { name, when, columns: [...group.columns].sort(), kind: 'columns', readers })
		}
	}
	if (model.actions.readAny) {
		add(rowStream(model, ''), undefined)
	}
	for (const action of readers(model)) {
		add(rowStream(model, action), action)
		for (const relation of ownKeys(model.relationWhen)) add(rowStream(model, action, relation), action)
	}
	for (const action of model.actions.read) {
		for (const { relation } of model.live?.readers ?? []) {
			const rows = rowStream(model, action, relation)
			if (rows !== undefined) add(readerStream(model, rows, relation), action)
		}
	}
	const published = publishedStream(model)
	if (published !== undefined) {
		const columns = [...model.live?.published?.columns ?? []].sort()
		setOwn(streams, published.name, { name: published.name, when: conditionOf(published), columns, kind: 'published', readers: null })
	}
	const names = ownKeys(streams)
	// Sorted, as everything here that has no order of its own: the triggers are compared by their text.
	if (names.length === 0) {
		return undefined
	}
	return freeze({
		key: keyOf(model),
		nodes: placesOf(model),
		person,
		version,
		streams: [...names].sort().flatMap((name) => ownEntry(streams, name) ?? []),
	})
}

/** Every table whose triggers write something, by name: its rows' changes, or whom a row of it gives access. */
export function liveTables<DB, P>(tables: Tables<DB, P>): LiveTables {
	const models = tableModels(tables)
	const live: Record<string, LiveTableArtifact> = {}
	for (const name of ownKeys(models)) {
		const model = modelOf(models, name)
		const table = model === undefined ? undefined : liveTableOf(model)
		if (table !== undefined) setOwn(live, name, table)
	}
	for (const name of ownKeys(models)) {
		const model = modelOf(models, name)
		for (const { table, access } of model === undefined ? [] : accessOf(model)) {
			const giver = modelOf(models, table)
			if (giver === undefined || giver.view) continue
			// Where nobody hears of its rows, a row that moves still takes the access from the place it left.
			const own = ownEntry(live, table) ?? silent(keyOf(giver), placesOf(giver))
			setOwn(live, table, withAccess(own, access))
		}
	}
	return freeze(live)
}

/** A table nobody hears the rows of. */
const silent = (key: string | null, nodes: LiveTableArtifact['nodes']): LiveTableArtifact => ({
	key,
	nodes,
	person: null,
	version: null,
	streams: [],
})
/** A reference table names no key. */
const keyOf = ({ scope }: TableModel): string | null => scope.mode === 'reference' ? null : scope.key

/** `table` with one more way its rows give access. */
function withAccess(table: LiveTableArtifact, access: LiveAccessArtifact): LiveTableArtifact {
	const others = table.access ?? []
	const known = others.some((one) => JSON.stringify(one) === JSON.stringify(access))
	return known ? table : { ...table, access: [...others, access].sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)) }
}

/**
 * Whom the rows of `model` give access, by the table whose change says so: a relation's source, the row such a source
 * names its person through, and what `live.access` declares. A source's condition over other rows or the clock is left
 * out here, so the row counts while it is there; no grant rests on such a relation (`live-standing.ts`).
 */
function accessOf(model: TableModel): readonly { readonly table: string; readonly access: LiveAccessArtifact }[] {
	const declared = model.live?.access
	return [
		...(declared === undefined ? [] : [{
			table: model.name,
			access: { person: declared.person, through: null, when: conditionOf(declared), columns: [...declared.columns].sort(), expires: null },
		}]),
		...model.confers.flatMap(({ principal, principalPath: path, node, expires, when }) => [
			{
				table: model.name,
				access: {
					person: principal,
					through: path === undefined ? null : { table: path.table, key: path.key, column: path.column },
					when: when === undefined || !byRowAlone(when) ? null : conditionArtifact(when),
					columns: [node],
					expires: expires ?? null,
				},
			},
			...(path === undefined
				? []
				: [{ table: path.table, access: { person: path.column, through: null, when: null, columns: [path.key], expires: null } }]),
		]),
	]
}

/** A person's own row, which decides whether the application serves them at all (`caller` of `defineApp`). */
export interface CallerAccess {
	readonly table: string
	readonly person: string
	/** What decides whether the row admits its person. */
	readonly columns: readonly string[]
}

/**
 * `tables` with the row that `caller` reads as one that gives access. The application compares a value it has read, which
 * the database holds in another form (JSON) or compares in another way (a collation), so any change of one of `columns`
 * takes access away: a person it still admits connects once more. Any answer may be made of the rest of the row
 * (`ctx.caller`), so a change of a column the application tells of at all has the person's pages read again. A view has no
 * triggers, so nothing says when a row of one changes or goes.
 */
export function withCallerAccess(
	tables: Readonly<Record<string, TablePolicyArtifact>>,
	{ table, person, columns }: CallerAccess,
): Readonly<Record<string, TablePolicyArtifact>> {
	const policy = ownEntry(tables, table)
	if (policy === undefined || policy.view === true || policy.scope.mode === 'inbox') return tables
	const told = (policy.live?.streams.find((stream) => stream.kind === 'rows')?.columns ?? [])
		.filter((column) => column !== person && !columns.includes(column))
	const tells = told.length === 0 ? {} : { tells: told }
	const access = { person, through: null, when: null, columns: [...columns].sort(), ...tells, expires: null }
	const key = policy.scope.mode === 'reference' ? null : policy.scope.key
	return { ...tables, [table]: { ...policy, live: withAccess(policy.live ?? silent(key, []), access) } }
}

/**
 * A value as part of a topic: neither separator stands in it unescaped, so no two nodes share a name. The triggers write
 * the same with `replace`.
 */
export function topicPart(value: string): string {
	return value.replaceAll('~', '~0').replaceAll('/', '~1')
}

/** The node of `dimension` with `values`, its own and those of all nodes above it, outermost first. */
export function topicNode(dimension: string, values: readonly string[]): string {
	return [dimension, ...values.map(topicPart)].join('/')
}

/** Every row of the table, wherever it lies. */
export const EVERYWHERE = '*'

/** How many of the innermost nodes under one other a transaction may change and have each told by its name. */
export const LIVE_MANY = 200
/** How many topics one transaction may take of what a hub remembers (`LIVE_LIMITS.changedTopics` of `@fabrika/app`): a tenth. */
export const LIVE_MOST = 10_000

/** The topic that many nodes beside the one of `topic` changed, all under the same one. No part of a topic is the sign alone. */
export const manyOf = (topic: string): string => `${topic.slice(0, topic.lastIndexOf('/') + 1)}~`

/** The topic of `stream` at `node`; with `person`, of the rows there that are for them alone. */
export function topicOf(stream: string, node: string, person?: string): string {
	return `${stream}${person === undefined ? '' : `#${topicPart(person)}`}@${node}`
}
