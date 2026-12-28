// Which topics a read may be told of (ADR-0106): those whose every row the caller reads with the capability at hand. The
// answer errs one way only. A reach that no topic matches, a relation whose rows a view lists, a row another row
// reveals, a condition on more than the row, adds no topic and leaves the read a gap: its page looks again by the clock,
// and nobody learns that something changed which they may not see.

import { knownRelation, type LayerRelation, relationCondition, type RelationSources } from './authority'
import { ownEntry } from './builtins'
import type { CapabilityGrant, ContainerGrant, RefGrant, RelationHold } from './capability'
import {
	columnStream,
	EVERYWHERE,
	liveTableOf,
	manyOf,
	nodesOf,
	publishedStream,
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

/** Why a change that could change an answer may go untold; its page then also looks by the clock. */
export type LiveGap =
	/** A condition on the rows reads another row or the clock. */
	| 'other_rows'
	/** An access view lists the rows: one it stops listing is told to nobody, and of the others only `live.readers` are told. */
	| 'listed'
	/** The rows are reached through a reveal or a secondary path. */
	| 'revealed'
	/** The table is a view, whose rows are other tables': the query says which in `live.reads`. */
	| 'view'
	/** No capability says whose rows they are: the query says what it read in `live.reads`. */
	| 'unscoped'
	/** The caller may count rows they do not read, and a change of one of those is not told to them. */
	| 'counted'
	/** An action that only writes an application table reads the row it names there, and a change of that row is not told to its holder. */
	| 'written'
	/** The action at hand does not read the table. */
	| 'unread'
	/**
	 * A node of the grant that the database does not know, or one below the rows; or one that the query names and the caller
	 * reads nothing at. Whether there is such a node is not theirs to know, so both say the same.
	 */
	| 'unplaced'
	/** The table says `live: false`: its changes are told to nobody. */
	| 'table_off'
	/** What is shown of the table to people from outside, and the query has no target: it says where it read by `ctx.live.nodes`. */
	| 'nodes'

/** The topics of a read, and why they may not tell of every change that could change its answer: no gap, and they do. */
export interface LiveReach {
	readonly topics: readonly string[]
	readonly gaps: readonly LiveGap[]
}

/** What the query says of a read beside its capability. */
export interface ReachScope {
	/** It read what the application shows of the table (`live.published`), not the table. */
	readonly published?: boolean
	/** It read these nodes alone (`ctx.live.nodes`); a table is narrowed by the deepest of its dimensions among them. */
	readonly inside?: readonly ContainerGrant[]
	readonly external?: boolean
	/** Whether the caller holds an action in the whole of a node by a grant of IAM. */
	readonly holds?: (action: string, dimension: string, value: string) => boolean
}

/** A node, and the dimension it is of. */
interface Place {
	readonly dimension: string
	readonly node: LiveNode
}

const notLive = (gap: LiveGap): LiveReach => ({ topics: [], gaps: [gap] })
/** The topics of a read that takes no capability: a reference table's. */
export function referenceReach(model: TableModel): LiveReach {
	if (model.live?.off === true) return notLive('table_off')
	if (model.scope.mode !== 'reference') return notLive(model.view ? 'view' : 'unscoped')
	const live = liveTableOf(model)
	const visible = new Set(model.visible)
	const topics = (live?.streams ?? []).filter((stream) =>
		stream.kind === 'rows' || (stream.kind === 'columns' && stream.columns.every((column) => visible.has(column)))
	)
	return topics.length === 0
		? notLive(model.view ? 'view' : 'other_rows')
		: { topics: topics.map((stream) => topicOf(stream.name, EVERYWHERE)), gaps: [] }
}

/** The topics of a read of `model` by `grant`, or by no capability at all, which reaches only what is shown at nodes the query names. */
export function liveReach(
	relations: RelationSources,
	model: TableModel,
	grant: CapabilityGrant | null,
	standing: LiveStanding,
	scope: ReachScope = {},
): LiveReach {
	if (model.live?.off === true) return notLive('table_off')
	const published = scope.published === true ? publishedStream(model) : undefined
	if (scope.published === true && published === undefined) return notLive('unread')
	if (liveTableOf(model) === undefined) return notLive(model.view ? 'view' : 'other_rows')
	if (grant?.kind === 'row' || (grant === null && published === undefined)) return notLive('unscoped')
	const topics = new Set<string>()
	const restricted = published === undefined ? restrictedColumns(model) : []
	const at = ({ dimension, node }: Place): string | undefined => {
		const values = pathOf(model, dimension, node)
		return values === undefined ? undefined : topicNode(dimension, values)
	}
	/** The nodes a value alone names, as the database placed them, and one `undefined` where it knows none. */
	const named = (dimension: string, value: string): readonly (Place | undefined)[] => {
		const nodes = nodesNamed(standing, dimension, value)
		return nodes === undefined ? [undefined] : nodes.map((node) => ({ dimension, node }))
	}
	const narrowing = nodesOf(model).flatMap(({ dimension }) => scope.inside?.find((given) => given.dimension === dimension) ?? []).at(-1)
	const inside = narrowing?.values.flatMap((value) => named(narrowing.dimension, value).map((part) => ({ value, part })))
	/** The values among them that a read of the caller reaches. */
	const met = new Set<string>()
	/** The names of `place`, or of every row for `null`, within what the query says it read; `undefined` where one is not known. */
	const namesOf = (place: Place | null): readonly { readonly name: string; readonly part: Place | null }[] | undefined => {
		const parts = inside === undefined ? [place] : inside.flatMap(({ value, part }) => {
			const both = part === undefined ? undefined : meet(place, part)
			if (both === undefined) return []
			met.add(value)
			return [both]
		})
		const names = parts.map((part) => {
			const name = part === null ? EVERYWHERE : at(part)
			return name === undefined ? undefined : { name, part }
		})
		return names.every((name) => name !== undefined) ? names : undefined
	}
	const innermost = nodesOf(model).length < 2 ? undefined : nodesOf(model).at(-1)?.dimension
	/** Whether who reads `part` by a right that reaches all of `by` also reads what lies beside it, under the same node. */
	const beside = (action: string, part: Place | null, by: Place | null): boolean => {
		if (part === null || part.dimension !== innermost) return false
		if (by === null) return scope.external !== true && grant !== null
		return by.dimension !== innermost
			|| Object.entries(part.node).some(([dimension, value]) => dimension !== innermost && scope.holds?.(action, dimension, value) === true)
	}
	/** Tells of the rows at `place` that `action` reads by a right in all of `by`, as `relation` reaches them, and answers why it cannot. */
	const tell = (action: string, reach: ReadReach, place: Place | null, relation?: string, by = place): readonly LiveGap[] => {
		const rows = published ?? rowStream(model, action, relation)
		if (rows === undefined) return ['other_rows']
		if (published !== undefined && place === null && inside === undefined && (scope.external === true || grant === null)) return ['nodes']
		const names = namesOf(place)
		if (names === undefined) return ['unplaced']
		const streams = [
			rows.name,
			...restricted.filter((group) => readsAsOneOf(model, group.actions, reach)).map((group) => columnStream(rows, group.actions)),
		]
		for (const stream of streams) {
			for (const { name, part } of names) {
				const own = grant === null || model.live?.person === undefined ? [] : [topicOf(stream, name, grant.principal)]
				for (const topic of [topicOf(stream, name), ...own]) {
					topics.add(topic)
					// Where many changed at once, each is told by none of its names (`LIVE_MANY`).
					if (beside(action, part, by)) topics.add(manyOf(topic))
				}
			}
		}
		return []
	}
	const answer = (gaps: readonly LiveGap[]): LiveReach => ({
		topics: [...topics],
		gaps: [...new Set([...gaps, ...(narrowing?.values.every((value) => met.has(value)) === false ? ['unplaced' as const] : [])])],
	})

	if (grant === null) return answer(tell('', soleReach(''), null))
	/** Of the rows an access view lists for the caller: the view is asked who reads a changed one, and they are told by name. */
	const tellReader = (action: string, reach: ReadReach, place: Place | null, relation: string): void => {
		const listed = published === undefined ? rowStream(model, action, relation) : undefined
		const rows = listed === undefined ? undefined : readerStream(model, listed, relation)
		if (rows === undefined) return
		for (const { name } of namesOf(place) ?? []) {
			topics.add(topicOf(rows.name, name, grant.principal))
			for (const group of restricted) {
				if (readsAsOneOf(model, group.actions, reach)) topics.add(topicOf(columnStream(rows, group.actions), name, grant.principal))
			}
		}
	}

	if (grant.kind === 'app') {
		// A public procedure answers whoever asks; nobody of them holds a connection.
		if (grant.public) return notLive('unscoped')
		if (published !== undefined) return answer(tell('', soleReach(''), null))
		const held = model.actions.readAny ? grant.actions : grant.actions.filter((action) => includes(readers(model), action))
		const reach = { actions: held, narrowed: !model.actions.readAny }
		if (held.length === 0) return notLive('unread')
		// Whoever counts more rows than they read may not hear that one of the others changed.
		const counts = grant.actions.some((action) => includes(model.actions.appCount, action))
		// An action that only writes an application table still reads the row it names there, by its own `when` and with its
		// own columns: news, unless whoever holds it reads every row anyway.
		const everyRow = !reach.narrowed || held.some((action) => ownEntry(model.when, action) === undefined)
		const more = model.scope.mode === 'app'
			&& grant.actions.some((action) =>
				!includes(held, action) && namesAction(model, action) && (!everyRow || restricted.some((group) => includes(group.actions, action)))
			)
		return answer([
			...held.flatMap((action) => tell(action, reach, null)),
			...(counts ? ['counted' as const] : []),
			...(more ? ['written' as const] : []),
		])
	}

	const { action } = grant
	if (published === undefined && !includes(readers(model), action)) return notLive('unread')
	const reach = soleReach(action)
	// Every row of an application table, for whoever holds its read action anywhere (`scopedApplicationRead`).
	if (model.scope.mode === 'app') return answer(tell(action, reach, null))

	/** Where the rows an access view lists for the hold may lie: a view that names the caller lists them anywhere. */
	const listedAt = ({ inside }: RelationHold, object: Place | null): readonly (Place | null | undefined)[] => {
		if (object === null) return inside === null ? [null] : inside.values.flatMap((value) => named(inside.dimension, value))
		if (inside !== null && !includes(inside.values, ownEntry(object.node, inside.dimension))) return []
		return [object]
	}

	/** The rows a relation reaches: at its own nodes, and inside `object` where a Ref names one. */
	const related = (hold: RelationHold, object: Place | null): { readonly gaps: readonly LiveGap[]; readonly every: boolean } => {
		for (const place of listedAt(hold, object)) {
			if (place !== undefined) tellReader(action, reach, place, hold.relation)
		}
		const source = knownRelation(relations, hold.relation)
		if (source.kind === 'access') return { gaps: ['listed'], every: false }
		const nodes = ownEntry(standing.relations, hold.relation)
		const gaps: LiveGap[] = [
			...(model.access.some((access) => access.relation === hold.relation) ? ['listed' as const] : []),
			...(nodes === undefined ? ['other_rows' as const] : []),
			...(leadsFurther(source, model, action) ? ['revealed' as const] : []),
		]
		let every = false
		const { inside } = hold
		// A node the database spells otherwise than the grant holds rows that nothing below finds.
		if (inside !== null && inside.values.some((value) => nodesNamed(standing, inside.dimension, value) === undefined)) gaps.push('unplaced')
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
					gaps.push('unplaced')
					continue
				}
				if (!includes(inside.values, value)) continue
			}
			const by = inside?.dimension === innermost ? reached : { dimension: source.dimension, node }
			const untold = tell(action, reach, reached, hold.relation, by)
			gaps.push(...untold)
			if (untold.length === 0 && reached === object && (published !== undefined || relationCondition(model, hold.relation, action) === undefined)) {
				every = true
			}
		}
		return { gaps, every }
	}

	const revealed: readonly LiveGap[] = grant.revealing.length === 0 && (grant.kind === 'within' || grant.paths.length === 0) ? [] : ['revealed']
	if (grant.kind === 'ref') {
		const node = objectOf(model, grant, standing)
		if (node === undefined) return notLive('unplaced')
		const object = { dimension: grant.dimension, node }
		if (grant.relations.length === 0 && revealed.length === 0) return answer(tell(action, reach, object))
		const found = grant.relations.map((hold) => related(hold, object))
		return answer(found.some(({ every }) => every) ? [] : [...revealed, ...found.flatMap(({ gaps }) => gaps)])
	}

	if (grant.values === 'all') return answer(tell(action, reach, null))
	// Reached through a secondary path alone: a container's rows are then not all read, only those whose path leads there.
	if (nodeColumnOf(model, grant.dimension) === undefined) return notLive('revealed')
	const gaps: LiveGap[] = [...revealed]
	for (const given of [{ dimension: grant.dimension, values: grant.values }, ...grant.containers, ...grant.contained]) {
		// A node below the table's own rows reaches none of them.
		if (nodeColumnOf(model, given.dimension) === undefined) continue
		for (const place of given.values.flatMap((value) => named(given.dimension, value))) {
			gaps.push(...(place === undefined ? ['unplaced' as const] : tell(action, reach, place)))
		}
	}
	return answer([...gaps, ...grant.relations.flatMap((hold) => related(hold, null).gaps)])
}

/** What lies both at `place`, or anywhere for `null`, and at `part`: the deeper of the two if one contains the other. */
function meet(place: Place | null, part: Place): Place | undefined {
	if (place === null) return part
	const apart = Object.keys(place.node).some((dimension) => {
		const value = ownEntry(part.node, dimension)
		return value !== undefined && value !== ownEntry(place.node, dimension)
	})
	if (apart) return undefined
	return ownEntry(place.node, part.dimension) !== undefined ? place : ownEntry(part.node, place.dimension) !== undefined ? part : undefined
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
