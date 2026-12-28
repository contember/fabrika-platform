// Where a caller stands (ADR-0106): the nodes their relations reach now, with every node above them, and the same of the
// nodes their grants name. `liveReach` turns that into topics. One reading for a request, however many tables it read.

import type { RelationSources } from './authority'
import { ownEntry, setOwn } from './builtins'
import type { CapabilityGrant, ContainerGrant } from './capability'
import { byRowAlone, conditionArtifact } from './conditions'
import { runFixedStatement, type Session, type SqlDialect } from './database'
import { QueryRefusedError } from './errors'
import type { LiveNode, LiveStanding } from './live-reach'
import { nodesOf } from './live-tables'
import { conditionSql, quoted } from './live-triggers'
import { modelOf, type RelationSource, type TableModels } from './policy'
import { ownerOf } from './store'

/** What the reads of a request rested on. */
export interface StandingQuestion {
	readonly principal: string
	readonly relations: readonly string[]
	readonly grants: readonly ContainerGrant[]
}

/** What `liveReach` has to know of where the caller stands to say what `grant` reaches. */
export function standingQuestion(grant: CapabilityGrant): StandingQuestion {
	if (grant.kind !== 'ref' && grant.kind !== 'within') return { principal: grant.principal, relations: [], grants: [] }
	const relations = grant.relations.map((hold) => hold.relation)
	const given = grant.kind === 'ref'
		? [{ dimension: grant.dimension, values: [grant.id] }]
		: grant.values === 'all'
		? []
		: [{ dimension: grant.dimension, values: grant.values }, ...grant.containers, ...grant.contained]
	return { principal: grant.principal, relations, grants: [...given, ...grant.relations.flatMap((hold) => hold.inside ?? [])] }
}

/** `endsAt`: the soonest end of a relation in it, in epoch milliseconds, or `null` where none ends by itself. */
export interface StandingAnswer extends LiveStanding {
	readonly endsAt: number | null
}

/**
 * Makes a value a parameter of the statement and answers how it is written there. Never the same one twice: Postgres gives
 * a parameter the type of the column it is compared to, and a person's id may be text in one and a uuid in another.
 */
type Bind = (value: string) => string

/** A node and every one above it, as a statement reads them. */
interface Chain {
	readonly dimensions: readonly string[]
	readonly values: readonly string[]
}

/** One select: the nodes it answers, when each stops being one, and where they go. */
interface Part extends Chain {
	readonly expires: string
	readonly from: (bind: Bind) => string
	readonly add: (node: LiveNode) => void
}

/**
 * Reads where `question.principal` stands, or answers `null` past `limit` nodes: whoever has that many is told of no
 * change. A relation is left out where a view or the clock decides it; one whose row says when it ends still ends then.
 */
export async function standingOf(
	models: TableModels,
	relations: RelationSources,
	session: Session,
	question: StandingQuestion,
	now: Date,
	limit: number,
): Promise<StandingAnswer | null> {
	const { dialect } = session
	const held: Record<string, LiveNode[]> = {}
	const nodes: Record<string, Record<string, LiveNode[]>> = {}
	const parts: Part[] = []
	for (const relation of new Set(question.relations)) {
		const source = ownEntry(relations, relation)
		if (source === undefined || source.kind === 'access') continue
		const settled = source.when === undefined || byRowAlone(source.when)
		if (!settled && source.expires === undefined) continue
		const chain = chainOf(models, source.dimension, `s.${quoted(source.node)}`)
		if (chain === undefined) continue
		const found: LiveNode[] = []
		if (settled) setOwn(held, relation, found)
		parts.push({
			...chain,
			expires: endOf(dialect, source),
			from: (bind) => `${quoted(source.table)} s${chain.join} where ${conferring(dialect, source, question.principal, now, bind)}`,
			add: (node) => found.push(node),
		})
	}
	const named = new Map<string, Set<string>>()
	for (const { dimension, values } of question.grants) named.set(dimension, new Set([...named.get(dimension) ?? [], ...values]))
	// Counted before they are looked up: how many of them there are is not the caller's to know.
	if ([...named.values()].some((asked) => asked.size > limit)) return null
	for (const [dimension, asked] of named) {
		const values = [...asked]
		const known: Record<string, LiveNode[]> = {}
		setOwn(nodes, dimension, known)
		const owner = ownerOf(models, dimension)
		// By the row wherever there is one: a value the database takes for the same one may be spelled otherwise there, and so
		// in the topics. Such a value is then of no known node, and its reader asks by the clock.
		if (owner === undefined && isOutermost(models, dimension)) {
			for (const value of values.filter(isAsStored)) setOwn(known, value, [{ [dimension]: value }])
		} else if (owner?.scope.mode === 'dimension' && values.length > 0) {
			const { key } = owner.scope
			parts.push({
				...rowsChain(owner),
				expires: NO_END[dialect],
				from: (bind) => `${quoted(owner.name)} d where d.${quoted(key)} in ${listed(dialect, values, bind)}`,
				add: (node) => {
					const value = ownEntry(node, dimension)
					if (value !== undefined) setOwn(known, value, [...ownEntry(known, value) ?? [], node])
				},
			})
		}
	}
	let endsAt: number | null = null
	let left = limit
	for (const group of dialect === 'postgres' && parts.length > 0 ? [parts] : parts.map((part) => [part])) {
		const { text, bound } = statement(dialect, group, left)
		const rows = await runFixedStatement(session, text, bound)
		if (rows.length > left) return null
		left -= rows.length
		for (const row of rows) {
			const read = rowOf(row)
			const part = group[read.part]
			if (part === undefined) continue
			part.add(Object.fromEntries(part.dimensions.flatMap((dimension, index) => {
				const value = read.values[index]
				return typeof value === 'string' ? [[dimension, value]] : []
			})))
			if (read.end !== null) endsAt = endsAt === null ? read.end : Math.min(endsAt, read.end)
		}
	}
	return { relations: held, nodes, endsAt }
}

const NO_END = { postgres: 'null::double precision', sqlite: 'null' }

/**
 * Every part at once on Postgres, for one round trip; SQLite is asked part by part, being in the same process, and a
 * Durable Object takes five selects in a statement at most.
 */
function statement(dialect: SqlDialect, parts: readonly Part[], limit: number): { readonly text: string; readonly bound: readonly string[] } {
	const bound: string[] = []
	const bind: Bind = (value) => `${dialect === 'postgres' ? '$' : '?'}${bound.push(value)}`
	const width = Math.max(...parts.map((part) => part.values.length))
	const selects = parts.map((part, index) => {
		const values = Array.from({ length: width }, (_, position) => `cast(${part.values[position] ?? 'null'} as text)`)
		return `select ${[String(index), ...values, part.expires].map((value, position) => `${value} as c${position}`).join(', ')} from ${part.from(bind)}`
	})
	return { text: `select * from (${selects.join('\nunion all ')}) q limit ${limit + 1}`, bound }
}

/** On SQLite one parameter however many values: a Durable Object binds a hundred at most. */
const listed = (dialect: SqlDialect, values: readonly string[], bind: Bind): string =>
	dialect === 'postgres' ? `(${values.map(bind).join(', ')})` : `(select value from json_each(${bind(JSON.stringify(values))}))`

function rowOf(row: unknown): { readonly part: number; readonly values: readonly unknown[]; readonly end: number | null } {
	if (typeof row !== 'object' || row === null) throw new QueryRefusedError('unexpected_row', 'where a caller stands came back as no row')
	const columns: unknown[] = Object.values(row)
	const end = columns.at(-1)
	const time = typeof end === 'string' ? Date.parse(end) : typeof end === 'number' ? end : null
	if (time !== null && !Number.isFinite(time)) throw new QueryRefusedError('unexpected_row', 'a relation ends at no time')
	return { part: Number(columns[0]), values: columns.slice(1, -1), end: time }
}

/**
 * Whether a column of any type holds `value` in just these letters. One of uuids or of numbers takes a value written in
 * several ways and prints it in one, so an id written in another is of no known node.
 */
function isAsStored(value: string): boolean {
	if (/^[0-9a-f]{32}$/i.test(value.replaceAll(/[{}-]/g, ''))) return /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value)
	return /^(0|-?[1-9]\d*)$/.test(value) || !/^\s*[+-]?(0[box][\da-f_]+|(\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(e[+-]?\d+)?)\s*$/i.test(value)
}

/** Nothing lies above it, so a value of it is a whole node by itself. */
function isOutermost(models: TableModels, dimension: string): boolean {
	return Object.keys(models).some((name) => {
		const model = modelOf(models, name)
		return model !== undefined && nodesOf(model)[0]?.dimension === dimension
	})
}

type DimensionTable = NonNullable<ReturnType<typeof ownerOf>>

/** The nodes a row of the table that owns a dimension lies at, read from the row itself. */
function rowsChain(owner: DimensionTable): Chain {
	const links = nodesOf(owner)
	return { dimensions: links.map((link) => link.dimension), values: links.map((link) => `d.${quoted(link.column)}`) }
}

/** The chain of the node whose value `key` holds, by the row that owns it: that says where it lies now, whoever names it. */
function chainOf(models: TableModels, dimension: string, key: string): (Chain & { readonly join: string }) | undefined {
	const owner = ownerOf(models, dimension)
	if (owner?.scope.mode !== 'dimension') return isOutermost(models, dimension) ? { dimensions: [dimension], values: [key], join: '' } : undefined
	return { ...rowsChain(owner), join: ` join ${quoted(owner.name)} d on d.${quoted(owner.scope.key)} = ${key}` }
}

/**
 * `namesPrincipal` and `activeRow` as text: whom a source row names, that it has not ended and that its condition holds,
 * where the row alone decides it. A row that the clock keeps from conferring only ends the answer sooner.
 */
function conferring(dialect: SqlDialect, source: RelationSource, principal: string, now: Date, bind: Bind): string {
	const path = source.principalPath
	const who = bind(principal)
	const named = path === undefined
		? `s.${quoted(source.principal)} = ${who}`
		: `s.${quoted(source.principal)} in (select p.${quoted(path.key)} from ${quoted(path.table)} p where p.${quoted(path.column)} = ${who})`
	const end = source.expires === undefined ? undefined : `s.${quoted(source.expires)}`
	const running = end === undefined ? '' : ` and (${end} is null or ${end} > ${bind(now.toISOString())})`
	const when = source.when === undefined || !byRowAlone(source.when) ? '' : ` and ${conditionSql(dialect, conditionArtifact(source.when), 's')}`
	return `${named}${running}${when}`
}

/** When a source row stops conferring by itself. SQLite holds a time as ISO text, which `rowOf` reads. */
function endOf(dialect: SqlDialect, source: RelationSource): string {
	if (source.expires === undefined) return NO_END[dialect]
	const column = `s.${quoted(source.expires)}`
	return dialect === 'postgres' ? `cast(extract(epoch from ${column}) * 1000 as double precision)` : column
}
