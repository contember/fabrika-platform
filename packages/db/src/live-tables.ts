// What a change of a row is told as (ADR-0106). A topic names a stream at a node: `notes@project/o1/p1` says that a
// note of that project changed. Each stream carries what one right reads and nothing else: the rows its condition
// admits, the columns it shows. So whoever holds the right at the node may hear the whole topic, and a change that only
// others may see is told under a name they do not have. The triggers write these names and the grants carry them; both
// take them from here. No Kysely and no Bun API: `@fabrika/db/tables` loads this in a browser.

import { type ConditionArtifact, type LiveStreamArtifact, type LiveTableArtifact, sha256Hex } from '@fabrika/auth-core'
import { freeze, hasOwn, inSet, nameSet, namesOf, ownEntry, ownKeys, setOwn } from './builtins'
import { conditionArtifact, type ConditionModel } from './conditions'
import { type Container, includes, modelOf, type TableModel, tableModels, type Tables } from './policy'

/** What is told of each table's changes, by table: only the tables somebody hears of. */
export type LiveTables = Readonly<Record<string, LiveTableArtifact>>

/** The rows one stream carries: `when` is `undefined` for every row of the table. */
export interface RowStream {
	readonly name: string
	readonly when: ConditionModel | undefined
}

/** Whether a condition is settled by the row's own columns, whatever the time: only such a one can be judged in a trigger. */
export function byRowAlone(condition: ConditionModel): boolean {
	switch (condition.kind) {
		case 'all':
		case 'any':
			for (let index = 0; index < condition.terms.length; index++) {
				const term = condition.terms[index]
				if (term !== undefined && !byRowAlone(term)) return false
			}
			return true
		case 'not':
			return byRowAlone(condition.term)
		case 'some':
			return false
		case 'test':
			// A literal or a list of them; the one object is the statement's clock.
			return condition.hops.length === 0 && (typeof condition.value !== 'object' || Array.isArray(condition.value))
	}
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

/** The stream of the columns that `actions` alone read, in the rows of `rows`. */
export function columnStream(rows: RowStream, actions: readonly string[]): string {
	return `${rows.name}:${shortHash(JSON.stringify([...actions].sort()))}`
}

/** The actions that read the table's rows: an `app` endpoint's own beside those of every site. */
export function readers(model: TableModel): readonly string[] {
	return [...model.actions.read, ...model.actions.appRead]
}

/** The lists of actions that columns are kept for, each with its columns; a column every reader sees is in none. */
export function restrictedColumns(model: TableModel): readonly { readonly actions: readonly string[]; readonly columns: readonly string[] }[] {
	const every = readers(model)
	const groups: Record<string, { readonly actions: readonly string[]; readonly columns: string[] }> = {}
	const names = ownKeys(model.columnReads)
	for (let index = 0; index < names.length; index++) {
		const name = names[index] ?? ''
		const actions = ownEntry(model.columnReads, name) ?? []
		let open = every.length > 0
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

/** What the triggers of a table write; `undefined` where nobody learns of its changes: `live: false`, and a view. */
export function liveTableOf(model: TableModel): LiveTableArtifact | undefined {
	if (model.view || model.live?.off === true) {
		return undefined
	}
	const nodes = nodesOf(model)
	const person = model.live?.person ?? null
	const restricted = restrictedColumns(model)
	const quiet = [...namesOf(model.live?.ignore ?? freeze({})), ...restricted.flatMap((group) => group.columns)].sort()
	const version = model.version === undefined || quiet.length === 0 ? null : { column: model.version, unless: quiet }
	const kept = nameSet(version === null ? quiet : [...quiet, version.column])
	const open = namesOf(model.columns).filter((name) => !inSet(kept, name)).sort()
	const streams: Record<string, LiveStreamArtifact> = {}
	const add = (rows: RowStream | undefined, action: string | undefined): void => {
		if (rows === undefined) return
		const when: ConditionArtifact | null = rows.when === undefined ? null : conditionArtifact(rows.when)
		if (!hasOwn(streams, rows.name)) setOwn(streams, rows.name, { name: rows.name, when, columns: open, rows: true })
		for (const group of restricted) {
			if (action !== undefined && !includes(group.actions, action)) continue
			const name = columnStream(rows, group.actions)
			if (!hasOwn(streams, name)) setOwn(streams, name, { name, when, columns: [...group.columns].sort(), rows: false })
		}
	}
	if (model.actions.readAny) {
		add(rowStream(model, ''), undefined)
	}
	for (const action of readers(model)) {
		add(rowStream(model, action), action)
		for (const relation of ownKeys(model.relationWhen)) add(rowStream(model, action, relation), action)
	}
	const names = ownKeys(streams)
	// Sorted, as everything here that has no order of its own: the triggers are compared by their text.
	if (names.length === 0) {
		return undefined
	}
	return freeze({
		key: model.scope.mode === 'reference' ? null : model.scope.key,
		nodes: nodes.map((node) => ({ dimension: node.dimension, column: node.column })),
		person,
		version,
		streams: [...names].sort().flatMap((name) => ownEntry(streams, name) ?? []),
	})
}

/** Every table whose changes open pages learn of, by name. */
export function liveTables<DB, P>(tables: Tables<DB, P>): Readonly<Record<string, LiveTableArtifact>> {
	const models = tableModels(tables)
	const live: Record<string, LiveTableArtifact> = {}
	for (const name of ownKeys(models)) {
		const model = modelOf(models, name)
		const table = model === undefined ? undefined : liveTableOf(model)
		if (table !== undefined) setOwn(live, name, table)
	}
	return freeze(live)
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

/** The topic of `stream` at `node`; with `person`, of the rows there that are for them alone. */
export function topicOf(stream: string, node: string, person?: string): string {
	return `${stream}${person === undefined ? '' : `#${topicPart(person)}`}@${node}`
}
