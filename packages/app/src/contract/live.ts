// `live` of a query (ADR-0106): what its answer was made of where its own handles do not say so, and `ctx.live`, what
// the query itself knows of how long and where the answer holds. Browser-safe and literal, as the rest of the kit.

import type { Unavailable } from '@fabrika/db/tables'

/**
 * `false`: the page asks again by the clock. `reads`: the tables `ctx.sql`, a view or a service answered from. It gives
 * nobody a word of a change they could not read: the caller's own capability still says which rows it is of.
 */
export type LiveDeclaration = false | { readonly reads: readonly string[] }

/** `live` of a procedure, by its kind and its kit. */
export type LiveField<Realtime extends boolean, Kind extends 'query' | 'mutation', Public extends boolean, Table extends string> = Realtime extends
	true ? Public extends true ? { readonly live?: Unavailable<'nobody who calls a public procedure holds a live connection: remove live'> }
	: Kind extends 'query' ? { readonly live?: false | { readonly reads: readonly [LiveRead<Table>, ...LiveRead<Table>[]] } }
	: { readonly live?: Unavailable<'only a query answers a page that waits for changes: remove live'> }
	: { readonly live?: Unavailable<'the vocabulary declares no live connections: add realtime: true to defineVocabulary'> }

/** A table, or what the application shows of it to people outside (`live.published` of its policy). */
export type LiveRead<Table extends string> = Table | `${Table}.published`

/** `ctx.live` of a query. */
export interface LiveAnswerContext<Dimension extends string> {
	/** The answer holds until `at` at most: a page that shows it drops it then and asks again. The soonest of several counts. */
	until(at: Date): void
	/**
	 * What the query read lies at these nodes alone. It narrows what the page is told of; for a query without `ctx.target`
	 * it says where a person from outside was shown something (`live: { reads: ['<table>.published'] }`).
	 */
	nodes(dimension: Dimension, ids: readonly string[]): void
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** `live` parsed where the kit takes it: the types already refused what is wrong, a cast or a widened value did not. */
export function parseLiveDeclaration(value: unknown): LiveDeclaration | string {
	if (value === false) return false
	const reads = isRecord(value) && Object.keys(value).join() === 'reads' ? value['reads'] : undefined
	const named = Array.isArray(reads) ? reads.filter((read): read is string => typeof read === 'string' && read !== '') : []
	if (!Array.isArray(reads) || named.length === 0 || named.length !== reads.length) {
		return `live is ${JSON.stringify(value)}; a query declares live: false or live: { reads: ['<table>', …] }`
	}
	return Object.freeze({ reads: Object.freeze([...new Set(named)]) })
}
