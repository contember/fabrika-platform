// Which topics a read may be told of (ADR-0106): those whose every row the caller reads with the capability at hand. The
// answer errs one way only. A reach that no topic matches, a relation whose rows a view lists, a row another row
// reveals, a condition on more than the row, adds no topic and leaves the read not `whole`: its page looks again by the
// clock, and nobody learns that something changed which they may not see.

import { knownRelation, type LayerRelation, relationCondition, type RelationSources } from './authority'
import { ownEntry } from './builtins'
import type { CapabilityGrant, RefGrant, RelationHold } from './capability'
import {
	columnStream,
	EVERYWHERE,
	liveTableOf,
	nodesOf,
	readers,
	readerStream,
	restrictedColumns,
	rowStream,
	topicNode,
	topicOf,
} from './live-tables'
import { includes, namesAction, nodeColumnOf, type ReadReach, readsAsOneOf, soleReach, type TableModel } from './policy'

/** A node by the values of its dimension and of every one above it. */
export type LiveNode = Readonly<Record<string, string>>

/** What the database says of the caller and of the nodes a grant names, read once for a request (`live-standing.ts`). */
export interface LiveStanding {
	/** Relation → the nodes a row confers it on the caller at now; absent where that is not settled by its rows alone. */
	readonly relations: Readonly<Record<string, readonly LiveNode[]>>
	/** Dimension → value → its nodes: more than one where a key is unique only within what holds it. */
	readonly nodes: Readonly<Record<string, Readonly<Record<string, readonly LiveNode[]>>>>
}

/** The topics of a read, and whether they tell of every change that could change its answer. */
export interface LiveReach {
	readonly topics: readonly string[]
	readonly whole: boolean
}

const NOT_LIVE: LiveReach = Object.freeze({ topics: Object.freeze([]), whole: false })
/** The application said of the table that nobody learns of its changes. */
const DECLARED_OFF: LiveReach = Object.freeze({ topics: Object.freeze([]), whole: true })

/** The topics of a read that takes no capability: a reference table's. */
export function referenceReach(model: TableModel): LiveReach {
	if (model.live?.off === true) return DECLARED_OFF
	const live = model.scope.mode === 'reference' ? liveTableOf(model) : undefined
	const visible = new Set(model.visible)
	const topics = (live?.streams ?? []).filter((stream) =>
		stream.kind === 'rows' || (stream.kind === 'columns' && stream.columns.every((column) => visible.has(column)))
	)
	return topics.length === 0 ? NOT_LIVE : { topics: topics.map((stream) => topicOf(stream.name, EVERYWHERE)), whole: true }
}

export function liveReach(relations: RelationSources, model: TableModel, grant: CapabilityGrant, standing: LiveStanding): LiveReach {
	if (model.live?.off === true) return DECLARED_OFF
	if (grant.kind === 'row' || liveTableOf(model) === undefined) return NOT_LIVE
	const topics = new Set<string>()
	const restricted = restrictedColumns(model)
	/** Of the rows at `node` that `action` reads, as `relation` reaches them; false where no stream carries just those. */
	const tell = (action: string, reach: ReadReach, node: string, relation?: string): boolean => {
		const rows = rowStream(model, action, relation)
		if (rows === undefined) return false
		const streams = [
			rows.name,
			...restricted.filter((group) => readsAsOneOf(model, group.actions, reach)).map((group) => columnStream(rows, group.actions)),
		]
		for (const stream of streams) {
			topics.add(topicOf(stream, node))
			if (model.live?.person !== undefined) topics.add(topicOf(stream, node, grant.principal))
		}
		return true
	}
	/** Of the rows an access view lists for the caller: the view is asked who reads a changed one, and they are told by name. */
	const tellReader = (action: string, reach: ReadReach, node: string, relation: string): void => {
		const listed = rowStream(model, action, relation)
		const rows = listed === undefined ? undefined : readerStream(model, listed, relation)
		if (rows === undefined) return
		topics.add(topicOf(rows.name, node, grant.principal))
		for (const group of restricted) {
			if (readsAsOneOf(model, group.actions, reach)) topics.add(topicOf(columnStream(rows, group.actions), node, grant.principal))
		}
	}
	const answer = (whole: boolean): LiveReach => ({ topics: [...topics], whole })

	if (grant.kind === 'app') {
		// A public procedure answers whoever asks; nobody of them holds a connection.
		if (grant.public) return NOT_LIVE
		const held = model.actions.readAny ? grant.actions : grant.actions.filter((action) => includes(readers(model), action))
		const reach = { actions: held, narrowed: !model.actions.readAny }
		const told = held.map((action) => tell(action, reach, EVERYWHERE)).every((told) => told)
		// Whoever only counts the rows may not hear that one of them changed, and the count says nothing by itself.
		const counts = grant.actions.some((action) => includes(model.actions.appCount, action))
		// An action that only writes an application table still reads the row it names there, by its own `when` and with its
		// own columns: news, unless whoever holds it reads every row anyway.
		const everyRow = !reach.narrowed || held.some((action) => ownEntry(model.when, action) === undefined)
		const more = model.scope.mode === 'app'
			&& grant.actions.some((action) =>
				!includes(held, action) && namesAction(model, action) && (!everyRow || restricted.some((group) => includes(group.actions, action)))
			)
		return answer(held.length > 0 && told && !counts && !more)
	}

	const { action } = grant
	if (!includes(readers(model), action)) return NOT_LIVE
	const reach = soleReach(action)
	// Every row of an application table, for whoever holds its read action anywhere (`scopedApplicationRead`).
	if (model.scope.mode === 'app') return answer(tell(action, reach, EVERYWHERE))
	const at = (dimension: string, node: LiveNode): string | undefined => {
		const values = pathOf(model, dimension, node)
		return values === undefined ? undefined : topicNode(dimension, values)
	}

	/** The nodes a grant names by a value alone, as the database placed them. */
	const named = (dimension: string, value: string): readonly (string | undefined)[] => {
		const nodes = nodesNamed(standing, dimension, value)
		return nodes === undefined ? [undefined] : nodes.map((node) => at(dimension, node))
	}

	/** Where the rows an access view lists for the hold may lie: a view that names the caller lists them anywhere. */
	const listedAt = (hold: RelationHold, object: { readonly dimension: string; readonly node: LiveNode } | null): readonly (string | undefined)[] => {
		const { inside } = hold
		if (object === null) return inside === null ? [EVERYWHERE] : inside.values.flatMap((value) => named(inside.dimension, value))
		if (inside !== null && !includes(inside.values, ownEntry(object.node, inside.dimension))) return []
		return [at(object.dimension, object.node)]
	}

	/** The rows a relation reaches: at its own nodes, and inside `object` where a Ref names one. */
	const related = (
		hold: RelationHold,
		object: { readonly dimension: string; readonly node: LiveNode } | null,
	): { readonly whole: boolean; readonly every: boolean } => {
		for (const place of listedAt(hold, object)) {
			if (place !== undefined) tellReader(action, reach, place, hold.relation)
		}
		const source = knownRelation(relations, hold.relation)
		const viewed = model.access.some((access) => access.relation === hold.relation)
		const nodes = ownEntry(standing.relations, hold.relation)
		if (source.kind === 'access') return { whole: false, every: false }
		const { inside } = hold
		// A node the database spells otherwise than the grant holds rows that nothing below finds.
		const placedInside = inside === null || inside.values.every((value) => nodesNamed(standing, inside.dimension, value) !== undefined)
		let whole = !viewed && nodes !== undefined && placedInside && !leadsFurther(source, model, action)
		let every = false
		const placed = nodeColumnOf(model, source.dimension) !== undefined && (inside === null || nodeColumnOf(model, inside.dimension) !== undefined)
		for (const node of placed ? nodes ?? [] : []) {
			const above = object === null ? undefined : ownEntry(object.node, source.dimension)
			// The relation reaches the whole object from its node, or from a node below it the rows there. An id may stand in
			// two nodes, so one below lies in the object only with everything above it the same.
			if (object !== null && (above === undefined ? !liesIn(node, object.node) : above !== ownEntry(node, source.dimension))) continue
			const reached = object === null || above === undefined ? { dimension: source.dimension, node } : object
			if (inside !== null) {
				const value = ownEntry(reached.node, inside.dimension)
				// The grant's node lies deeper than the relation's: which of the rows below are inside it, no topic says.
				if (value === undefined) {
					whole = false
					continue
				}
				if (!includes(inside.values, value)) continue
			}
			const place = at(reached.dimension, reached.node)
			if (place === undefined || !tell(action, reach, place, hold.relation)) whole = false
			else if (reached === object && relationCondition(model, hold.relation, action) === undefined) every = true
		}
		return { whole, every }
	}

	if (grant.kind === 'ref') {
		const object = objectOf(model, grant, standing)
		const place = object === undefined ? undefined : at(grant.dimension, object)
		if (object === undefined || place === undefined) return NOT_LIVE
		if (grant.relations.length === 0 && grant.revealing.length === 0 && grant.paths.length === 0) {
			return answer(tell(action, reach, place))
		}
		const found = grant.relations.map((hold) => related(hold, { dimension: grant.dimension, node: object }))
		const every = found.some((relation) => relation.every)
		return answer(every || (grant.revealing.length === 0 && grant.paths.length === 0 && found.every((relation) => relation.whole)))
	}

	if (grant.values === 'all') return answer(tell(action, reach, EVERYWHERE))
	// Reached through a secondary path alone: a container's rows are then not all read, only those whose path leads there.
	if (nodeColumnOf(model, grant.dimension) === undefined) return NOT_LIVE
	let whole = grant.revealing.length === 0
	for (const given of [{ dimension: grant.dimension, values: grant.values }, ...grant.containers, ...grant.contained]) {
		// A node below the table's own rows reaches none of them.
		if (nodeColumnOf(model, given.dimension) === undefined) continue
		for (const place of given.values.flatMap((value) => named(given.dimension, value))) {
			if (place === undefined || !tell(action, reach, place)) whole = false
		}
	}
	for (const hold of grant.relations) {
		if (!related(hold, null).whole) whole = false
	}
	return answer(whole)
}

/** The values of `node` from the outermost dimension of `model` down to `dimension`, or `undefined` where one is missing. */
function pathOf(model: TableModel, dimension: string, node: LiveNode): readonly string[] | undefined {
	const nodes = nodesOf(model)
	const own = nodes.findIndex((link) => link.dimension === dimension)
	if (own === -1) return undefined
	const values = nodes.slice(0, own + 1).flatMap((link) => ownEntry(node, link.dimension) ?? [])
	return values.length === own + 1 ? values : undefined
}

/**
 * The object of a Ref as the database placed it, inside the chain the Ref carries. `undefined` where `model` reads it
 * through no column of its own chain, and where the database spells its id otherwise than the Ref.
 */
function objectOf(model: TableModel, grant: RefGrant, standing: LiveStanding): LiveNode | undefined {
	if (nodeColumnOf(model, grant.dimension) === undefined) return undefined
	return nodesNamed(standing, grant.dimension, grant.id)?.find((node) => liesIn(node, Object.fromEntries(grant.chain)))
}

/** The nodes a value alone names, or `undefined` where the database knows none so spelled. */
function nodesNamed(standing: LiveStanding, dimension: string, value: string): readonly LiveNode[] | undefined {
	const known = ownEntry(standing.nodes, dimension)
	return known === undefined ? undefined : ownEntry(known, value)
}

/** Whether `node` lies in `outer`, or is it: every node above `outer` is one above `node` too. */
const liesIn = (node: LiveNode, outer: LiveNode): boolean => Object.entries(outer).every(([dimension, value]) => ownEntry(node, dimension) === value)

/** Whether the relation reaches rows of `model` besides those at its own nodes: through a reveal or a secondary path. */
function leadsFurther(source: LayerRelation, model: TableModel, action: string): boolean {
	return source.reveals.some((reveal) => includes(reveal.actions, action) && nodeColumnOf(model, reveal.dimension) !== undefined)
		|| model.readThrough.some((path) => path.dimension === source.dimension || path.chain.some((link) => link.dimension === source.dimension))
}
