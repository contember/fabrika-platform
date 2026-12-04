import type { OperationNode } from 'kysely'
import { inSet, isSafeInteger, type NameSet, nameSet, namesOf, ownEntry, ownKeys, parseList } from './builtins'
import { QueryRefusedError } from './errors'
import { isPlainIdentifier } from './identifier'

export type Primitive = string | number | bigint | boolean | Date
export type ComparisonOperator = '=' | '<>' | '<' | '<=' | '>' | '>='
export type PatternOperator = 'like' | 'ilike' | 'not like' | 'not ilike'
export type ListOperator = 'in' | 'not in'
export type NullOperator = 'is' | 'is not'
export type AllowedOperator = ComparisonOperator | PatternOperator | ListOperator | NullOperator

const OPERATOR_LIST: readonly AllowedOperator[] = [
	'=',
	'<>',
	'<',
	'<=',
	'>',
	'>=',
	'like',
	'ilike',
	'not like',
	'not ilike',
	'in',
	'not in',
	'is',
	'is not',
]
const OPERATORS = nameSet(OPERATOR_LIST)

function isOperator(value: unknown): value is AllowedOperator {
	return inSet(OPERATORS, value)
}

export interface Compare {
	readonly kind: 'compare'
	readonly column: string
	readonly operator: AllowedOperator
	readonly value: Primitive | readonly Primitive[] | null
}

/** A case-insensitive substring match; the text's `%`, `_` and `\` match literally. */
export interface Contains {
	readonly kind: 'contains'
	readonly column: string
	readonly text: string
}

export interface AnyOf {
	readonly kind: 'any'
	readonly conditions: readonly (Compare | Contains)[]
}

export type Condition = Compare | Contains | AnyOf

/** What a select may name: the visible columns of its table and of the children it may join. */
export interface TableShape {
	readonly table: string
	readonly visible: NameSet
	readonly joinable: Readonly<Record<string, JoinShape>>
	/** The `date` columns, which a read answers as `YYYY-MM-DD` text. */
	readonly dates: NameSet
	/** The JSON columns, which a query selects but never compares or orders by. */
	readonly json: NameSet
}

export interface JoinShape {
	readonly shape: TableShape
	/** The child's read actions: a select of the parent joins it only with one of them. */
	readonly readActions: readonly string[]
	/** The composite foreign key: child column = parent column, for each pair. */
	readonly on: readonly { readonly childColumn: string; readonly parentColumn: string }[]
}

export interface JoinState {
	readonly join: JoinShape
	readonly select: SelectState
	/** The child's condition for the action the select holds, which the layer adds to the ON; never the builder's. */
	readonly condition?: OperationNode
}

export interface SelectState {
	/** Identifies the description a callback received, so it cannot return one from elsewhere. */
	readonly origin: object
	readonly table: string
	readonly columns: readonly string[] | undefined
	readonly conditions: readonly Condition[]
	readonly orderBy: readonly { readonly column: string; readonly direction: 'asc' | 'desc' }[]
	readonly limit: number | undefined
	readonly offset: number | undefined
	readonly joins: readonly JoinState[]
	/** A `where` named an `in` with an empty list, so no row matches; only an aggregate's filter takes it (`finishFilter`). */
	readonly matchesNone: boolean
}

type Comparable<V> = Exclude<V, null | undefined>
type Columns<Row> = keyof Row & string
declare const declaredJson: unique symbol

/** Type-only: the JSON columns a row types by their declared schema (`json`). No row value has the property. */
export interface DeclaredJson<C extends string> {
	readonly [declaredJson]?: C
}

type DeclaredJsonOf<Row> = typeof declaredJson extends keyof Row ? Row extends DeclaredJson<infer C> ? C : never : never

/**
 * The columns a condition or an order may name: every column but a JSON one, whose read type is `unknown`, or its
 * declared schema's output (`DeclaredJson`).
 */
export type ComparableColumn<Row> = { [K in Columns<Row>]: unknown extends Row[K] ? never : K extends DeclaredJsonOf<Row> ? never : K }[Columns<Row>]
type StringColumn<Row> = { [K in Columns<Row>]: Comparable<Row[K]> extends string ? K : never }[Columns<Row>]
type NullableColumn<Row> = { [K in ComparableColumn<Row>]: null extends Row[K] ? K : never }[ComparableColumn<Row>]

/**
 * A `[column, operator, value]` condition on `Row`'s columns. A null test (`is`, `is not`) takes a nullable column only;
 * the runtime knows no column's nullability, so an untyped condition that tests a column never null runs and matches no
 * row (`is`) or every row (`is not`).
 */
export type ConditionTuple<Row> =
	| {
		[K in ComparableColumn<Row>]: readonly [K, ComparisonOperator, Comparable<Row[K]>] | readonly [K, ListOperator, readonly Comparable<Row[K]>[]]
	}[ComparableColumn<Row>]
	| { [K in StringColumn<Row>]: readonly [K, PatternOperator | 'contains', string] }[StringColumn<Row>]
	| { [K in NullableColumn<Row>]: readonly [K, NullOperator, null] }[NullableColumn<Row>]

type Prefixed<C extends string, J> = { [K in keyof J & string as `${C}.${K}`]: J[K] }
export type NoColumns = Record<never, never>

const selectToken: unique symbol = Symbol('scoped-select')

let readState: <Row, Selected, Children>(select: ScopedSelect<Row, Selected, Children>) => SelectState
let readShape: <Row, Selected, Children>(select: ScopedSelect<Row, Selected, Children>) => TableShape

/**
 * The only query surface a store callback sees: a frozen description, not a Kysely builder. There is nothing to
 * execute, no raw SQL entry point, and no way to name a table other than this one and its declared children.
 */
export class ScopedSelect<Row, Selected, Children> {
	readonly #state: SelectState
	readonly #shape: TableShape
	readonly #types: { readonly row?: Row; readonly selected?: Selected; readonly children?: Children } = {}

	constructor(token: symbol, state: SelectState, shape: TableShape) {
		if (token !== selectToken) {
			throw new QueryRefusedError('invalid_argument', 'a query description is created by the store only')
		}
		this.#state = Object.freeze(state)
		this.#shape = shape
		Object.freeze(this)
	}

	static {
		readState = (select) => select.#state
		readShape = (select) => select.#shape
	}

	/** The columns to return; without it, every visible column. */
	columns<const C extends Columns<Row>>(columns: readonly C[]): ScopedSelect<Row, Pick<Row, C>, Children> {
		const names = parseList(columns, (name) => this.#column(name))
		if (names === undefined || names.length === 0) {
			throw new QueryRefusedError('invalid_argument', 'columns needs a non-empty plain array of column names')
		}
		return this.#next({ columns: names })
	}

	where<C extends ComparableColumn<Row>>(column: C, operator: ComparisonOperator, value: Comparable<Row[C]>): ScopedSelect<Row, Selected, Children>
	where<C extends ComparableColumn<Row>>(
		column: C,
		operator: ListOperator,
		values: readonly Comparable<Row[C]>[],
	): ScopedSelect<Row, Selected, Children>
	where<C extends StringColumn<Row>>(column: C, operator: PatternOperator, pattern: string): ScopedSelect<Row, Selected, Children>
	where<C extends NullableColumn<Row>>(column: C, operator: NullOperator, value: null): ScopedSelect<Row, Selected, Children>
	where(column: string, operator: string, value: unknown): ScopedSelect<Row, Selected, Children> {
		if (operator === 'in' && parseList(value, (item) => item)?.length === 0) {
			// The column is still held to the shape: an empty list does not make a hidden one nameable.
			comparableColumnOf(this.#shape, column, 'compares')
			return this.#next({ matchesNone: true })
		}
		return this.#withCondition(this.#parseCondition(column, operator, value))
	}

	/** One OR group of conditions on this table's columns. */
	whereAny(conditions: readonly ConditionTuple<Row>[]): ScopedSelect<Row, Selected, Children>
	whereAny(conditions: readonly (readonly unknown[])[]): ScopedSelect<Row, Selected, Children> {
		const parsed = parseList(conditions, (condition) => {
			const parts = parseList(condition, (part) => part)
			if (parts === undefined || parts.length !== 3) {
				throw new QueryRefusedError('invalid_argument', 'whereAny takes [column, operator, value] conditions, each a plain array')
			}
			return this.#parseCondition(parts[0], parts[1], parts[2])
		})
		if (parsed === undefined || parsed.length === 0) {
			throw new QueryRefusedError('invalid_argument', 'whereAny needs a non-empty plain array of [column, operator, value] conditions')
		}
		return this.#withCondition({ kind: 'any', conditions: parsed })
	}

	/** A case-insensitive substring match in which `%` and `_` in the text match themselves. */
	contains(column: StringColumn<Row>, text: string): ScopedSelect<Row, Selected, Children> {
		return this.#withCondition(this.#parseCondition(column, 'contains', text))
	}

	orderBy(column: ComparableColumn<Row>, direction: 'asc' | 'desc' = 'asc'): ScopedSelect<Row, Selected, Children> {
		if (direction !== 'asc' && direction !== 'desc') {
			throw new QueryRefusedError('list_page', `orderBy direction must be 'asc' or 'desc'`)
		}
		return this.#next({ orderBy: [...this.#state.orderBy, { column: comparableColumnOf(this.#shape, column, 'orders by'), direction }] })
	}

	limit(limit: number): ScopedSelect<Row, Selected, Children> {
		return this.#next({ limit: count(limit, 'limit') })
	}

	offset(offset: number): ScopedSelect<Row, Selected, Children> {
		return this.#next({ offset: count(offset, 'offset') })
	}

	/** An inner join to a declared child; its columns come back prefixed (`note_comments.body`). */
	join<C extends keyof Children & string, J>(
		child: C,
		build: (q: ScopedSelect<Children[C], Children[C], NoColumns>) => ScopedSelect<Children[C], J, NoColumns>,
	): ScopedSelect<Row, Selected & Prefixed<C, J>, Children> {
		const join = typeof child === 'string' ? ownEntry(this.#shape.joinable, child) : undefined
		if (join === undefined) {
			const children = ownKeys(this.#shape.joinable).join(', ') || 'none'
			throw new QueryRefusedError('unknown_table', `${String(child)} is not a joinable child of ${this.#state.table} (joinable: ${children})`)
		}
		const start = startSelect<Children[C], NoColumns>(join.shape)
		const select = finishSelect(build(start), start)
		if (select.joins.length > 0 || select.orderBy.length > 0 || select.limit !== undefined || select.offset !== undefined) {
			throw new QueryRefusedError('invalid_argument', 'a joined child takes columns and where conditions only')
		}
		return this.#next({ joins: [...this.#state.joins, { join, select }] })
	}

	#next<S>(changes: Partial<Omit<SelectState, 'origin' | 'table'>>): ScopedSelect<Row, S, Children> {
		return new ScopedSelect(selectToken, { ...this.#state, ...changes }, this.#shape)
	}

	#withCondition(condition: Condition): ScopedSelect<Row, Selected, Children> {
		return this.#next({ conditions: [...this.#state.conditions, condition] })
	}

	#column(name: unknown): string {
		return columnOf(this.#shape, name)
	}

	#parseCondition(column: unknown, operator: unknown, value: unknown): Compare | Contains {
		return parseCondition(this.#shape, column, operator, value)
	}
}
Object.freeze(ScopedSelect.prototype)
Object.freeze(ScopedSelect)

/** A column the shape lets a query name; a hidden one is refused like a missing one. */
export function columnOf(shape: TableShape, name: unknown): string {
	const columns = namesOf(shape.visible).join(', ')
	if (typeof name !== 'string') {
		throw new QueryRefusedError(
			'invalid_argument',
			`a column is named by a string, not by ${typeof name === 'object' ? 'an expression' : typeof name} (columns: ${columns})`,
		)
	}
	if (!isPlainIdentifier(name) || !inSet(shape.visible, name)) {
		throw new QueryRefusedError('unknown_column', `${name} is not a column of ${shape.table} (columns: ${columns})`)
	}
	return name
}

/** A column the shape lets a query compare, order or aggregate by: `columnOf`, and never a JSON column. */
export function comparableColumnOf(shape: TableShape, name: unknown, use: string): string {
	const column = columnOf(shape, name)
	if (inSet(shape.json, column)) {
		throw new QueryRefusedError(
			'invalid_argument',
			`${column} of ${shape.table} is a JSON column, which the data layer never ${use}; read a path of it with ctx.sql (->>)`,
		)
	}
	return column
}

/** One `[column, operator, value]` condition over a caller's values, checked before anything reads it further. */
export function parseCondition(shape: TableShape, column: unknown, operator: unknown, value: unknown): Compare | Contains {
	const name = comparableColumnOf(shape, column, 'compares')
	if (operator === 'contains') {
		if (typeof value !== 'string') {
			throw new QueryRefusedError('invalid_argument', 'contains takes a string')
		}
		return { kind: 'contains', column: name, text: value }
	}
	if (!isOperator(operator)) {
		throw new QueryRefusedError('invalid_argument', `operator ${String(operator)} is not allowed (allowed: ${OPERATOR_LIST.join(', ')}, contains)`)
	}
	const allowed = operator
	if (allowed === 'in' || allowed === 'not in') {
		const list = parseList(value, (item) => {
			if (!isPrimitive(item)) {
				throw new QueryRefusedError('invalid_argument', `${allowed} takes plain values only`)
			}
			return item
		})
		if (list === undefined || list.length === 0) {
			throw new QueryRefusedError('invalid_argument', `${allowed} needs a non-empty plain array of values`)
		}
		return { kind: 'compare', column: name, operator: allowed, value: list }
	}
	if (allowed === 'is' || allowed === 'is not') {
		if (value !== null) {
			throw new QueryRefusedError('invalid_argument', `${allowed} takes null only`)
		}
		return { kind: 'compare', column: name, operator: allowed, value: null }
	}
	if (!isPrimitive(value)) {
		throw new QueryRefusedError('invalid_argument', 'where takes a plain value (string, number, bigint, boolean or Date), not an expression')
	}
	return { kind: 'compare', column: name, operator: allowed, value }
}

export function startSelect<Row, Children>(shape: TableShape): ScopedSelect<Row, Row, Children> {
	const state: SelectState = {
		origin: Object.freeze({}),
		table: shape.table,
		columns: undefined,
		conditions: [],
		orderBy: [],
		limit: undefined,
		offset: undefined,
		joins: [],
		matchesNone: false,
	}
	return new ScopedSelect(selectToken, state, shape)
}

/** The description a callback returned; it must derive from the one it received, and an `in` names at least one value. */
export function finishSelect<Row, Children>(built: unknown, start: ScopedSelect<Row, Row, Children>): SelectState {
	const state = finishFilter(built, start)
	if (state.matchesNone) {
		throw new QueryRefusedError('invalid_argument', 'in needs a non-empty plain array of values')
	}
	return state
}

/** `finishSelect` for an aggregate's `where`, where an `in` with an empty list matches no row (`matchesNone`). */
export function finishFilter<Row, Children>(built: unknown, start: ScopedSelect<Row, Row, Children>): SelectState {
	if (!(built instanceof ScopedSelect)) {
		throw new QueryRefusedError('invalid_argument', 'the query callback must return the description it received')
	}
	const state = readState(built)
	const expected = readState(start)
	if (state.origin !== expected.origin || readShape(built) !== readShape(start)) {
		throw new QueryRefusedError('invalid_argument', 'the query callback must return the description it received, not one from another query')
	}
	return state
}

export function isPrimitive(value: unknown): value is Primitive {
	const type = typeof value
	return type === 'string' || type === 'number' || type === 'bigint' || type === 'boolean' || value instanceof Date
}

function count(value: unknown, what: string): number {
	if (typeof value !== 'number' || !isSafeInteger(value) || value < 0) {
		throw new QueryRefusedError('invalid_argument', `${what} must be a non-negative integer`)
	}
	return value
}
