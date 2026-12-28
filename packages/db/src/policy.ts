import { READ_ANY } from '@fabrika/auth-core'
import type { Insertable, InsertType, Selectable, SelectType, Updateable } from 'kysely'
import { z } from 'zod/v4'
import {
	freeze,
	hasOwn,
	inSet,
	isArray,
	isSafeInteger,
	type NameSet,
	nameSet,
	namesOf,
	ownEntry,
	ownKeys,
	parseList,
	plainRecord,
	setOwn,
} from './builtins'
import {
	byRowAlone,
	type ConditionHop,
	type ConditionModel,
	type ConditionPolicy,
	conditionReach,
	type ConditionTable,
	type HopRule,
	insertProblem,
	parseCondition,
	readPaths,
	singleForeignKey,
	splitPath,
} from './conditions'
import type { DeclaredJson } from './description'
import { PolicyError } from './errors'
import { isPlainIdentifier } from './identifier'
import type { JsonColumnValue, JsonSchema } from './json'
import type { Unavailable } from './orm-types'
export type { RowOf } from './orm-types'
import type { ColumnTypes, ColumnViews, DefineVocabularyPolicies, TableVocabulary } from './vocabulary-tables'

export interface DimensionScope<Col extends string> {
	readonly dimension: string
	readonly key: Col
	readonly in?: { readonly dimension: string; readonly column: Col }
}

export interface ChildScope<Table extends string, Col extends string> {
	readonly child: Table
	readonly key: Col
	readonly column: Col
	readonly inherit: readonly Col[]
}

export interface ReferenceScope {
	readonly reference: string
}

/** Rows of the whole application, in no dimension; the value says why. `key` defaults to `id`. */
export interface ApplicationScope<Col extends string> {
	readonly app: string
	readonly key?: Col
}

/** One action, or a list of them: a table that staff and a public procedure both read names both actions. */
export type TableAction<A extends string> = A | readonly A[]

export { READ_ANY }

export interface TableActions<A extends string> {
	readonly read: TableAction<A>
	readonly insert?: TableAction<A>
	readonly update?: TableAction<A>
	readonly delete?: TableAction<A>
}

/** An application table's actions: its read may be `'any'` instead of its actions (`READ_ANY`). */
export interface ApplicationActions<A extends string> extends Omit<TableActions<A>, 'read'> {
	readonly read: TableAction<A> | typeof READ_ANY
}

/**
 * A queue table's columns (ADR-0060's drain): `due` is when a row is next claimed, `null` once it is done; `attempts`
 * counts its claims, and a row with `maxAttempts` (default 10) of them is no longer claimed.
 */
export interface QueuePolicy<Col extends string> {
	readonly attempts: Col
	readonly due: Col
	readonly maxAttempts?: number
}

/**
 * A dimension or child table's actions: also those besides `read` with which an `app` endpoint lists every row,
 * read-only (`appRead`), and those with which it only counts and aggregates every row (`appCount`).
 */
export interface RecordActions<A extends string> extends TableActions<A> {
	readonly appRead?: readonly A[]
	readonly appCount?: readonly A[]
}

interface WritablePolicy<Col extends string, A extends string, V extends Col, Acts = TableActions<A>> {
	readonly actions: Acts
	readonly insert?: readonly Col[]
	readonly update?: readonly Col[]
	/** An INTEGER (int4) column: Postgres returns a BIGINT as a string, so it cannot be compared as a number. */
	readonly version?: V
	readonly createdBy?: Col
	readonly columns?: ColumnPolicies<Col, A>
	/** A queue table: its rows are claimed (`claim`) and finished through `row.ref`; it needs `version` and an update action. */
	readonly queue?: QueuePolicy<Col>
	/**
	 * The file columns, each with the file kind it holds: a `uuid` foreign key to `fabrika_files`, written only with a
	 * file reference. The table's actions are the file's authority.
	 */
	readonly files?: FilePolicies<Col>
	/** The relations this table's rows confer (`relations` of the vocabulary): each row holds one principal at one node. */
	readonly confers?: { readonly [relation: string]: ConfersPolicy<Col> }
	/** Conditions that narrow an action of this table: a row the condition does not admit is out of that action's reach. */
	readonly when?: { readonly [action in A]?: ConditionPolicy<Col> }
	/**
	 * Relation → action → a condition on the rows that relation reaches for that action: it narrows the relation's terms
	 * only, never an IAM grant, a member reveal or a path grant of the action.
	 */
	readonly relationWhen?: { readonly [relation: string]: { readonly [action in A]?: ConditionPolicy<Col> } }
	/** Relation of this table's own dimension, or of one it reads through → the ancestor node a row the relation reaches reveals. */
	readonly reveals?: { readonly [relation: string]: RevealsPolicy<Col, A> }
	/**
	 * Dimension outside the chain → the foreign key column a read reaches a row through: a `Within` of the dimension, or a
	 * relation at it, reads the row, and every write follows containment only. No update writes the column. Or
	 * `<nearest container column>.<its column>`: the row is read through its nearest container's own read path.
	 */
	readonly readThrough?: { readonly [dimension: string]: Col | `${Col}.${string}` }
	/**
	 * Dimension of `readThrough` → the actions a `Ref` held through that path holds on the table's rows, writes included:
	 * a grant of one of them at the node the path names, or above it, reaches the row for that action. Whoever inserts
	 * the path's column must hold every listed action at the node it names.
	 */
	readonly writeThrough?: { readonly [dimension: string]: readonly A[] }
	/**
	 * This table's own dimension, or one it reads through (`readThrough`) → the ancestor node a row reveals to its
	 * members: a grant of one of `actions` at the row's own node, or at the node its path names, holds that action at its
	 * node in `to` too, while `when` admits the row.
	 */
	readonly memberReveals?: { readonly [dimension: string]: MemberRevealsPolicy<Col, A> }
	/**
	 * Relation → an access view that lists the rows the relation reaches: the escape path for a rule no structured
	 * declaration expresses. The view's SQL decides; the layer binds only the caller's principal and the nodes it holds
	 * the relation inside, never a handler value.
	 */
	readonly access?: { readonly [relation: string]: AccessPolicy }
	/**
	 * With `realtime` (ADR-0106), an open page learns of every change of the table. `false`: of none. Or the exceptions
	 * (`LivePolicy`).
	 */
	readonly live?: false | LivePolicy<Col>
}

/** What of a table's changes an open page does not learn, or who alone does. */
export interface LivePolicy<Col extends string> {
	/** Columns that are no news: a cursor, a counter. An update that changed nothing else is told to nobody. */
	readonly ignore?: readonly Col[]
	/** A column that holds a principal id: a row where it is filled is for that person alone, and only they learn of it. */
	readonly person?: Col
	/**
	 * Relations served by an access view: once a write is committed, the view is asked who reads the changed row through
	 * it, and they learn of it at once. Without this their pages ask by the clock, as they still do for a row the view
	 * stops listing. The view is then asked after every transaction that wrote the table.
	 */
	readonly readers?: readonly string[]
	/**
	 * What the application shows of the table to people who may not read the table itself, by a view or a query of its
	 * own: the rows `when` admits, by their own columns, and `columns` of them. They learn of a change of these alone.
	 */
	readonly published?: { readonly when?: ConditionPolicy<Col>; readonly columns: readonly Col[] }
	/**
	 * The row gives a person access that no relation and no `caller` rule declares, such as a customer's to a page of their
	 * own: to the principal id in `person`, while `when` admits the row, by its own columns. A write that ends it, or that
	 * changes one of `columns`, what the access is to, ends the live connections of that person, whose pages drop what they
	 * show and ask again.
	 */
	readonly access?: { readonly person: Col; readonly when?: ConditionPolicy<Col>; readonly columns?: readonly Col[] }
}

/** An access view: `row` names this table's key; `principal` is compared to the caller, `member` to the nodes it holds the relation inside. */
export interface AccessPolicy {
	readonly view: string
	readonly row: string
	readonly principal?: string
	readonly member?: string
}

/** What a row reveals to a caller with a grant at its node: its node in `to`, for `actions`, while `when` admits the row. */
export interface MemberRevealsPolicy<Col extends string, A extends string> {
	readonly to: string
	readonly actions: readonly A[]
	/** A condition on the revealing row, under the same path rule as an action's `when`. */
	readonly when?: ConditionPolicy<Col>
	/** Through a path, on a table with an insert action: the writer picks the node, and `self` lets it pick its own. */
	readonly assign?: { readonly self?: true }
}

/**
 * A row of the table that a relation reaches reveals its node in `to`, an ancestor dimension of its chain: the relation
 * then holds `actions` (those of them its roles list in `via`) there, while `when` admits the row.
 */
export interface RevealsPolicy<Col extends string, A extends string> {
	readonly to: string
	readonly actions: readonly A[]
	/** A condition on the revealing row, under the same path rule as an action's `when`. */
	readonly when?: ConditionPolicy<Col>
	/**
	 * Required on a reveal matched through `readThrough` of a table with an insert action: the row's writer picks the node,
	 * so an insert delegates. Without `self`, an insert that names a node where its writer holds the relation is refused.
	 */
	readonly assign?: { readonly self?: true }
}

/**
 * A relation source: each row says that the principal in `principal` stands in the relation to the node `node` holds,
 * until `expires` (none: no deadline) and while `when` admits the row. Writing a row is delegation.
 */
export interface ConfersPolicy<Col extends string> {
	/**
	 * The column that holds the principal, or `<column>.<principal column>`: one foreign key of the table into the key of
	 * the table whose column holds it. The table's `createdBy` names the row's writer (it needs `assign.self`).
	 */
	readonly principal: Col | `${Col}.${string}`
	/** The column that names the node; by default the table's column for the relation's dimension (its key or its chain). */
	readonly node?: Col
	/** A timestamp column: the row confers nothing once it passed. */
	readonly expires?: Col
	/** A condition on the row's own columns (no foreign-key path): `{ revoked_at: { isNull: true } }`. */
	readonly when?: ConditionPolicy<Col>
	/**
	 * Inserting a row delegates the relation's actions to its principal, bounded by the inserting Ref's node: at most
	 * `maxDays` ahead (which needs `expires`), and to the inserting principal itself only with `self`.
	 */
	readonly assign?: { readonly maxDays?: number; readonly self?: true }
}

/** A table's file columns: column → the name of a file kind of the contract (`c.files`). */
export type FilePolicies<Col extends string> = { readonly [C in Col]?: string }

/** A table's JSON columns with a declared shape: column → a zod schema whose output is JSON. */
export type JsonPolicies<Col extends string> = { readonly [C in Col]?: JsonSchema }

/** The JSON columns of a generated row type: those whose write type is a JSON value (`JsonColumnValue`). */
export type JsonColumn<Row> = {
	[K in keyof Row & string]: [Exclude<InsertType<Row[K]>, null | undefined>] extends [JsonColumnValue]
		? [JsonColumnValue] extends [Exclude<InsertType<Row[K]>, null | undefined>] ? K : never
		: never
}[keyof Row & string]

/** The schemas table `T`'s policy declares for its JSON columns (`json`); none when it declares none. */
export type JsonSchemasOf<P, T> = PolicyOf<P, T> extends { readonly json: infer J } ? J : Record<never, never>

/** `null` where column `K` of the generated row is nullable. */
type NullOf<Row, K> = K extends keyof Row ? (null extends InsertType<Row[K]> ? null : never) : never

/**
 * A row (`'output'`) or a write (`'input'`) of a table whose policy declares JSON schemas `J`: each declared column is
 * the schema's output or input, and `null` where the column is nullable. A row also carries the declared columns in
 * `DeclaredJson`, which keeps them out of a condition and an order (`ComparableColumn`).
 */
export type WithJson<R, J, Row, Io extends 'input' | 'output'> = [keyof J] extends [never] ? R
	:
		& {
			[K in keyof R]: K extends keyof J ? J[K] extends JsonSchema ? (Io extends 'output' ? z.output<J[K]> : z.input<J[K]>) | NullOf<Row, K> : R[K]
				: R[K]
		}
		& (Io extends 'output' ? DeclaredJson<keyof J & string> : unknown)

/**
 * A column's own actions. `read`: only a capability of one of those actions reads, filters or sorts by the column;
 * without one it falls back to the table's read action. `write`: only a capability of one of those actions updates the
 * column, so the column is not in `update`; a listed table update action writes it beside its update list.
 */
export type ColumnPolicies<Col extends string, A extends string> = { readonly [C in Col]?: ColumnPolicy<A> }

/** A column's own read actions and its own write actions (each one, or a list as a table operation takes), or both. */
export interface ColumnPolicy<A extends string> {
	readonly read?: TableAction<A>
	readonly write?: TableAction<A>
}

/** A table no handler writes (a reference table) declares column read actions only. */
export type ColumnReadPolicies<Col extends string, A extends string> = { readonly [C in Col]?: { readonly read: TableAction<A> } }

export interface DimensionPolicy<Col extends string, A extends string, V extends Col = Col> extends WritablePolicy<Col, A, V, RecordActions<A>> {
	readonly scope: DimensionScope<Col>
}

export interface ChildPolicy<Table extends string, Col extends string, A extends string, V extends Col = Col>
	extends WritablePolicy<Col, A, V, RecordActions<A>>
{
	readonly scope: ChildScope<Table, Col>
}

/** An application table: written like a dimension table, by an `app` endpoint whose action is the operation's. */
export interface ApplicationPolicy<Col extends string, A extends string, V extends Col = Col>
	extends WritablePolicy<Col, A, V, ApplicationActions<A>>
{
	readonly scope: ApplicationScope<Col>
}

interface ReadOnlyPolicy<Col extends string, A extends string> {
	readonly insert?: never
	readonly update?: never
	readonly version?: never
	readonly createdBy?: never
	readonly queue?: never
	readonly files?: never
	readonly columns?: ColumnReadPolicies<Col, A>
}

export interface ReferencePolicy<Col extends string, A extends string> extends ReadOnlyPolicy<Col, A> {
	readonly scope: ReferenceScope
	readonly actions: { readonly read: TableAction<A> }
	/** With `realtime`, an open page learns of every change of the table; `false`: of none. */
	readonly live?: false
}

/** The columns a version can live in: those whose generated select type is `number`, an INTEGER (int4). */
export type VersionColumn<Row> = { [K in keyof Row & string]: SelectType<Row[K]> extends number ? K : never }[keyof Row & string]

/** A foreign key within the schema, as codegen reads it: `columns[i]` references column `references[i]` of `table`. */
export interface ForeignKey<Col extends string = string, Table extends string = string> {
	readonly columns: readonly Col[]
	readonly table: Table
	readonly references: readonly string[]
}

/** One table of the generated column list: its column names, and its foreign keys to tables of the schema. */
export interface TableColumns<Col extends string = string, Table extends string = string> {
	readonly columns: readonly Col[]
	readonly foreignKeys: readonly ForeignKey<Col, Table>[]
	/** The columns of Postgres type `date`, which a read answers as `YYYY-MM-DD` text; absent when there are none. */
	readonly dates?: readonly Col[]
	/** The `timestamp` and `timestamptz` columns, which a write takes as a `Date` or strict ISO 8601 text; absent when none. */
	readonly timestamps?: readonly Col[]
	/** On SQLite, the columns declared `BOOLEAN`, stored as 0 or 1 and read as a boolean; absent when none. */
	readonly booleans?: readonly Col[]
	/** The JSON columns (`jsonb`, or declared `JSONB` on SQLite), written as a JSON value and never compared; absent when none. */
	readonly json?: readonly Col[]
	/**
	 * The columns declared NOT NULL; absent when none. A foreign key that holds a row's tenant needs its ancestor columns
	 * among them: under MATCH SIMPLE a null in one skips the whole key.
	 */
	readonly notNull?: readonly Col[]
	/** A view: read-only, with no foreign key; absent for a table. */
	readonly view?: true
}

/** The columns and foreign keys of every table, generated next to the schema types. */
export type ColumnList<DB> = { readonly [T in keyof DB & string]: TableColumns<keyof DB[T] & string, keyof DB & string> }

export interface Container {
	readonly dimension: string
	readonly column: string
}

export type ScopeModel =
	| { readonly mode: 'dimension'; readonly dimension: string; readonly key: string; readonly container: Container | undefined }
	| { readonly mode: 'child'; readonly parent: string; readonly key: string; readonly column: string; readonly inherit: readonly string[] }
	| { readonly mode: 'reference'; readonly reason: string }
	| { readonly mode: 'app'; readonly reason: string; readonly key: string }

/**
 * Each operation's actions: any one of them allows it. `read` names at least one, unless `readAny`; an empty list
 * allows no operation.
 */
export interface ActionModel {
	readonly read: readonly string[]
	/**
	 * An application table read with `'any'`: every `app` endpoint, job and webhook reads it, whatever its action; never a
	 * public procedure or a scoped site. `read` is empty then, and a `when` narrows only the writes of its action.
	 */
	readonly readAny: boolean
	readonly insert: readonly string[]
	readonly update: readonly string[]
	readonly delete: readonly string[]
	/** A dimension or child table's actions besides `read` with which an `app` endpoint reads every row, read-only. */
	readonly appRead: readonly string[]
	/** A dimension or child table's actions with which an `app` endpoint counts and aggregates every row, and reads none. */
	readonly appCount: readonly string[]
}

export interface QueueModel {
	readonly attempts: string
	readonly due: string
	readonly maxAttempts: number
}

/** How many claims a queue row takes before it is no longer claimed, unless its policy states `maxAttempts`. */
export const DEFAULT_MAX_ATTEMPTS = 10

/** One table's policy, checked against its column list. */
export interface TableModel {
	readonly name: string
	readonly scope: ScopeModel
	readonly actions: ActionModel
	/** Every column the table has. */
	readonly columns: NameSet
	/** The columns every read action of the table reads, in column-list order. */
	readonly visible: readonly string[]
	readonly insert: NameSet
	readonly update: NameSet
	readonly version: string | undefined
	readonly createdBy: string | undefined
	readonly queue: QueueModel | undefined
	/** The file columns, each with its file kind: a reference to `fabrika_files`, written only with a file reference. */
	readonly files: Readonly<Record<string, string>>
	/** The columns that declare their own read actions, as declared (also those equal to the table's). */
	readonly columnReads: Readonly<Record<string, readonly string[]>>
	/** The columns that declare their own write actions, as declared: only a capability of one of them updates them. */
	readonly columnWrites: Readonly<Record<string, readonly string[]>>
	/** The columns of Postgres type `date`, read as `YYYY-MM-DD` text. */
	readonly dates: NameSet
	/** The `timestamp` and `timestamptz` columns: a write's text must be strict ISO 8601 with an offset. */
	readonly timestamps: NameSet
	/** On SQLite, the `BOOLEAN` columns, stored as 0 or 1. */
	readonly booleans: NameSet
	/** The JSON columns: a write binds a JSON value's text, and no condition, order or aggregate names one. */
	readonly json: NameSet
	/** The JSON columns the policy declares a schema for: each write is parsed by it, and each read value too. */
	readonly jsonSchemas: Readonly<Record<string, JsonSchema>>
	/** The columns the column list declares NOT NULL. */
	readonly notNull: NameSet
	/** The table's foreign keys, from the column list; a containment column must be one to its container's key. */
	readonly foreignKeys: readonly ForeignKey[]
	/** A view: a child or reference table no operation but a read reaches, whose containment only its SQL states. */
	readonly view: boolean
	/**
	 * The containment links this table carries a column for, nearest first: a dimension table's container and
	 * the container's own chain; a child's parent and the parent's chain. Every predicate of a Ref covers all.
	 */
	readonly chain: readonly Container[]
	/** The relations this table's rows confer, each with its columns, its condition and its delegation bound. */
	readonly confers: readonly RelationSource[]
	/** The condition each action of the table holds a row under; an action without one is not narrowed. */
	readonly when: Readonly<Record<string, ConditionModel>>
	/** Relation → action → the condition the rows that relation reaches hold for that action under; ANDed onto its terms only. */
	readonly relationWhen: Readonly<Record<string, Readonly<Record<string, ConditionModel>>>>
	/** The ancestor nodes this table's rows reveal to a relation of its own dimension or of one it reads through. */
	readonly reveals: readonly RevealModel[]
	/** The secondary read paths: a dimension outside the chain, by the column that holds the row's node in it. */
	readonly readThrough: readonly SecondaryPath[]
	/** The ancestor nodes this table's rows reveal to a grant at their own node. */
	readonly memberReveals: readonly MemberRevealModel[]
	/** The access views of the relations whose reach a view's SQL decides. */
	readonly access: readonly AccessModel[]
	/** What the policy says of telling open pages of a change; `undefined` where it says nothing. */
	readonly live: LiveModel | undefined
}

/** `off`: nobody learns of a change of the table. */
export interface LiveModel {
	readonly off: boolean
	readonly ignore: NameSet
	readonly person: string | undefined
	/** The views asked who reads a changed row; each says so by its `principal` alone. */
	readonly readers: readonly ReaderView[]
	readonly published: { readonly when: ConditionModel | undefined; readonly columns: readonly string[] } | undefined
	readonly access: { readonly person: string; readonly when: ConditionModel | undefined; readonly columns: readonly string[] } | undefined
}

/** An access view asked the other way round, whom a row is for: `principal` reads the row whose key is `row` through `relation`. */
export interface ReaderView {
	readonly relation: string
	readonly view: string
	readonly row: string
	readonly principal: string
}

/** A relation's access view over this table: `T.<key> in (select V.<row> from V where <bindings>)`. */
export interface AccessModel {
	readonly relation: string
	/** The relation's dimension: a hold inside a node of it alone binds `member`. */
	readonly dimension: string
	readonly view: string
	readonly row: string
	readonly principal: string | undefined
	readonly member: string | undefined
}

/**
 * A read path to a dimension outside the chain: `column` holds a key of `table`, which owns `dimension` and lies in
 * `chain`. The column's foreign key covers every ancestor the two chains share, so the node lies in the row's own tenant.
 */
export interface SecondaryPath {
	readonly dimension: string
	readonly column: string
	readonly table: string
	readonly key: string
	readonly chain: readonly Container[]
	/**
	 * The nearest container whose own path this is: the row's `column` of it, its `table` and `key`. `column` above is
	 * then the container's column, and the path is read as `T.<via column> in (select C.<key> from C where …)`.
	 */
	readonly via: ContainerHop | undefined
	/** The actions a `Ref` held through the path holds on the table's rows (`writeThrough`); a `Within` reads through every path. */
	readonly writes: readonly string[]
}

/** The row's nearest containment column, and the table and key it names. */
export interface ContainerHop {
	readonly column: string
	readonly table: string
	readonly key: string
}

/**
 * A row of `table` that `relation` reaches reveals its node in `dimension`, held in `column`: the relation holds
 * `actions` at that node while `when` admits the row.
 */
export interface RevealModel {
	readonly relation: string
	readonly table: string
	/** The table's key, which the relation's nodes match unless the reveal is matched through `path`. */
	readonly key: string
	/**
	 * The secondary path whose node, or an ancestor of it, the relation's nodes match. A reveal matched through one holds
	 * a `Ref` of an action only where the path does (`writeThrough`).
	 */
	readonly path: SecondaryPath | undefined
	/** The bound on an insert's delegation through `path`: `undefined` when no handler inserts a row of the table. */
	readonly assign: { readonly self: boolean } | undefined
	readonly dimension: string
	readonly column: string
	readonly actions: readonly string[]
	readonly when: ConditionModel | undefined
}

/**
 * A row of `table`, a node of `source` (its own dimension, keyed by `key`), reveals its node in `dimension`, held in
 * `column`: a grant of one of `actions` at the row's node holds the action there too, for a `Within`'s reads, while
 * `when` admits the row. Only a grant at the node itself counts, never one at a container of it: an insert would
 * otherwise reveal the ancestor to the container's members at once.
 */
export interface MemberRevealModel {
	readonly source: string
	readonly table: string
	/** The column a grant's nodes match: the table's key, or `path`'s column. */
	readonly key: string
	/** The secondary path whose node a grant names; a `Ref` holds an action through it only where the path does. */
	readonly path: SecondaryPath | undefined
	/** The bound on an insert's pick of the node through `path`: `undefined` when no handler inserts a row of the table. */
	readonly assign: { readonly self: boolean } | undefined
	readonly dimension: string
	readonly column: string
	readonly actions: readonly string[]
	readonly when: ConditionModel | undefined
}

/** One relation's source table: what a relation term reads, and what a write of its rows is bounded by. */
export interface RelationSource {
	readonly relation: string
	readonly dimension: string
	readonly table: string
	/** The source's column that decides the principal: it holds it, or it references the row of `principalPath` that does. */
	readonly principal: string
	readonly principalPath: PrincipalPath | undefined
	readonly node: string
	readonly expires: string | undefined
	readonly when: ConditionModel | undefined
	/** `undefined` when the table has no insert action, so no handler writes a row of it. */
	readonly assign: { readonly maxDays: number | undefined; readonly self: boolean } | undefined
}

/** `S.<principal>` references `key` of `table`, whose `column` holds the principal the source row names. */
export interface PrincipalPath {
	readonly table: string
	readonly key: string
	readonly column: string
}

/** A child's `column` and `inherit`, when omitted, are derived from its parent while the tables are linked. */
type ParsedScope =
	| Exclude<ScopeModel, { readonly mode: 'child' }>
	| {
		readonly mode: 'child'
		readonly parent: string
		readonly key: string
		readonly column: string | undefined
		readonly inherit: readonly string[] | undefined
	}

type ParsedTable =
	& Omit<TableModel, 'chain' | 'scope' | 'confers' | 'when' | 'relationWhen' | 'reveals' | 'readThrough' | 'memberReveals' | 'access' | 'live'>
	& {
		readonly scope: ParsedScope
		readonly confersInput: unknown
		readonly whenInput: unknown
		readonly relationWhenInput: unknown
		readonly revealsInput: unknown
		readonly readThroughInput: unknown
		readonly writeThroughInput: unknown
		readonly memberRevealsInput: unknown
		readonly accessInput: unknown
		readonly liveInput: unknown
		/** The stamped columns the policy did not name: a written table's `version` and `created_by` (`conventional`). */
		readonly byConvention: NameSet
	}

let readModels: <DB, P>(tables: Tables<DB, P>) => TableModels
let hasModels: (value: object) => boolean = () => false

/** Every table's model by name; read it through `modelOf`, never by a plain property access. */
export type TableModels = Readonly<Record<string, TableModel>>

/** The validated policies of every table; carries the schema and the literal policy types to the store. */
export class Tables<DB, P> {
	readonly #models: TableModels
	readonly #types: { readonly db?: (db: DB) => DB; readonly policies?: (policies: P) => P } = {}

	constructor(models: TableModels) {
		this.#models = models
	}

	static {
		readModels = (tables) => tables.#models
		hasModels = (value) => #models in value
	}
}
Object.freeze(Tables.prototype)

export function tableModels<DB, P>(tables: Tables<DB, P>): TableModels {
	return readModels(tables)
}

/** Whether `value` is what `defineTables` returned, rather than another form of the same policies. */
export function isTables<DB, P, Other extends object>(value: Tables<DB, P> | Other): value is Tables<DB, P> {
	return hasModels(value)
}

export function modelOf(models: TableModels, table: string): TableModel | undefined {
	return ownEntry(models, table)
}

/**
 * Declares the access policy of every table, under the application's vocabulary:
 * `defineTables(vocabulary, columns)({ notes: { scope: …, actions: … }, … })`. `columns` is the generated column list,
 * which carries the schema's row types; a list without them makes the policies uncallable. The action and dimension
 * names are the vocabulary's, and each table's containment comes from it: a key defaults to `id`, a container column
 * to `<container>_id`, a child's column to `<parent dimension>_id`, and its inherited chain is its parent's.
 */
export function defineTables<const V extends TableVocabulary, C extends object>(vocabulary: V, columns: C): VocabularyTables<V, C>
export function defineTables<DB, P>(vocabularyInput: unknown, columns: unknown): (policies: P) => Tables<DB, P> {
	if (columns === undefined) {
		throw new PolicyError('defineTables takes the vocabulary and the generated column list: defineTables(vocabulary, columns)({ … })')
	}
	const vocabulary = parseVocabulary(vocabularyInput)
	return (policies) => new Tables(parseTables(columns, policies, vocabulary))
}

/** `defineTables(vocabulary, columns)` answers the policies' builder, or names the fix for an untyped column list. */
export type VocabularyTables<V, C> = [ColumnTypes<C>] extends [never]
	? Unavailable<'the column list carries no row types: import columns from the generated src/db/schema.generated.ts (fabrika db codegen)'>
	: DefineVocabularyPolicies<ColumnTypes<C>, V, ColumnViews<C>>

/**
 * The same policies read from values nobody type-checked: `src/db/tables.ts` and its vocabulary as the static reader
 * has them from a commit. Every shape `defineTables` refuses at runtime is refused here, through the same parse.
 */
export function readTables(columns: unknown, policies: unknown, vocabulary: unknown): Tables<unknown, unknown> {
	return new Tables(parseTables(columns, policies, parseVocabulary(vocabulary)))
}

/** Each dimension of the vocabulary, by name, with the dimension it lies in (`undefined` for a top-level one). */
type Containment = Readonly<Record<string, { readonly container: string | undefined }>>

/** What the parse reads of the vocabulary: its containment and its action names; its roles are the contract's. */
interface VocabularyModel {
	readonly dimensions: Containment
	readonly actions: NameSet
	/** Each relation of the vocabulary, by name, with the dimension its nodes are of. */
	readonly relations: Readonly<Record<string, string>>
}

/** A relation's name: it travels in a token's pseudo-scope `~rel:<name>`, so it is a plain word. */
const RELATION_NAME = /^[a-z][A-Za-z0-9]*$/

function parseVocabulary(input: unknown): VocabularyModel {
	const vocabulary = plainRecord(input, 'the vocabulary')
	const dimensions = plainRecord(ownEntry(vocabulary, 'dimensions'), 'the vocabulary dimensions')
	const names = ownKeys(dimensions)
	const containment: Record<string, { readonly container: string | undefined }> = {}
	for (let index = 0; index < names.length; index++) {
		const name = names[index] ?? ''
		const container = ownEntry(plainRecord(ownEntry(dimensions, name), `the vocabulary dimension ${name}`), 'in')
		if (container !== undefined && (typeof container !== 'string' || !hasOwn(dimensions, container))) {
			throw new PolicyError(`the vocabulary puts ${name} in ${String(container)}, which is not one of its dimensions`)
		}
		setOwn(containment, name, freeze({ container }))
	}
	for (let index = 0; index < names.length; index++) {
		const path = [names[index] ?? '']
		for (let above = ownEntry(containment, path[0] ?? '')?.container; above !== undefined; above = ownEntry(containment, above)?.container) {
			path[path.length] = above
			if (above === path[0] || path.length > names.length) {
				throw new PolicyError(`the vocabulary's containment is a cycle (${path.join(' → ')})`)
			}
		}
	}
	const actions = ownKeys(plainRecord(ownEntry(vocabulary, 'actions'), 'the vocabulary actions'))
	if (includes(actions, READ_ANY)) {
		throw new PolicyError(`the vocabulary may not declare the action '${READ_ANY}': a table's actions.read says '${READ_ANY}' for every action`)
	}
	const relationsInput = ownEntry(vocabulary, 'relations')
	const relations: Record<string, string> = {}
	if (relationsInput !== undefined) {
		const declared = plainRecord(relationsInput, 'the vocabulary relations')
		const relationNames = ownKeys(declared)
		for (let index = 0; index < relationNames.length; index++) {
			const relation = relationNames[index] ?? ''
			if (!RELATION_NAME.test(relation)) {
				throw new PolicyError(`the vocabulary relation ${relation}: a relation name must match ${RELATION_NAME.source}`)
			}
			const dimension = ownEntry(plainRecord(ownEntry(declared, relation), `the vocabulary relation ${relation}`), 'dimension')
			if (typeof dimension !== 'string' || !hasOwn(dimensions, dimension)) {
				throw new PolicyError(`the vocabulary relation ${relation} is of ${String(dimension)}, which is not one of its dimensions`)
			}
			setOwn(relations, relation, dimension)
		}
	}
	return freeze({ dimensions: freeze(containment), actions: nameSet(actions), relations: freeze(relations) })
}

const COLUMN_LIST_FIELDS = nameSet(['columns', 'foreignKeys', 'dates', 'timestamps', 'booleans', 'json', 'notNull', 'view'])
const FOREIGN_KEY_FIELDS = nameSet(['columns', 'table', 'references'])
const POLICY_FIELDS = nameSet([
	'scope',
	'actions',
	'insert',
	'update',
	'version',
	'createdBy',
	'columns',
	'queue',
	'files',
	'json',
	'confers',
	'when',
	'relationWhen',
	'reveals',
	'readThrough',
	'writeThrough',
	'memberReveals',
	'access',
	'live',
])
const LIVE_FIELDS = nameSet(['ignore', 'person', 'readers', 'published', 'access'])
const LIVE_ACCESS_FIELDS = nameSet(['person', 'when', 'columns'])
const PUBLISHED_FIELDS = nameSet(['when', 'columns'])
const REVEALS_FIELDS = nameSet(['to', 'actions', 'when', 'assign'])
const MEMBER_REVEALS_FIELDS = nameSet(['to', 'actions', 'when', 'assign'])
const REVEAL_ASSIGN_FIELDS = nameSet(['self'])
const CONFERS_FIELDS = nameSet(['principal', 'node', 'expires', 'when', 'assign'])
const ASSIGN_FIELDS = nameSet(['maxDays', 'self'])
/** A delegated row lasts at most ten years ahead: a bound, not a convenience. */
const MAX_ASSIGN_DAYS = 3650
const QUEUE_FIELDS = nameSet(['attempts', 'due', 'maxAttempts'])
const ACTION_FIELDS = nameSet(['read', 'insert', 'update', 'delete', 'appRead', 'appCount'])
const DIMENSION_FIELDS = nameSet(['dimension', 'key', 'in'])
const CONTAINER_FIELDS = nameSet(['dimension', 'column'])
const CHILD_FIELDS = nameSet(['child', 'key', 'column', 'inherit'])
const REFERENCE_FIELDS = nameSet(['reference'])
const APPLICATION_FIELDS = nameSet(['app', 'key'])
const COLUMN_FIELDS = nameSet(['read', 'write'])

/** Unknown keys are refused, not dropped: a misspelt `insrt` would otherwise leave the table without its column list. */
function onlyFields(record: Readonly<Record<string, unknown>>, allowed: NameSet, what: string): void {
	const keys = ownKeys(record)
	for (let index = 0; index < keys.length; index++) {
		const key = keys[index] ?? ''
		if (!inSet(allowed, key)) {
			throw new PolicyError(`${what}: ${key} is not a field here (allowed: ${namesOf(allowed).join(', ')})`)
		}
	}
}

function parseTables(columnsInput: unknown, policiesInput: unknown, vocabulary: VocabularyModel): TableModels {
	const columns = plainRecord(columnsInput, 'the column list')
	const policies = plainRecord(policiesInput, 'the table policies')
	const tables = ownKeys(columns)
	const policyTables = ownKeys(policies)
	for (let index = 0; index < policyTables.length; index++) {
		const table = policyTables[index] ?? ''
		if (!hasOwn(columns, table)) {
			throw new PolicyError(`${table}: no such table in the column list (tables: ${tables.join(', ')})`)
		}
	}
	const parsed: ParsedTable[] = []
	const views: Record<string, ViewColumns> = {}
	for (let index = 0; index < tables.length; index++) {
		const table = tables[index] ?? ''
		const policy = ownEntry(policies, table)
		const entry = ownEntry(columns, table)
		if (isViewEntry(table, entry)) {
			const names = parseList(ownEntry(plainRecord(entry, `${table}: the column list entry`), 'columns'), (name) => String(name))
			setOwn(views, table, freeze({ columns: nameSet(names ?? []), policy: policy !== undefined }))
		}
		// A view without a policy stays what it was before codegen read views: only ctx.sql reads it.
		if (policy === undefined && isViewEntry(table, entry)) {
			continue
		}
		if (policy === undefined) {
			throw new PolicyError(`${table}: every table needs a policy in tables.ts`)
		}
		parsed[parsed.length] = parseTable(table, entry, policy, vocabulary)
	}
	return linkTables(parsed, vocabulary, views)
}

/** Whether a column list entry marks a view: its `view` is `true`, or absent for a table. */
function isViewEntry(table: string, entry: unknown): boolean {
	const view = ownEntry(plainRecord(entry, `${table}: the column list entry`), 'view')
	if (view !== undefined && view !== true) {
		throw new PolicyError(`${table}: the column list entry's view is true or absent`)
	}
	return view === true
}

/** The version column of a written table whose policy names none, when the table has it. */
const VERSION_COLUMN = 'version'
/** The `createdBy` column of a written table whose policy names none, when the table has it. */
const CREATED_BY_COLUMN = 'created_by'

/** How a policy names its columns: one it states must exist, and so must one a convention derives for it. */
interface ColumnReader {
	readonly column: (name: unknown, field: string) => string
	readonly columnsOf: (value: unknown, field: string) => string[]
	/** `name` is what `field` defaults to, for `reason`; when the table has no such column, the policy states `fix`. */
	readonly derived: (name: string, field: string, reason: string, fix: string) => string
}

function parseTable(table: string, columnList: unknown, policyInput: unknown, vocabulary: VocabularyModel): ParsedTable {
	if (!isPlainIdentifier(table)) {
		throw new PolicyError(`${table}: a table name must match ^[a-z_][a-z0-9_]*$`)
	}
	const policy = plainRecord(policyInput, `${table}: the policy`)
	onlyFields(policy, POLICY_FIELDS, `${table}: the policy`)
	const entry = plainRecord(columnList, `${table}: the column list entry`)
	onlyFields(entry, COLUMN_LIST_FIELDS, `${table}: the column list entry`)
	const columnNames = parseList(ownEntry(entry, 'columns'), (name) => {
		if (!isPlainIdentifier(name)) {
			throw new PolicyError(`${table}.${String(name)}: a column name must match ^[a-z_][a-z0-9_]*$`)
		}
		return name
	})
	if (columnNames === undefined) {
		throw new PolicyError(`${table}: the column list takes a plain array of column names`)
	}
	const columns = nameSet(columnNames)
	const column = (name: unknown, field: string): string => {
		if (!inSet(columns, name)) {
			throw new PolicyError(`${table}: ${field} names ${String(name)}, which is not a column (columns: ${columnNames.join(', ')})`)
		}
		return name
	}
	const columnsOf = (value: unknown, field: string): string[] => {
		if (value === undefined) {
			return []
		}
		const names = parseList(value, (name) => column(name, field))
		if (names === undefined) {
			throw new PolicyError(`${table}: ${field} takes a plain array of column names`)
		}
		return names
	}
	const derived = (name: string, field: string, reason: string, fix: string): string => {
		if (!inSet(columns, name)) {
			throw new PolicyError(
				`${table}: ${field} defaults to ${name} (${reason}), which is not a column; state ${fix} (columns: ${columnNames.join(', ')})`,
			)
		}
		return name
	}
	const scopeInput = plainRecord(ownEntry(policy, 'scope'), `${table}: scope`)
	const foreignKeys = parseForeignKeys(table, ownEntry(entry, 'foreignKeys'), column)
	const scope = parseScope(table, scopeInput, { column, columnsOf, derived }, vocabulary.dimensions)
	const view = isViewEntry(table, entry)
	if (view && scope.mode !== 'child' && scope.mode !== 'reference') {
		throw new PolicyError(
			`${table}: a view is read-only, so it takes a child scope, { child, key?, column?, inherit? }, or { reference }; ${
				scope.mode === 'app' ? 'an application' : 'a dimension'
			} table's rows are written`,
		)
	}
	const action = (value: unknown, field: string): string => {
		const name = nonEmpty(table, value, field)
		if (!inSet(vocabulary.actions, name)) {
			throw new PolicyError(
				`${table}: ${field} names ${name}, which is not an action of the vocabulary (actions: ${namesOf(vocabulary.actions).join(', ')})`,
			)
		}
		return name
	}
	const actions = parseActions(table, scopeInput, ownEntry(policy, 'actions'), action)
	const insert = nameSet(columnsOf(ownEntry(policy, 'insert'), 'insert'))
	const update = nameSet(columnsOf(ownEntry(policy, 'update'), 'update'))
	const writable = !view && (scope.mode === 'dimension' || scope.mode === 'child' || scope.mode === 'app')
	// A written table's column named by the convention is stamped unless the policy names another (`NormalizedPolicies`).
	const conventional = (name: string): string | undefined => (writable && inSet(columns, name) ? name : undefined)
	const versionInput = ownEntry(policy, 'version')
	const createdByInput = ownEntry(policy, 'createdBy')
	const version = versionInput === undefined ? conventional(VERSION_COLUMN) : column(versionInput, 'version')
	const createdBy = createdByInput === undefined ? conventional(CREATED_BY_COLUMN) : column(createdByInput, 'createdBy')
	const unnamed: string[] = []
	if (versionInput === undefined && version !== undefined) {
		unnamed[unnamed.length] = version
	}
	if (createdByInput === undefined && createdBy !== undefined) {
		unnamed[unnamed.length] = createdBy
	}
	const byConvention = nameSet(unnamed)
	const restricted: string[] = []
	const columnReads: Record<string, readonly string[]> = {}
	const columnWrites: Record<string, readonly string[]> = {}
	const columnsInput = ownEntry(policy, 'columns')
	const columnPolicies = columnsInput === undefined ? freeze({}) : plainRecord(columnsInput, `${table}: columns`)
	const declared = ownKeys(columnPolicies)
	for (let index = 0; index < declared.length; index++) {
		const name = column(declared[index], 'columns')
		const columnPolicy = plainRecord(ownEntry(columnPolicies, name), `${table}: columns.${name}`)
		onlyFields(columnPolicy, COLUMN_FIELDS, `${table}: columns.${name}`)
		const readInput = ownEntry(columnPolicy, 'read')
		const writeInput = ownEntry(columnPolicy, 'write')
		if (readInput === undefined && writeInput === undefined) {
			throw new PolicyError(`${table}: columns.${name} declares no action; it takes read, write or both`)
		}
		if (readInput !== undefined) {
			const reads = isArray(readInput)
				? distinctActions(table, readInput, `columns.${name}.read`, action)
				: freeze([action(readInput, `columns.${name}.read`)])
			setOwn(columnReads, name, reads)
			// Hidden from a table read action its list leaves out; `'any'` names none, so it hides it from every one.
			if (actions.read.length === 0 || !everyIncluded(actions.read, reads)) {
				restricted[restricted.length] = name
			}
		}
		if (writeInput !== undefined && view) {
			throw new PolicyError(viewWrite(table))
		}
		if (writeInput !== undefined) {
			const writes = isArray(writeInput)
				? distinctActions(table, writeInput, `columns.${name}.write`, action)
				: freeze([action(writeInput, `columns.${name}.write`)])
			setOwn(columnWrites, name, columnWrite(table, name, writes, actions, update))
		}
	}
	const hidden = nameSet(restricted)

	// Every capability reads the key and the version: a page is ordered by the key, and a write answers both.
	if ((scope.mode === 'dimension' || scope.mode === 'child' || scope.mode === 'app') && hasOwn(columnPolicies, scope.key)) {
		throw new PolicyError(`${table}: the key ${scope.key} takes no action of its own`)
	}
	if (version !== undefined && hasOwn(columnPolicies, version)) {
		throw new PolicyError(`${table}: the version ${version} takes no action of its own${conventionOf(byConvention, version, 'version') ?? ''}`)
	}
	const queueInput = ownEntry(policy, 'queue')
	const filesInput = ownEntry(policy, 'files')
	// On a view, an empty insert or update list is refused too: it states a write the view never takes.
	if (view && (hasOwn(policy, 'insert') || hasOwn(policy, 'update'))) {
		throw new PolicyError(viewWrite(table))
	}
	if (
		!writable
		&& (namesOf(insert).length > 0 || namesOf(update).length > 0 || version !== undefined || createdBy !== undefined
			|| ownKeys(columnWrites).length > 0 || queueInput !== undefined || filesInput !== undefined
			|| actions.insert.length > 0 || actions.update.length > 0 || actions.delete.length > 0)
	) {
		throw new PolicyError(view ? viewWrite(table) : `${table}: a ${scope.mode} table is never written by a handler`)
	}
	const dates = parseColumnSet(table, ownEntry(entry, 'dates'), column, 'dates')
	const timestamps = parseColumnSet(table, ownEntry(entry, 'timestamps'), column, 'timestamps')
	const booleans = parseColumnSet(table, ownEntry(entry, 'booleans'), column, 'booleans')
	const json = parseColumnSet(table, ownEntry(entry, 'json'), column, 'json')
	const jsonPolicy = ownEntry(policy, 'json')
	const jsonSchemas = jsonPolicy === undefined ? freeze({}) : parseJsonSchemas(table, jsonPolicy, column, json)
	const notNull = parseColumnSet(table, ownEntry(entry, 'notNull'), column, 'notNull')
	const queue = queueInput === undefined
		? undefined
		: parseQueue(table, queueInput, column, { columns, timestamps, version, actions, update, columnWrites })
	const files = filesInput === undefined ? freeze({}) : parseFileColumns(table, filesInput, column, { scope, version, createdBy, queue })
	const visible: string[] = []
	for (let index = 0; index < columnNames.length; index++) {
		const name = columnNames[index] ?? ''
		if (!inSet(hidden, name)) {
			visible[visible.length] = name
		}
	}
	return {
		name: table,
		scope,
		actions,
		columns,
		visible: freeze(visible),
		insert,
		update,
		version,
		createdBy,
		queue,
		files,
		columnReads: freeze(columnReads),
		columnWrites: freeze(columnWrites),
		dates,
		timestamps,
		booleans,
		json,
		jsonSchemas,
		notNull,
		foreignKeys,
		view,
		confersInput: ownEntry(policy, 'confers'),
		whenInput: ownEntry(policy, 'when'),
		relationWhenInput: ownEntry(policy, 'relationWhen'),
		revealsInput: ownEntry(policy, 'reveals'),
		readThroughInput: ownEntry(policy, 'readThrough'),
		writeThroughInput: ownEntry(policy, 'writeThrough'),
		memberRevealsInput: ownEntry(policy, 'memberReveals'),
		accessInput: ownEntry(policy, 'access'),
		liveInput: ownEntry(policy, 'live'),
		byConvention,
	}
}

/**
 * The file columns: each names a column that holds data, never one the layer stamps (the key, the version, the
 * creator, a queue's), with a file kind's name. The kind is the contract's, which the contract's build checks.
 */
function parseFileColumns(
	table: string,
	input: unknown,
	column: (name: unknown, field: string) => string,
	stamped: {
		readonly scope: ParsedScope
		readonly version: string | undefined
		readonly createdBy: string | undefined
		readonly queue: QueueModel | undefined
	},
): Readonly<Record<string, string>> {
	const files = plainRecord(input, `${table}: files`)
	const names = ownKeys(files)
	if (names.length === 0) {
		throw new PolicyError(`${table}: files declares no column; remove it or name a column and its file kind`)
	}
	const scope = stamped.scope
	const layerColumns: string[] = []
	if (scope.mode === 'dimension' || scope.mode === 'child' || scope.mode === 'app') {
		layerColumns[layerColumns.length] = scope.key
	}
	if (scope.mode === 'dimension' && scope.container !== undefined) {
		layerColumns[layerColumns.length] = scope.container.column
	}
	if (scope.mode === 'child' && scope.column !== undefined) {
		layerColumns[layerColumns.length] = scope.column
	}
	for (const name of [stamped.version, stamped.createdBy, stamped.queue?.attempts, stamped.queue?.due]) {
		if (name !== undefined) {
			layerColumns[layerColumns.length] = name
		}
	}
	const parsed: Record<string, string> = {}
	for (let index = 0; index < names.length; index++) {
		const name = column(names[index], 'files')
		if (includes(layerColumns, name)) {
			throw new PolicyError(`${table}: files names ${name}, which the layer writes itself; a file column holds a file reference`)
		}
		const kind = ownEntry(files, name)
		if (typeof kind !== 'string' || !isPlainIdentifier(kind)) {
			throw new PolicyError(`${table}: files.${name} names no file kind (allowed: the name of a c.files({ … }) kind of the contract)`)
		}
		setOwn(parsed, name, kind)
	}
	return freeze(parsed)
}

/**
 * The schemas of `json`: each names a JSON column of the column list, with a zod schema whose output is JSON, which
 * `z.toJSONSchema` can describe. A `Date`, a `bigint`, a `Map`, a transform or `z.custom()` is refused: the layer
 * stores the output and parses it again on read, so it must be a JSON value the schema accepts.
 */
function parseJsonSchemas(
	table: string,
	input: unknown,
	column: (name: unknown, field: string) => string,
	jsonColumns: NameSet,
): Readonly<Record<string, JsonSchema>> {
	const schemas = plainRecord(input, `${table}: json`)
	const names = ownKeys(schemas)
	if (names.length === 0) {
		throw new PolicyError(`${table}: json declares no column; remove it or name a JSON column and its zod schema`)
	}
	const parsed: Record<string, JsonSchema> = {}
	for (let index = 0; index < names.length; index++) {
		const name = column(names[index], 'json')
		if (!inSet(jsonColumns, name)) {
			const listed = namesOf(jsonColumns).join(', ') || 'none'
			throw new PolicyError(`${table}: json names ${name}, which is not a JSON column (jsonb, or JSONB on SQLite; JSON columns: ${listed})`)
		}
		const schema = ownEntry(schemas, name)
		if (!(schema instanceof z.core.$ZodType)) {
			throw new PolicyError(`${table}: json.${name} is not a zod schema (import z from 'zod/v4')`)
		}
		try {
			z.toJSONSchema(schema, { io: 'output' })
		} catch (error) {
			const reason = error instanceof Error ? error.message : 'it cannot be described'
			throw new PolicyError(`${table}: json.${name}'s schema answers a value that is not JSON (${reason})`)
		}
		setOwn(parsed, name, schema)
	}
	return freeze(parsed)
}

/**
 * A column's own write actions. A table update action may be one of them: it then writes the column beside its update
 * list. Naming exactly the table's update actions says what `update` says, so that form is refused.
 */
function columnWrite(table: string, name: string, writes: readonly string[], actions: ActionModel, update: NameSet): readonly string[] {
	if (inSet(update, name)) {
		throw new PolicyError(
			`${table}: ${name} is in update, which the table's update action writes, and declares its own write action ${
				writes.join(', ')
			}; remove it from update`,
		)
	}
	if (everyIncluded(writes, actions.update) && everyIncluded(actions.update, writes)) {
		throw new PolicyError(
			`${table}: columns.${name}.write names ${writes.join(', ')}, the table's update action; list ${name} in update instead`,
		)
	}
	return writes
}

/**
 * The queue's columns are written by the layer only: a claim counts `attempts` and moves `due`, `done: true` clears
 * `due`, and `requeue` sets both. An insert may set `due` (a reminder's time); nothing else names either.
 */
function parseQueue(
	table: string,
	input: unknown,
	column: (name: unknown, field: string) => string,
	policy: {
		readonly columns: NameSet
		readonly timestamps: NameSet
		readonly version: string | undefined
		readonly actions: ActionModel
		readonly update: NameSet
		readonly columnWrites: Readonly<Record<string, readonly string[]>>
	},
): QueueModel {
	const queue = plainRecord(input, `${table}: queue`)
	onlyFields(queue, QUEUE_FIELDS, `${table}: queue`)
	const attempts = column(ownEntry(queue, 'attempts'), 'queue.attempts')
	const due = column(ownEntry(queue, 'due'), 'queue.due')
	if (attempts === due) {
		throw new PolicyError(`${table}: queue.attempts and queue.due name one column, ${due}; they need two`)
	}
	if (!inSet(policy.timestamps, due)) {
		throw new PolicyError(`${table}: queue.due names ${due}, which is not a timestamp column; a claim moves it by the backoff`)
	}
	const maxInput = ownEntry(queue, 'maxAttempts')
	if (maxInput !== undefined && (typeof maxInput !== 'number' || !isSafeInteger(maxInput) || maxInput < 1)) {
		throw new PolicyError(`${table}: queue.maxAttempts must be a positive integer`)
	}
	if (policy.version === undefined) {
		throw new PolicyError(`${table}: a queue table needs a version column; a claimed row is finished with expectVersion`)
	}
	if (policy.actions.update.length === 0) {
		throw new PolicyError(`${table}: a queue table needs an update action; claim and requeue need it`)
	}
	// A claimed row answers its new version as `version` and its capability as `ref`, beside its columns.
	if (inSet(policy.columns, 'ref') || (inSet(policy.columns, 'version') && policy.version !== 'version')) {
		throw new PolicyError(`${table}: a queue table has no column named ref, nor version unless it is the version column; a claimed row carries both`)
	}
	const owned: readonly (readonly [string, string])[] = [[attempts, 'queue.attempts'], [due, 'queue.due']]
	for (let index = 0; index < owned.length; index++) {
		const [name, field] = owned[index] ?? ['', '']
		if (inSet(policy.update, name) || hasOwn(policy.columnWrites, name)) {
			throw new PolicyError(`${table}: ${name} is ${field}, which the layer writes; remove it from update and its write action`)
		}
	}
	return freeze({ attempts, due, maxAttempts: maxInput === undefined ? DEFAULT_MAX_ATTEMPTS : maxInput })
}

/**
 * The column list's `date` (`dates`), timestamp (`timestamps`), boolean (`booleans`), JSON (`json`) or NOT NULL
 * (`notNull`) columns, each one of the table's.
 */
function parseColumnSet(table: string, input: unknown, column: (name: unknown, field: string) => string, field: string): NameSet {
	if (input === undefined) {
		return nameSet([])
	}
	const names = parseList(input, (name) => column(name, field))
	if (names === undefined) {
		throw new PolicyError(`${table}: the column list entry takes ${field}, a plain array of column names`)
	}
	return nameSet(names)
}

/**
 * The columns a capability of `action` updates in `model`: the update list for a table update action, and every
 * column that lists it among its own write actions; none for an action that writes nothing here.
 */
export function updatableBy(model: Pick<TableModel, 'actions' | 'update' | 'columnWrites'>, action: string): NameSet {
	const owned = columnsWrittenBy(model, action)
	if (!includes(model.actions.update, action)) {
		return nameSet(owned)
	}
	if (owned.length === 0) {
		return model.update
	}
	const listed = namesOf(model.update)
	const columns: string[] = []
	for (let index = 0; index < listed.length; index++) {
		columns[columns.length] = listed[index] ?? ''
	}
	for (let index = 0; index < owned.length; index++) {
		columns[columns.length] = owned[index] ?? ''
	}
	return nameSet(columns)
}

/** The columns that list `action` among their own write actions. */
function columnsWrittenBy(model: Pick<TableModel, 'columnWrites'>, action: string): readonly string[] {
	const names = ownKeys(model.columnWrites)
	const columns: string[] = []
	for (let index = 0; index < names.length; index++) {
		const name = names[index] ?? ''
		if (includes(ownEntry(model.columnWrites, name) ?? [], action)) {
			columns[columns.length] = name
		}
	}
	return columns
}

/**
 * The columns any of `actions` updates in `model`, as one role holding them: the union of `updatableBy` over them.
 * One action's set is `updatableBy`'s own.
 */
export function updatableByAny(model: TableModel, actions: readonly string[]): NameSet {
	if (actions.length === 1) {
		return updatableBy(model, actions[0] ?? '')
	}
	const columns: string[] = []
	for (let index = 0; index < actions.length; index++) {
		const names = namesOf(updatableBy(model, actions[index] ?? ''))
		for (let position = 0; position < names.length; position++) {
			columns[columns.length] = names[position] ?? ''
		}
	}
	return nameSet(columns)
}

/** Whether the table names `action`: one of its table actions, or a column's own write action. */
export function namesAction(model: TableModel, action: string): boolean {
	const { read, insert, update, delete: remove } = model.actions
	if (includes(read, action) || includes(insert, action) || includes(update, action) || includes(remove, action)) {
		return true
	}
	return columnsWrittenBy(model, action).length > 0
}

/**
 * The columns a capability of `action` reads: every one that declares no read action of its own, or one whose own
 * read actions include this one. A capability reads its own row, so a write `Ref` sees the columns of its action and none of another's.
 */
export function visibleFor(model: TableModel, action: string): readonly string[] {
	return visibleThrough(model, soleReach(action))
}

/**
 * The actions whose reach one read answers: an `app` capability's held actions that admit the operation, each row
 * passing where one of them admits it (`conditionedAny`), and whether their `when` narrows the rows (`narrowed`), which
 * it does not in a table read with `'any'`.
 */
export interface ReadReach {
	readonly actions: readonly string[]
	readonly narrowed: boolean
}

/** The reach of a capability of one action, whose own condition narrows its rows. */
export function soleReach(action: string): ReadReach {
	return freeze({ actions: freeze([action]), narrowed: true })
}

/**
 * Whether every row a read of `reach` answers is a row `action` reads alone: it is one of the reaching actions, and either
 * no `when` of its own narrows it or it alone reaches the rows. A column of its own is shown only then, so several held
 * actions never put one action's column on another action's rows.
 */
export function readsAsAction(model: TableModel, action: string, reach: ReadReach): boolean {
	if (!includes(reach.actions, action)) {
		return false
	}
	return !reach.narrowed || reach.actions.length === 1 || !hasOwn(model.when, action)
}

/**
 * The columns a read of `reach` answers, the union of what each reaching action reads alone: every one that declares no
 * read action of its own, and one that does where that action reads every answered row (`readsAsAction`).
 */
export function visibleThrough(model: TableModel, reach: ReadReach): readonly string[] {
	const columns = namesOf(model.columns)
	const visible: string[] = []
	for (let index = 0; index < columns.length; index++) {
		const name = columns[index] ?? ''
		const declared = hasOwn(model.columnReads, name) ? model.columnReads[name] : undefined
		if (declared === undefined || readsAsOneOf(model, declared, reach)) {
			visible[visible.length] = name
		}
	}
	return freeze(visible)
}

/** Whether one of a column's own read actions reads every row a read of `reach` answers (`readsAsAction`). */
export function readsAsOneOf(model: TableModel, actions: readonly string[], reach: ReadReach): boolean {
	for (let index = 0; index < actions.length; index++) {
		if (readsAsAction(model, actions[index] ?? '', reach)) {
			return true
		}
	}
	return false
}

/** Whether every one of `actions` is in `list`. */
function everyIncluded(actions: readonly string[], list: readonly string[]): boolean {
	for (let index = 0; index < actions.length; index++) {
		if (!includes(list, actions[index] ?? '')) {
			return false
		}
	}
	return true
}

/** Every action that updates a column of `model`: its update action and each column's own write action. */
export function updateActions(model: TableModel): readonly string[] {
	const actions: string[] = []
	for (let index = 0; index < model.actions.update.length; index++) {
		actions[actions.length] = model.actions.update[index] ?? ''
	}
	const names = ownKeys(model.columnWrites)
	for (let index = 0; index < names.length; index++) {
		const writes = ownEntry(model.columnWrites, names[index] ?? '') ?? []
		for (let position = 0; position < writes.length; position++) {
			const write = writes[position] ?? ''
			if (!includes(actions, write)) {
				actions[actions.length] = write
			}
		}
	}
	return actions
}

/** The table's foreign keys, each column one of its own; the referenced side is checked once every table is parsed. */
function parseForeignKeys(table: string, input: unknown, column: (name: unknown, field: string) => string): readonly ForeignKey[] {
	const keys = parseList(input, (item) => {
		const key = plainRecord(item, `${table}: a foreign key`)
		onlyFields(key, FOREIGN_KEY_FIELDS, `${table}: a foreign key`)
		const columns = parseList(ownEntry(key, 'columns'), (name) => column(name, 'a foreign key'))
		const references = parseList(ownEntry(key, 'references'), (name) => nonEmpty(table, name, 'a foreign key reference'))
		if (columns === undefined || references === undefined || columns.length === 0 || columns.length !== references.length) {
			throw new PolicyError(`${table}: a foreign key takes columns and references, two plain arrays of one length`)
		}
		return freeze({ columns: freeze(columns), table: nonEmpty(table, ownEntry(key, 'table'), 'a foreign key table'), references: freeze(references) })
	})
	if (keys === undefined) {
		throw new PolicyError(`${table}: the column list entry takes foreignKeys, a plain array`)
	}
	return freeze(keys)
}

function parseScope(table: string, scope: Readonly<Record<string, unknown>>, columns: ColumnReader, containment: Containment): ParsedScope {
	const what = `${table}: scope`
	const key = (): string => {
		const stated = ownEntry(scope, 'key')
		return stated === undefined ? columns.derived('id', 'scope.key', 'the key convention', 'scope.key') : columns.column(stated, 'scope.key')
	}
	if (hasOwn(scope, 'dimension')) {
		onlyFields(scope, DIMENSION_FIELDS, what)
		const dimension = nonEmpty(table, ownEntry(scope, 'dimension'), 'scope.dimension')
		const definition = ownEntry(containment, dimension)
		if (definition === undefined) {
			throw new PolicyError(
				`${table}: scope.dimension names ${dimension}, which is not a dimension of the vocabulary (dimensions: ${ownKeys(containment).join(', ')})`,
			)
		}
		const container = parseContainer(table, dimension, definition.container, ownEntry(scope, 'in'), columns)
		return freeze({ mode: 'dimension', dimension, key: key(), container })
	}
	if (hasOwn(scope, 'child')) {
		onlyFields(scope, CHILD_FIELDS, what)
		const column = ownEntry(scope, 'column')
		const inherit = ownEntry(scope, 'inherit')
		return freeze({
			mode: 'child',
			parent: nonEmpty(table, ownEntry(scope, 'child'), 'scope.child'),
			key: key(),
			column: column === undefined ? undefined : columns.column(column, 'scope.column'),
			inherit: inherit === undefined ? undefined : freeze(columns.columnsOf(inherit, 'scope.inherit')),
		})
	}
	if (hasOwn(scope, 'reference')) {
		onlyFields(scope, REFERENCE_FIELDS, what)
		return freeze({ mode: 'reference', reason: nonEmpty(table, ownEntry(scope, 'reference'), 'scope.reference') })
	}
	if (hasOwn(scope, 'inbox')) {
		throw new PolicyError(
			`${table}: the inbox scope was removed; declare an application table, scope: { app: '<why>' }, that a public procedure inserts into`,
		)
	}
	if (hasOwn(scope, 'app')) {
		onlyFields(scope, APPLICATION_FIELDS, what)
		return freeze({ mode: 'app', reason: nonEmpty(table, ownEntry(scope, 'app'), 'scope.app'), key: key() })
	}
	throw new PolicyError(
		`${what} takes one mode: { dimension, key?, in? }, { child, key?, column?, inherit? }, { app, key? } or { reference }`,
	)
}

/**
 * A dimension table's container is the one the vocabulary puts its dimension in, never one the policy chooses. Its
 * column is `<container>_id`, or the one `scope.in.column` names off that convention.
 */
function parseContainer(
	table: string,
	dimension: string,
	container: string | undefined,
	input: unknown,
	columns: ColumnReader,
): Container | undefined {
	if (container === undefined) {
		if (input !== undefined) {
			throw new PolicyError(`${table}: the vocabulary puts ${dimension} in no container, so scope.in is not a field here`)
		}
		return undefined
	}
	if (input === undefined) {
		const column = columns.derived(`${container}_id`, 'scope.in.column', `the vocabulary puts ${dimension} in ${container}`, 'scope.in: { column }')
		return freeze({ dimension: container, column })
	}
	const stated = plainRecord(input, `${table}: scope.in`)
	onlyFields(stated, CONTAINER_FIELDS, `${table}: scope.in`)
	const statedDimension = ownEntry(stated, 'dimension')
	if (statedDimension !== undefined && statedDimension !== container) {
		throw new PolicyError(`${table}: the vocabulary puts ${dimension} in ${container}, not in ${String(statedDimension)}`)
	}
	return freeze({ dimension: container, column: columns.column(ownEntry(stated, 'column'), 'scope.in.column') })
}

function viewWrite(table: string): string {
	return `${table}: a view is never written by a handler, so its policy takes only actions.read, appRead, appCount and column read actions`
}

function parseActions(
	table: string,
	scope: Readonly<Record<string, unknown>>,
	actionsInput: unknown,
	action: (value: unknown, field: string) => string,
): ActionModel {
	if (actionsInput === undefined) {
		throw new PolicyError(`${table}: the policy needs actions`)
	}
	const actions = plainRecord(actionsInput, `${table}: actions`)
	onlyFields(actions, ACTION_FIELDS, `${table}: actions`)
	const operation = (field: 'read' | 'insert' | 'update' | 'delete'): readonly string[] => {
		const value = ownEntry(actions, field)
		if (value === undefined && field !== 'read') {
			return freeze([])
		}
		if (!isArray(value)) {
			return freeze([action(value, `actions.${field}`)])
		}
		return distinctActions(table, value, `actions.${field}`, action)
	}
	const readAny = ownEntry(actions, 'read') === READ_ANY
	if (readAny && !hasOwn(scope, 'app')) {
		throw new PolicyError(
			`${table}: actions.read 'any' is for an application table; a dimension, child or reference table names its read actions`,
		)
	}
	const read = readAny ? freeze([]) : operation('read')
	const records = hasOwn(scope, 'dimension') || hasOwn(scope, 'child')
	const kind = hasOwn(scope, 'app') ? 'an application table' : 'a reference table'
	const reach = (field: 'appRead' | 'appCount'): readonly string[] => {
		const input = ownEntry(actions, field)
		if (input === undefined) {
			return freeze([])
		}
		if (!records) {
			throw new PolicyError(`${table}: actions.${field} is for a dimension or child table; ${kind} takes none`)
		}
		if (!isArray(input)) {
			throw new PolicyError(`${table}: actions.${field} takes a plain array of actions`)
		}
		const names = distinctActions(table, input, `actions.${field}`, action)
		for (let index = 0; index < names.length; index++) {
			const name = names[index] ?? ''
			if (includes(read, name)) {
				throw new PolicyError(`${table}: actions.${field} names ${name}, its read action, which reads every row app-wide already`)
			}
		}
		return names
	}
	const appRead = reach('appRead')
	const appCount = reach('appCount')
	for (let index = 0; index < appCount.length; index++) {
		const name = appCount[index] ?? ''
		if (includes(appRead, name)) {
			throw new PolicyError(`${table}: actions.appRead and actions.appCount both name ${name}`)
		}
	}
	return freeze({ read, readAny, insert: operation('insert'), update: operation('update'), delete: operation('delete'), appRead, appCount })
}

/** A plain array of distinct actions of the vocabulary, at least one. */
function distinctActions(table: string, input: unknown, field: string, action: (value: unknown, field: string) => string): readonly string[] {
	const names = parseList(input, (value) => action(value, field))
	if (names === undefined) {
		throw new PolicyError(`${table}: ${field} takes an action or a plain array of actions`)
	}
	if (names.length === 0) {
		throw new PolicyError(`${table}: ${field} lists no action; leave it out`)
	}
	for (let index = 0; index < names.length; index++) {
		for (let earlier = 0; earlier < index; earlier++) {
			if (names[earlier] === names[index]) {
				throw new PolicyError(`${table}: ${field} names ${names[index]} twice`)
			}
		}
	}
	return freeze(names)
}

function nonEmpty(table: string, value: unknown, field: string): string {
	if (typeof value !== 'string' || value.length === 0) {
		throw new PolicyError(`${table}: ${field} must be a non-empty string`)
	}
	return value
}

interface Stamp {
	readonly column: string
	readonly role: string
	/** An insert may set it: a queue row's first due time. */
	readonly insertable?: true
	/** Why a column the policy may not have named is stamped: its name is the convention's. */
	readonly convention?: string
}

/** The columns the layer writes itself: the key, every containment link, the version and the creator. */
function stampsOf(table: ParsedTable, chain: readonly Container[]): readonly Stamp[] {
	const stamps: Stamp[] = []
	if (table.scope.mode === 'dimension' || table.scope.mode === 'child' || table.scope.mode === 'app') {
		stamps[stamps.length] = { column: table.scope.key, role: 'the key' }
	}
	for (let index = 0; index < chain.length; index++) {
		const link = chain[index]
		if (link !== undefined) {
			stamps[stamps.length] = { column: link.column, role: `the ${link.dimension} containment column` }
		}
	}
	if (table.version !== undefined) {
		stamps[stamps.length] = { column: table.version, role: 'the version', convention: conventionOf(table.byConvention, table.version, 'version') }
	}
	if (table.createdBy !== undefined) {
		stamps[stamps.length] = { column: table.createdBy, role: 'createdBy', convention: conventionOf(table.byConvention, table.createdBy, 'createdBy') }
	}
	if (table.queue !== undefined) {
		stamps[stamps.length] = { column: table.queue.attempts, role: 'queue.attempts' }
		stamps[stamps.length] = { column: table.queue.due, role: 'queue.due', insertable: true }
	}
	return stamps
}

/** Why a column the policy did not name is stamped, or nothing when the policy named it. */
function conventionOf(byConvention: NameSet, column: string, field: string): string | undefined {
	return inSet(byConvention, column) ? ` (a written table's column named ${column} is its ${field} unless the policy names another)` : undefined
}

/**
 * Each stamped column holds one role and is never written by a handler. A shared column would let one stamp
 * overwrite another: `createdBy` on the key inserts the principal as the id, `version` on a container column
 * moves the row on every update.
 */
function checkStamps(table: ParsedTable, chain: readonly Container[]): void {
	const stamps = stampsOf(table, chain)
	for (let index = 0; index < stamps.length; index++) {
		const stamp = stamps[index]
		if (stamp === undefined) {
			continue
		}
		// Nothing writes a view, so its key may be its parent column; a predicate still compares each.
		if (table.view) {
			if (inSet(table.json, stamp.column)) {
				throw new PolicyError(`${table.name}: ${stamp.column} is a JSON column, which no predicate compares as ${stamp.role}; give it a scalar type`)
			}
			continue
		}
		for (let other = 0; other < index; other++) {
			const earlier = stamps[other]
			if (earlier !== undefined && earlier.column === stamp.column) {
				throw new PolicyError(
					`${table.name}: ${stamp.column} is both ${earlier.role} and ${stamp.role}; the layer stamps each, so they need distinct columns`,
				)
			}
		}
		if ((stamp.insertable !== true && inSet(table.insert, stamp.column)) || inSet(table.update, stamp.column)) {
			throw new PolicyError(`${table.name}: ${stamp.column} is stamped by the layer; remove it from insert and update${stamp.convention ?? ''}`)
		}
		if (hasOwn(table.columnWrites, stamp.column)) {
			throw new PolicyError(`${table.name}: ${stamp.column} is stamped by the layer; it takes no write action of its own${stamp.convention ?? ''}`)
		}
		if (inSet(table.json, stamp.column)) {
			throw new PolicyError(`${table.name}: ${stamp.column} is a JSON column, which the layer cannot stamp as ${stamp.role}; give it a scalar type`)
		}
	}
}

function prepend(first: Container, rest: readonly Container[]): readonly Container[] {
	const chain: Container[] = [first]
	for (let index = 0; index < rest.length; index++) {
		const link = rest[index]
		if (link !== undefined) {
			chain[chain.length] = link
		}
	}
	return freeze(chain)
}

/** Whether `names` holds `name`: an operation's actions, the one way a policy check reads a list. */
export function includes(names: readonly string[], name: unknown): boolean {
	for (let index = 0; index < names.length; index++) {
		if (names[index] === name) {
			return true
		}
	}
	return false
}

/** Resolves every table's containment chain and refuses a shape the layer cannot enforce. */
function linkTables(parsed: readonly ParsedTable[], vocabulary: VocabularyModel, views: Readonly<Record<string, ViewColumns>>): TableModels {
	const containment = vocabulary.dimensions
	const byName: Record<string, ParsedTable> = {}
	const owners: Record<string, ParsedTable> = {}
	for (let index = 0; index < parsed.length; index++) {
		const table = parsed[index]
		if (table === undefined) {
			continue
		}
		setOwn(byName, table.name, table)
		if (table.scope.mode !== 'dimension') {
			continue
		}
		const owner = ownEntry(owners, table.scope.dimension)
		if (owner !== undefined) {
			throw new PolicyError(`${table.name}: dimension ${table.scope.dimension} is already owned by ${owner.name}`)
		}
		setOwn(owners, table.scope.dimension, table)
	}
	for (let index = 0; index < parsed.length; index++) {
		const table = parsed[index]
		if (table !== undefined) {
			checkForeignKeys(table, byName)
		}
	}

	const resolved: Record<string, Resolved> = {}
	const resolve = (table: ParsedTable, visiting: readonly string[]): Resolved => {
		const known = ownEntry(resolved, table.name)
		if (known !== undefined) {
			return known
		}
		const path = [...visiting, table.name]
		if (includes(visiting, table.name)) {
			throw new PolicyError(`${table.name}: its containment is a cycle (${path.join(' → ')})`)
		}
		const result = resolveChain(table, byName, owners, containment, (next) => resolve(next, path).chain)
		const chain = result.chain
		for (let index = 0; index < chain.length; index++) {
			const link = chain[index]
			if (link !== undefined && !inSet(table.columns, link.column)) {
				throw new PolicyError(
					`${table.name}: must carry ${link.column}, because it lies in ${link.dimension}; a row carries its whole containment chain`,
				)
			}
		}
		checkStamps(table, chain)
		setOwn(resolved, table.name, result)
		return result
	}

	const conditionTable = (name: string): ConditionTable | undefined => ownEntry(byName, name)
	const linkedTable = (name: string): LinkedTable | undefined => {
		const target = ownEntry(byName, name)
		if (target === undefined) return undefined
		const { confersInput, whenInput, relationWhenInput, revealsInput, readThroughInput, writeThroughInput, memberRevealsInput, byConvention, ...rest } =
			target
		return { ...rest, ...resolve(target, []) }
	}
	const hopRule: HopRule = (from, column, to, key, backward) => {
		const source = ownEntry(byName, from)
		const target = ownEntry(byName, to)
		if (target?.scope.mode === 'reference') {
			return !backward
		}
		if (source === undefined || target === undefined) {
			return false
		}
		const into = resolve(target, [])
		// Application tables have no tenant, so a hop between two reads no tenant's row; a tenant's row never hops into one.
		if (into.scope.mode === 'app') {
			return into.scope.key === key && resolve(source, []).scope.mode === 'app'
		}
		// The hop reads the row its foreign key references, so that must be the row the rules below place: the one with the key.
		if ((into.scope.mode !== 'dimension' && into.scope.mode !== 'child') || into.scope.key !== key) {
			return false
		}
		const scope = resolve(source, []).scope
		// A view's parent row is read through its parent subquery, which scopes it; a table's through its covering key.
		const covered = (): boolean => {
			if (!source.view) requireNotNullAncestors(`${from}.${column}`, source, containmentPairs(column, key, into.chain))
			return true
		}
		// The container column must lead to the table that owns the container dimension, not to any table its key references.
		if (
			scope.mode === 'dimension' && scope.container !== undefined && scope.container.column === column && into.scope.mode === 'dimension'
			&& into.scope.dimension === scope.container.dimension
		) {
			return covered()
		}
		if (scope.mode === 'child' && scope.column === column && scope.parent === to) {
			return covered()
		}
		// Any other foreign key reaches a row of the same tenant only when it also holds every ancestor the two share.
		const pairs = tenantPairs(resolve(source, []), column, into.scope.key, into.chain)
		if (pairs.length < 2 || !holdsExactly(source.foreignKeys, to, pairs)) {
			return false
		}
		requireNotNullAncestors(`${from}.${column}`, source, pairs)
		return true
	}
	const sources: Record<string, string> = {}
	const viewed: Record<string, string> = {}
	const models: Record<string, TableModel> = {}
	for (let index = 0; index < parsed.length; index++) {
		const table = parsed[index]
		if (table !== undefined) {
			const { scope, chain } = resolve(table, [])
			const {
				confersInput,
				whenInput,
				relationWhenInput,
				revealsInput,
				readThroughInput,
				writeThroughInput,
				memberRevealsInput,
				accessInput,
				liveInput,
				byConvention,
				...rest
			} = table
			const linked = { ...rest, scope, chain }
			const ownerOf = (dimension: string): ResolvedOwner | undefined => {
				const owner = ownEntry(owners, dimension)
				return owner === undefined ? undefined : { name: owner.name, ...resolve(owner, []) }
			}
			// A container's own path, parsed from its own declaration; one through its container in turn is none.
			const containerPath = (container: string, dimension: string): SecondaryPath | undefined => {
				const declared = ownEntry(byName, container)?.readThroughInput
				const column = declared === undefined ? undefined : ownEntry(plainRecord(declared, `${container}: readThrough`), dimension)
				const target = linkedTable(container)
				if (target === undefined || typeof column !== 'string' || splitPath(column).length !== 1) return undefined
				return parseReadThrough(target, { [dimension]: column }, vocabulary, ownerOf, () => undefined)[0]
			}
			const readThrough = parseWriteThrough(
				linked,
				parseReadThrough(linked, readThroughInput, vocabulary, ownerOf, containerPath),
				writeThroughInput,
				vocabulary,
			)
			const confers = parseConfers(linked, confersInput, vocabulary.relations, conditionTable, linkedTable, hopRule)
			for (let position = 0; position < confers.length; position++) {
				const relation = confers[position]?.relation ?? ''
				const earlier = ownEntry(sources, relation)
				if (earlier !== undefined) {
					throw new PolicyError(`${table.name}: the relation ${relation} is already conferred by ${earlier}; a relation has one source table`)
				}
				setOwn(sources, relation, table.name)
			}
			const root = conditionRoot(linked, byName)
			const when = parseWhen(linked, root, whenInput, conditionTable, hopRule)
			const relationWhen = parseRelationWhen(linked, root, relationWhenInput, vocabulary, conditionTable, hopRule)
			const reveals = parseReveals(linked, readThrough, revealsInput, vocabulary, conditionTable, hopRule)
			checkPathKeysFixed(linked, when, relationWhen)
			const memberReveals = parseMemberReveals(linked, readThrough, memberRevealsInput, vocabulary, conditionTable, hopRule)
			const access = parseAccess(linked, accessInput, vocabulary, views)
			for (let position = 0; position < access.length; position++) {
				const relation = access[position]?.relation ?? ''
				if (!hasOwn(viewed, relation)) setOwn(viewed, relation, table.name)
			}
			setOwn(
				models,
				table.name,
				freeze({
					...linked,
					confers,
					when,
					relationWhen,
					reveals,
					readThrough,
					memberReveals,
					access,
					live: parseLive(linked, access, liveInput, root, conditionTable, hopRule),
				}),
			)
		}
	}
	checkRelationWhenReach(models, vocabulary)
	const relations = ownKeys(vocabulary.relations)
	for (let index = 0; index < relations.length; index++) {
		const relation = relations[index] ?? ''
		if (!hasOwn(sources, relation) && !hasOwn(viewed, relation)) {
			throw new PolicyError(
				`the vocabulary relation ${relation} has no source: declare confers.${relation} on the table whose rows hold it, or name an access view for it`,
			)
		}
	}
	checkRevealSources(models, sources)
	return freeze(models)
}

/**
 * No action writes a column its own condition follows a path from. An update is judged on the row before the write,
 * under only the actions that write every column it sets, so such a write could put the row under a parent its own
 * condition refuses (a line under a closed order). Another action's path does not judge that write, and a move is
 * judged at its destination as an insert is, so neither needs the rule.
 */
function checkPathKeysFixed(
	table: Pick<ParsedTable, 'name' | 'actions' | 'update' | 'columnWrites'>,
	when: Readonly<Record<string, ConditionModel>>,
	relationWhen: Readonly<Record<string, Readonly<Record<string, ConditionModel>>>>,
): void {
	const check = (action: string, condition: ConditionModel, what: string): void => {
		const written = updatableBy(table, action)
		const paths = readPaths(condition)
		for (let index = 0; index < paths.length; index++) {
			const column = paths[index]?.[0]?.from ?? ''
			if (inSet(written, column)) {
				throw new PolicyError(
					`${table.name}: ${what} follows a path from ${column}, which ${action} also updates: the update would point the row at rows the condition never judged; remove ${column} from ${
						inSet(table.update, column) && includes(table.actions.update, action) ? 'update' : 'its write actions'
					}, or drop the path`,
				)
			}
		}
	}
	const actions = ownKeys(when)
	for (let index = 0; index < actions.length; index++) {
		const action = actions[index] ?? ''
		const condition = ownEntry(when, action)
		if (condition !== undefined) check(action, condition, `when.${action}`)
	}
	const relations = ownKeys(relationWhen)
	for (let index = 0; index < relations.length; index++) {
		const relation = relations[index] ?? ''
		const conditions = ownEntry(relationWhen, relation) ?? {}
		const narrowed = ownKeys(conditions)
		for (let position = 0; position < narrowed.length; position++) {
			const action = narrowed[position] ?? ''
			const condition = ownEntry(conditions, action)
			if (condition !== undefined) check(action, condition, `relationWhen.${relation}.${action}`)
		}
	}
}

/** A reveal is matched through the relation's source rows, so a relation that access views alone serve reveals nothing. */
function checkRevealSources(models: Readonly<Record<string, TableModel>>, sources: Readonly<Record<string, string>>): void {
	const tables = ownKeys(models)
	for (let index = 0; index < tables.length; index++) {
		const model = ownEntry(models, tables[index] ?? '')
		const reveals = model?.reveals ?? []
		for (let position = 0; position < reveals.length; position++) {
			const relation = reveals[position]?.relation ?? ''
			if (model !== undefined && !hasOwn(sources, relation)) {
				throw new PolicyError(
					`${model.name}: reveals.${relation} is matched through the rows that confer it, and only access views serve it; declare confers.${relation}`,
				)
			}
		}
	}
}

type LinkedTable = Omit<TableModel, 'confers' | 'when' | 'relationWhen' | 'reveals' | 'readThrough' | 'memberReveals' | 'access' | 'live'>

/** A view of the column list: its columns, and whether a policy makes it a table of the layer. */
interface ViewColumns {
	readonly columns: NameSet
	readonly policy: boolean
}

/**
 * `live`: `false`, or what the policy itself cannot say of who learns of a change (`LivePolicy`). A change of the key, of a
 * containment column or of the person moves the row, which the ones it left have to learn, so none is ignored.
 */
function parseLive(
	table: LinkedTable,
	access: readonly AccessModel[],
	input: unknown,
	root: ConditionTable,
	tables: (name: string) => ConditionTable | undefined,
	hops: HopRule,
): LiveModel | undefined {
	if (input === undefined) {
		return undefined
	}
	if (table.view) {
		throw new PolicyError(`${table.name}: a view takes no live; the tables it reads say what changed`)
	}
	if (input === false) {
		return freeze({ off: true, ignore: nameSet([]), person: undefined, readers: freeze([]), published: undefined, access: undefined })
	}
	const declared = plainRecord(input, `${table.name}: live`)
	onlyFields(declared, LIVE_FIELDS, `${table.name}: live`)
	const scope = table.scope
	if (scope.mode === 'reference') {
		throw new PolicyError(`${table.name}: a reference table's live is false or absent`)
	}
	const column = (name: unknown, field: string): string => {
		if (!inSet(table.columns, name)) {
			throw new PolicyError(`${table.name}: live.${field} names ${String(name)}, which is not a column (columns: ${namesOf(table.columns).join(', ')})`)
		}
		return name
	}
	const personInput = ownEntry(declared, 'person')
	const person = personInput === undefined ? undefined : column(personInput, 'person')
	if (person !== undefined && hasOwn(table.columnReads, person)) {
		throw new PolicyError(
			`${table.name}: live.person names ${person}, which has a read action of its own: whom the change is told to would say what it holds`,
		)
	}
	const columnsOf = (list: unknown, field: string): readonly string[] => {
		const named = list === undefined ? [] : parseList(list, (name) => column(name, field))
		if (named === undefined) {
			throw new PolicyError(`${table.name}: live.${field} takes a plain array of column names`)
		}
		return named
	}
	const ignored = columnsOf(ownEntry(declared, 'ignore'), 'ignore')
	const readers = parseReaders(table, access, ownEntry(declared, 'readers'))
	const conditionOf = (whenInput: unknown, what: string): ConditionModel | undefined => {
		const when = whenInput === undefined ? undefined : parseCondition(whenInput, root, tables, `${what}.when`, hops)
		if (when !== undefined && !byRowAlone(when)) {
			throw new PolicyError(`${what}.when reads more than the row itself: no write of this table says when another row or the clock changes it`)
		}
		return when
	}
	const publishedInput = ownEntry(declared, 'published')
	let published: LiveModel['published']
	if (publishedInput !== undefined) {
		const what = `${table.name}: live.published`
		const shown = plainRecord(publishedInput, what)
		onlyFields(shown, PUBLISHED_FIELDS, what)
		const columns = columnsOf(ownEntry(shown, 'columns'), 'published.columns')
		if (columns.length === 0) {
			throw new PolicyError(`${what}.columns names no column; list the ones the application shows`)
		}
		if (table.version !== undefined && includes(columns, table.version)) {
			throw new PolicyError(`${what}.columns names ${table.version}, the row's version: it would say that something of the row nobody shows changed`)
		}
		published = freeze({ when: conditionOf(ownEntry(shown, 'when'), what), columns: freeze(columns) })
	}
	const accessInput = ownEntry(declared, 'access')
	let given: LiveModel['access']
	if (accessInput !== undefined) {
		const what = `${table.name}: live.access`
		const gives = plainRecord(accessInput, what)
		onlyFields(gives, LIVE_ACCESS_FIELDS, what)
		given = freeze({
			person: column(ownEntry(gives, 'person'), 'access.person'),
			when: conditionOf(ownEntry(gives, 'when'), what),
			columns: freeze(columnsOf(ownEntry(gives, 'columns'), 'access.columns')),
		})
	}
	const placed = [scope.key]
	if (person !== undefined) placed[placed.length] = person
	if (table.version !== undefined) placed[placed.length] = table.version
	for (let index = 0; index < table.chain.length; index++) {
		placed[placed.length] = table.chain[index]?.column ?? ''
	}
	for (let index = 0; index < ignored.length; index++) {
		const name = ignored[index] ?? ''
		if (includes(placed, name)) {
			throw new PolicyError(`${table.name}: live.ignore names ${name}, which says which row it is, where it lies or whom it is for`)
		}
		if (published !== undefined && includes(published.columns, name)) {
			throw new PolicyError(`${table.name}: live.ignore names ${name}, which live.published shows; its change is news to whoever sees it`)
		}
	}
	if (person === undefined && ignored.length === 0 && readers.length === 0 && published === undefined && given === undefined) {
		throw new PolicyError(
			`${table.name}: live declares nothing; name columns to ignore, the person a row is for, the readers of a view, what is published or whom a row gives access, or say false`,
		)
	}
	return freeze({ off: false, ignore: nameSet(ignored), person, readers, published, access: given })
}

/** `live.readers`: relations of the table's access views, each of which names the caller and so answers who reads a row. */
function parseReaders(table: LinkedTable, access: readonly AccessModel[], input: unknown): readonly ReaderView[] {
	if (input === undefined) {
		return freeze([])
	}
	const readers = parseList(input, (relation) => {
		const viewed: string[] = []
		for (let index = 0; index < access.length; index++) {
			const view = access[index]
			if (view === undefined) continue
			viewed[viewed.length] = view.relation
			if (view.relation !== relation) continue
			// A reader is told of a marked row at every node it lies at, and that would tell of a move they may not see.
			const placed = table.scope.mode === 'reference' ? [] : [table.scope.key]
			for (let place = 0; place < table.chain.length; place++) placed[placed.length] = table.chain[place]?.column ?? ''
			const hidden = placed.find((column) => hasOwn(table.columnReads, column))
			if (hidden !== undefined) {
				throw new PolicyError(
					`${table.name}: live.readers takes no table whose ${hidden}, which says which row it is or where it lies, has a read action of its own`,
				)
			}
			if (view.principal === undefined || view.member !== undefined) {
				throw new PolicyError(`${table.name}: live.readers names ${relation}, whose view lists a row for the members of a node, not for each person`)
			}
			return freeze({ relation, view: view.view, row: view.row, principal: view.principal })
		}
		throw new PolicyError(
			`${table.name}: live.readers names ${String(relation)}, which no access view of the table serves (${viewed.join(', ') || 'it has none'})`,
		)
	})
	if (readers === undefined) {
		throw new PolicyError(`${table.name}: live.readers takes a plain array of relations`)
	}
	return freeze(readers)
}

const ACCESS_FIELDS = nameSet(['view', 'row', 'principal', 'member'])

/**
 * `access`: relation → the view whose rows name the table's rows the relation reaches. The view is one the column list
 * marks, `row` and each binding are its columns, and at least one binding is stated, so the subquery never reads every
 * row: `principal` is compared to the caller, `member` to the nodes of the relation's dimension it holds the relation in.
 */
function parseAccess(
	table: LinkedTable,
	input: unknown,
	vocabulary: VocabularyModel,
	views: Readonly<Record<string, ViewColumns>>,
): readonly AccessModel[] {
	if (input === undefined) {
		return freeze([])
	}
	if (table.scope.mode !== 'dimension' && table.scope.mode !== 'child') {
		throw new PolicyError(`${table.name}: only a dimension or child table, or a child view, takes access; its rows are what a relation reaches`)
	}
	const declared = plainRecord(input, `${table.name}: access`)
	const relations = ownKeys(declared)
	const parsed: AccessModel[] = []
	for (let index = 0; index < relations.length; index++) {
		const relation = relations[index] ?? ''
		const what = `${table.name}: access.${relation}`
		if (!hasOwn(vocabulary.relations, relation)) {
			throw new PolicyError(`${what} names a relation the vocabulary does not declare (${ownKeys(vocabulary.relations).join(', ')})`)
		}
		const entry = plainRecord(ownEntry(declared, relation), what)
		onlyFields(entry, ACCESS_FIELDS, what)
		const view = ownEntry(entry, 'view')
		const named = typeof view === 'string' ? ownEntry(views, view) : undefined
		if (typeof view !== 'string' || named === undefined) {
			throw new PolicyError(`${what}.view names ${String(view)}, which the column list does not mark as a view`)
		}
		// Read directly, the view would show the caller who else reaches which row.
		if (named.policy) {
			throw new PolicyError(`${what}.view names ${view}, which has a policy; an access view takes none, so only the relation's term reads it`)
		}
		const columns = named.columns
		const viewColumn = (field: string, required: boolean): string | undefined => {
			const name = ownEntry(entry, field)
			if (name === undefined && !required) return undefined
			if (typeof name !== 'string' || !inSet(columns, name)) {
				throw new PolicyError(`${what}.${field} names ${String(name)}, which is not a column of ${view}`)
			}
			return name
		}
		const row = viewColumn('row', true) ?? ''
		const principal = viewColumn('principal', false)
		const member = viewColumn('member', false)
		if (principal === undefined && member === undefined) {
			throw new PolicyError(`${what} binds neither principal nor member: an access view is read for the caller, never whole`)
		}
		parsed[parsed.length] = freeze({ relation, dimension: ownEntry(vocabulary.relations, relation) ?? '', view, row, principal, member })
	}
	return freeze(parsed)
}

/** Every action a table names: its operations', `appRead`, `appCount` and its columns' own. */
function tableActionNames(table: LinkedTable): NameSet {
	const names: string[] = []
	const lists = [table.actions.read, table.actions.insert, table.actions.update, table.actions.delete, table.actions.appRead, table.actions.appCount]
	for (let list = 0; list < lists.length; list++) {
		const actions = lists[list] ?? []
		for (let index = 0; index < actions.length; index++) {
			names[names.length] = actions[index] ?? ''
		}
	}
	const reads = ownKeys(table.columnReads)
	for (let index = 0; index < reads.length; index++) {
		const actions = ownEntry(table.columnReads, reads[index] ?? '') ?? []
		for (let position = 0; position < actions.length; position++) {
			names[names.length] = actions[position] ?? ''
		}
	}
	const writes = ownKeys(table.columnWrites)
	for (let index = 0; index < writes.length; index++) {
		const actions = ownEntry(table.columnWrites, writes[index] ?? '') ?? []
		for (let position = 0; position < actions.length; position++) {
			names[names.length] = actions[position] ?? ''
		}
	}
	return nameSet(names)
}

/** The actions that write a table: its insert, update and delete actions and its columns' own write actions. */
function writeActionNames(table: LinkedTable): NameSet {
	const names: string[] = []
	const lists = [table.actions.insert, table.actions.update, table.actions.delete]
	for (let list = 0; list < lists.length; list++) {
		const actions = lists[list] ?? []
		for (let index = 0; index < actions.length; index++) {
			names[names.length] = actions[index] ?? ''
		}
	}
	const writes = ownKeys(table.columnWrites)
	for (let index = 0; index < writes.length; index++) {
		const actions = ownEntry(table.columnWrites, writes[index] ?? '') ?? []
		for (let position = 0; position < actions.length; position++) {
			names[names.length] = actions[position] ?? ''
		}
	}
	return nameSet(names)
}

/**
 * `when`: action → the condition a row must meet for it. An insert action's condition is judged on the inserted row and
 * the existing rows its paths reach (`insertProblem`); a reference table is read by every site and takes none.
 */
function parseWhen(
	table: LinkedTable,
	root: ConditionTable,
	input: unknown,
	tables: (name: string) => ConditionTable | undefined,
	hops: HopRule,
): Readonly<Record<string, ConditionModel>> {
	if (input === undefined) {
		return freeze({})
	}
	if (table.scope.mode === 'reference') {
		throw new PolicyError(`${table.name}: a reference table takes no when; every site reads it`)
	}
	const declared = plainRecord(input, `${table.name}: when`)
	const named = tableActionNames(table)
	const actions = ownKeys(declared)
	const when: Record<string, ConditionModel> = {}
	for (let index = 0; index < actions.length; index++) {
		const action = actions[index] ?? ''
		if (!inSet(named, action)) {
			throw new PolicyError(`${table.name}: when.${action} names an action the table does not name (${namesOf(named).join(', ')})`)
		}
		if (table.actions.readAny && !inSet(writeActionNames(table), action)) {
			throw new PolicyError(
				`${table.name}: when.${action} narrows nothing: the table is read with 'any', and a when narrows only the writes of an action that inserts, updates or deletes`,
			)
		}
		const what = `${table.name}: when.${action}`
		const condition = parseCondition(ownEntry(declared, action), root, tables, what, hops)
		// An insert reads the rows its foreign keys reach in its transaction, locked until the commit (`judgeInserted`).
		const problem = includes(table.actions.insert, action) ? insertProblem(condition, table.name) : undefined
		if (problem !== undefined) {
			throw new PolicyError(`${what}: ${problem}`)
		}
		setOwn(when, action, condition)
	}
	return freeze(when)
}

/**
 * `relationWhen`: relation → action → a condition on the rows the relation reaches for the action, parsed as `when` is
 * (the same root, hop rule and insert rule). The relation must be the vocabulary's and the action the table's; whether
 * the relation reaches the table at all is checked once every table is parsed (`checkRelationWhenReach`).
 */
function parseRelationWhen(
	table: LinkedTable,
	root: ConditionTable,
	input: unknown,
	vocabulary: VocabularyModel,
	tables: (name: string) => ConditionTable | undefined,
	hops: HopRule,
): Readonly<Record<string, Readonly<Record<string, ConditionModel>>>> {
	if (input === undefined) {
		return freeze({})
	}
	if (table.scope.mode !== 'dimension' && table.scope.mode !== 'child') {
		throw new PolicyError(`${table.name}: a ${table.scope.mode} table takes no relationWhen; no relation reaches its rows`)
	}
	const declared = plainRecord(input, `${table.name}: relationWhen`)
	const relations = ownKeys(declared)
	const named = tableActionNames(table)
	const parsed: Record<string, Readonly<Record<string, ConditionModel>>> = {}
	for (let index = 0; index < relations.length; index++) {
		const relation = relations[index] ?? ''
		if (!hasOwn(vocabulary.relations, relation)) {
			throw new PolicyError(
				`${table.name}: relationWhen.${relation} names a relation the vocabulary does not declare (${ownKeys(vocabulary.relations).join(', ')})`,
			)
		}
		const perAction = plainRecord(ownEntry(declared, relation), `${table.name}: relationWhen.${relation}`)
		const actions = ownKeys(perAction)
		if (actions.length === 0) {
			throw new PolicyError(`${table.name}: relationWhen.${relation} names no action`)
		}
		const conditions: Record<string, ConditionModel> = {}
		for (let position = 0; position < actions.length; position++) {
			const action = actions[position] ?? ''
			const what = `${table.name}: relationWhen.${relation}.${action}`
			if (!inSet(named, action)) {
				throw new PolicyError(`${what} names an action the table does not name (${namesOf(named).join(', ')})`)
			}
			const condition = parseCondition(ownEntry(perAction, action), root, tables, what, hops)
			const problem = includes(table.actions.insert, action) ? insertProblem(condition, table.name) : undefined
			if (problem !== undefined) {
				throw new PolicyError(`${what}: ${problem}`)
			}
			setOwn(conditions, action, condition)
		}
		setOwn(parsed, relation, freeze(conditions))
	}
	return freeze(parsed)
}

/**
 * Every `relationWhen` names a relation that reaches the table for its action: the relation's dimension is the table's
 * or on its chain, a secondary path reaches it, or a reveal of the relation for the action reveals a node the table
 * lies at. A child view is reached through its parent row, so its parent is what the relation must reach.
 */
function checkRelationWhenReach(models: Readonly<Record<string, TableModel>>, vocabulary: VocabularyModel): void {
	const names = ownKeys(models)
	const reveals: RevealModel[] = []
	for (let index = 0; index < names.length; index++) {
		const model = ownEntry(models, names[index] ?? '')
		for (let position = 0; model !== undefined && position < model.reveals.length; position++) {
			const reveal = model.reveals[position]
			if (reveal !== undefined) reveals[reveals.length] = reveal
		}
	}
	for (let index = 0; index < names.length; index++) {
		const model = ownEntry(models, names[index] ?? '')
		if (model === undefined) continue
		const reached = model.view && model.scope.mode === 'child' ? ownEntry(models, model.scope.parent) ?? model : model
		const relations = ownKeys(model.relationWhen)
		for (let position = 0; position < relations.length; position++) {
			const relation = relations[position] ?? ''
			const dimension = ownEntry(vocabulary.relations, relation) ?? ''
			const actions = ownKeys(ownEntry(model.relationWhen, relation) ?? {})
			for (let next = 0; next < actions.length; next++) {
				const action = actions[next] ?? ''
				if (!relationReaches(reached, relation, dimension, action, reveals)) {
					throw new PolicyError(
						`${model.name}: relationWhen.${relation}.${action} names a relation that reaches no row of ${reached.name} for ${action}: neither its chain nor a secondary path holds ${dimension}, and no reveal of ${relation} for ${action} names a node it lies at`,
					)
				}
			}
		}
	}
}

/** Whether `relation` of `dimension` reaches a row of `model` for `action`, as the relation terms of the store find one. */
function relationReaches(model: TableModel, relation: string, dimension: string, action: string, reveals: readonly RevealModel[]): boolean {
	if (nodeColumnOf(model, dimension) !== undefined || model.access.some((access) => access.relation === relation)) {
		return true
	}
	for (let index = 0; index < model.readThrough.length; index++) {
		const path = model.readThrough[index]
		if (path === undefined) continue
		if (path.dimension === dimension) return true
		for (let link = 0; link < path.chain.length; link++) {
			if (path.chain[link]?.dimension === dimension) return true
		}
	}
	for (let index = 0; index < reveals.length; index++) {
		const reveal = reveals[index]
		if (
			reveal !== undefined && reveal.relation === relation && includes(reveal.actions, action) && nodeColumnOf(model, reveal.dimension) !== undefined
		) {
			return true
		}
	}
	return false
}

/**
 * The table a `when` of `table` starts at. A child view's parent column is a foreign key to its parent's key that no
 * column list declares, so a path follows it to the parent row, and the parent's own foreign keys from there.
 */
function conditionRoot(table: LinkedTable, byName: Readonly<Record<string, ParsedTable>>): ConditionTable {
	const parent = table.view && table.scope.mode === 'child' ? ownEntry(byName, table.scope.parent) : undefined
	if (table.scope.mode !== 'child' || parent === undefined || parent.scope.mode !== 'dimension') {
		return table
	}
	const foreignKeys: ForeignKey[] = []
	for (let index = 0; index < table.foreignKeys.length; index++) {
		const key = table.foreignKeys[index]
		if (key !== undefined) foreignKeys[foreignKeys.length] = key
	}
	foreignKeys[foreignKeys.length] = freeze({ columns: freeze([table.scope.column]), table: parent.name, references: freeze([parent.scope.key]) })
	return freeze({ ...table, foreignKeys: freeze(foreignKeys) })
}

/** A dimension's owning table, resolved: what a secondary path's column references. */
interface ResolvedOwner extends Resolved {
	readonly name: string
}

/**
 * `readThrough`: dimension → the column a `Within`'s read reaches a row through. The dimension lies outside the row's chain and a table
 * owns it; the column is a foreign key to that table's key that no update writes, and it covers every ancestor the two
 * chains share, so the database keeps the node in the row's own tenant. `<column>.<column>` reads the row through its
 * nearest container's own path instead (`containerPath`).
 */
function parseReadThrough(
	table: LinkedTable,
	input: unknown,
	vocabulary: VocabularyModel,
	ownerOf: (dimension: string) => ResolvedOwner | undefined,
	containerPath: (container: string, dimension: string) => SecondaryPath | undefined,
): readonly SecondaryPath[] {
	if (input === undefined) {
		return freeze([])
	}
	if (table.scope.mode !== 'dimension' && table.scope.mode !== 'child') {
		throw new PolicyError(`${table.name}: a ${table.scope.mode} table has no containment, so no secondary read path`)
	}
	if (table.queue !== undefined) {
		throw new PolicyError(`${table.name}: a queue table has no secondary read path; a claim follows containment only`)
	}
	const declared = plainRecord(input, `${table.name}: readThrough`)
	const dimensions = ownKeys(declared)
	const paths: SecondaryPath[] = []
	for (let index = 0; index < dimensions.length; index++) {
		const dimension = dimensions[index] ?? ''
		const what = `${table.name}: readThrough.${dimension}`
		if (!hasOwn(vocabulary.dimensions, dimension)) {
			throw new PolicyError(`${what}: ${dimension} is not a dimension of the vocabulary`)
		}
		if (nodeColumnOf(table, dimension) !== undefined) {
			throw new PolicyError(`${what}: ${table.name} already lies in ${dimension}; a secondary path reaches a dimension outside its chain`)
		}
		const column = ownEntry(declared, dimension)
		const segments = typeof column === 'string' ? splitPath(column) : []
		if (segments.length === 2) {
			paths[paths.length] = throughContainer(table, segments[0] ?? '', segments[1] ?? '', dimension, ownerOf, containerPath, what)
			continue
		}
		if (typeof column !== 'string' || !inSet(table.columns, column)) {
			throw new PolicyError(`${what} names ${String(column)}, which is not a column of ${table.name}`)
		}
		if (inSet(table.update, column) || hasOwn(table.columnWrites, column) || hasOwn(table.files, column)) {
			throw new PolicyError(`${what}: ${column} places the row on a read path, so no update writes it`)
		}
		if (column === table.version || column === table.createdBy || column === table.scope.key) {
			throw new PolicyError(`${what}: ${column} is a column the layer writes itself, not a node of ${dimension}`)
		}
		for (let position = 0; position < table.chain.length; position++) {
			if (table.chain[position]?.column === column) {
				throw new PolicyError(`${what}: ${column} is a containment column of ${table.name}`)
			}
		}
		const owner = ownerOf(dimension)
		if (owner === undefined || owner.scope.mode !== 'dimension') {
			throw new PolicyError(`${what}: no table owns ${dimension}, so no foreign key ties ${column} to a node of it`)
		}
		const pairs = tenantPairs(table, column, owner.scope.key, owner.chain)
		const covered = holdsExactly(table.foreignKeys, owner.name, pairs)
		if (!covered) {
			const columns: string[] = []
			const referenced: string[] = []
			for (let position = 0; position < pairs.length; position++) {
				columns[position] = pairs[position]?.[0] ?? ''
				referenced[position] = pairs[position]?.[1] ?? ''
			}
			throw new PolicyError(
				`${what}: ${column} and every ancestor ${table.name} shares with ${owner.name} must be one foreign key of exactly these columns, so the node lies in the row's own tenant; declare foreign key (${
					columns.join(', ')
				}) references ${owner.name} (${referenced.join(', ')})`,
			)
		}
		requireNotNullAncestors(what, table, pairs)
		paths[paths.length] = freeze({ dimension, column, table: owner.name, key: owner.scope.key, chain: owner.chain, via: undefined, writes: freeze([]) })
	}
	return freeze(paths)
}

/**
 * `readThrough.<dimension>: '<link>.<column>'`: the row is read through the path its nearest container declares for the
 * dimension. `<link>` is the row's nearest containment column, which places it in the container now, and `<column>` the
 * container's own path column, which no update of the container writes; so the read follows containment and the
 * container's path, and nothing the row's writer picks.
 */
function throughContainer(
	table: LinkedTable,
	link: string,
	column: string,
	dimension: string,
	ownerOf: (dimension: string) => ResolvedOwner | undefined,
	containerPath: (container: string, dimension: string) => SecondaryPath | undefined,
	what: string,
): SecondaryPath {
	const nearest = table.chain[0]
	if (nearest === undefined || nearest.column !== link) {
		throw new PolicyError(
			`${what}: ${link} is not ${table.name}'s nearest containment column${
				nearest === undefined ? '' : ` (${nearest.column})`
			}; a path through a container starts at the row's own container`,
		)
	}
	const container = ownerOf(nearest.dimension)
	if (container === undefined || container.scope.mode !== 'dimension') {
		throw new PolicyError(`${what}: no table owns ${nearest.dimension}, so no container row holds a path to ${dimension}`)
	}
	const path = containerPath(container.name, dimension)
	if (path === undefined) {
		throw new PolicyError(
			`${what}: ${container.name} declares no readThrough.${dimension} through a column of its own, so ${table.name} has no container path to follow`,
		)
	}
	if (path.column !== column) {
		throw new PolicyError(`${what}: ${container.name} reads ${dimension} through ${path.column}, not ${column}`)
	}
	return freeze({ ...path, via: freeze({ column: link, table: container.name, key: container.scope.key }), writes: freeze([]) })
}

/**
 * `writeThrough`: a dimension the table reads through → the actions a `Ref` held through that path holds. Each is an
 * action of the vocabulary: the table's own, or one a reveal matched through the path or a table below reaches the row
 * for. The path's column is the delegation: whoever inserts it must hold every listed action at the node it names, and
 * for a path through the container, whoever inserts the container's column (`pathWriters`).
 */
function parseWriteThrough(
	table: LinkedTable,
	readThrough: readonly SecondaryPath[],
	input: unknown,
	vocabulary: VocabularyModel,
): readonly SecondaryPath[] {
	if (input === undefined) {
		return readThrough
	}
	const declared = plainRecord(input, `${table.name}: writeThrough`)
	const dimensions = ownKeys(declared)
	const writes: Record<string, readonly string[]> = {}
	for (let index = 0; index < dimensions.length; index++) {
		const dimension = dimensions[index] ?? ''
		const what = `${table.name}: writeThrough.${dimension}`
		let declaredPath = false
		for (let position = 0; position < readThrough.length; position++) {
			if (readThrough[position]?.dimension === dimension) declaredPath = true
		}
		if (!declaredPath) {
			throw new PolicyError(`${what}: ${table.name} reads no path to ${dimension}; declare readThrough.${dimension} first`)
		}
		const actions = parseList(ownEntry(declared, dimension), (action) => {
			if (typeof action !== 'string' || !inSet(vocabulary.actions, action)) {
				throw new PolicyError(`${what} names ${String(action)}, which is not an action of the vocabulary`)
			}
			return action
		})
		if (actions === undefined) {
			throw new PolicyError(`${what} takes a plain array of the vocabulary's actions`)
		}
		const listed: string[] = []
		for (let position = 0; position < actions.length; position++) {
			const action = actions[position] ?? ''
			if (!includes(listed, action)) listed[listed.length] = action
		}
		if (listed.length === 0) {
			throw new PolicyError(`${what} names no action; leave the dimension out to hold nothing through the path`)
		}
		setOwn(writes, dimension, freeze(listed))
	}
	const paths: SecondaryPath[] = []
	for (let index = 0; index < readThrough.length; index++) {
		const path = readThrough[index]
		if (path === undefined) continue
		const listed = ownEntry(writes, path.dimension)
		paths[paths.length] = listed === undefined ? path : freeze({ ...path, writes: listed })
	}
	return freeze(paths)
}

/**
 * `reveals`: relation → the ancestor its rows reveal. The relation is of the table's own dimension, so its term
 * matches the row's key, or of a dimension the table reaches, so it matches that path's column; the ancestor is a link of the chain, whose column the layer stamps and a move rewrites, so the
 * revealed node follows the row's containment now. A queue table reveals nothing: a claim rewrites its rows.
 */
function parseReveals(
	table: LinkedTable,
	readThrough: readonly SecondaryPath[],
	input: unknown,
	vocabulary: VocabularyModel,
	tables: (name: string) => ConditionTable | undefined,
	hops: HopRule,
): readonly RevealModel[] {
	if (input === undefined) {
		return freeze([])
	}
	if (table.scope.mode !== 'dimension' && table.scope.mode !== 'child') {
		throw new PolicyError(`${table.name}: a ${table.scope.mode} table reveals nothing; its rows lie at no node a relation reaches`)
	}
	if (table.queue !== undefined) {
		throw new PolicyError(`${table.name}: a queue table reveals nothing; the layer rewrites its rows on every claim`)
	}
	const own = table.scope.mode === 'dimension' ? table.scope.dimension : undefined
	const key = table.scope.key
	const declared = plainRecord(input, `${table.name}: reveals`)
	const names = ownKeys(declared)
	const reveals: RevealModel[] = []
	for (let index = 0; index < names.length; index++) {
		const relation = names[index] ?? ''
		const what = `${table.name}: reveals.${relation}`
		const dimension = ownEntry(vocabulary.relations, relation)
		if (dimension === undefined) {
			throw new PolicyError(
				`${what}: ${relation} is not a relation of the vocabulary (relations: ${ownKeys(vocabulary.relations).join(', ') || 'none'})`,
			)
		}
		const paths: SecondaryPath[] = []
		for (let position = 0; dimension !== own && position < readThrough.length; position++) {
			const path = readThrough[position]
			if (path !== undefined && (path.dimension === dimension || containsLink(path.chain, dimension))) paths[paths.length] = path
		}
		if (dimension !== own && paths.length !== 1) {
			throw new PolicyError(
				paths.length === 0
					? `${what}: ${relation} is of ${dimension}, which is neither ${table.name}'s own dimension nor one it reads through, or above one; a table reveals for a relation that reaches its rows`
					: `${what}: ${table.name} reads through more than one path to ${dimension}, so the reveal matches no one column`,
			)
		}
		const policy = plainRecord(ownEntry(declared, relation), what)
		onlyFields(policy, REVEALS_FIELDS, what)
		const { to, column, actions: listed, when } = parseRevealed(table, policy, what, vocabulary, tables, hops)
		const path = paths[0]
		if (path?.via !== undefined) {
			// The relation's nodes would sit one subquery below the container's, past the guard's bound under a reveal.
			throw new PolicyError(
				`${what}: ${table.name} reads ${dimension} through its container ${path.via.table}, so a reveal matched through it reads too deep; reveal from ${path.via.table} instead`,
			)
		}
		if (path !== undefined && table.chain[0]?.dimension !== to) {
			throw new PolicyError(
				`${what}.to: ${to} lies above ${table.name}'s nearest container; a move of an ancestor rewrites ${column}, so a reveal through a secondary path reveals the nearest container only`,
			)
		}
		const assign = parseRevealAssign(table, path, ownEntry(policy, 'assign'), what)
		reveals[reveals.length] = freeze({ relation, table: table.name, key, path, assign, dimension: to, column, actions: listed, when })
	}
	return freeze(reveals)
}

/** A reveal's `to`, a dimension of the table's chain with the column that holds it, its listed actions, and its `when`. */
function parseRevealed(
	table: LinkedTable,
	policy: Readonly<Record<string, unknown>>,
	what: string,
	vocabulary: VocabularyModel,
	tables: (name: string) => ConditionTable | undefined,
	hops: HopRule,
): { readonly to: string; readonly column: string; readonly actions: readonly string[]; readonly when: ConditionModel | undefined } {
	const to = ownEntry(policy, 'to')
	let column: string | undefined
	for (let position = 0; position < table.chain.length; position++) {
		const link = table.chain[position]
		if (link !== undefined && link.dimension === to) column = link.column
	}
	if (typeof to !== 'string' || column === undefined) {
		const above: string[] = []
		for (let position = 0; position < table.chain.length; position++) {
			above[above.length] = table.chain[position]?.dimension ?? ''
		}
		throw new PolicyError(
			`${what}.to names ${String(to)}, which is not a dimension of ${table.name}'s chain (${above.join(', ') || 'none'})`,
		)
	}
	const actions = parseList(ownEntry(policy, 'actions'), (action) => {
		if (typeof action !== 'string' || !inSet(vocabulary.actions, action)) {
			throw new PolicyError(`${what}.actions names ${String(action)}, which is not an action of the vocabulary`)
		}
		return action
	})
	if (actions === undefined) {
		throw new PolicyError(`${what}.actions takes a plain array of the vocabulary's actions`)
	}
	const listed: string[] = []
	for (let position = 0; position < actions.length; position++) {
		const action = actions[position] ?? ''
		if (!includes(listed, action)) listed[listed.length] = action
	}
	if (listed.length === 0) {
		throw new PolicyError(`${what}.actions names no action; a reveal holds the actions it lists, and no other`)
	}
	const whenInput = ownEntry(policy, 'when')
	const when = whenInput === undefined ? undefined : parseCondition(whenInput, table, tables, `${what}.when`, hops)
	return { to, column, actions: freeze(listed), when }
}

/**
 * `memberReveals`: the table's own dimension, or one it reads through, → the ancestor its rows reveal to a grant at the
 * node. By its own key only a dimension table reveals so: the layer generates the key, so no writer picks a node someone
 * already holds a grant at. Through a direct path the writer picks it, so an insertable table states `assign`, and the
 * row reveals its nearest container only, whose column no move of an ancestor rewrites. A queue table's rows move on
 * every claim.
 */
function parseMemberReveals(
	table: LinkedTable,
	readThrough: readonly SecondaryPath[],
	input: unknown,
	vocabulary: VocabularyModel,
	tables: (name: string) => ConditionTable | undefined,
	hops: HopRule,
): readonly MemberRevealModel[] {
	if (input === undefined) {
		return freeze([])
	}
	if (table.scope.mode !== 'dimension' && table.scope.mode !== 'child') {
		throw new PolicyError(
			`${table.name}: a ${table.scope.mode} table reveals nothing to members; only a dimension or child table's rows name a node a grant is at`,
		)
	}
	if (table.queue !== undefined) {
		throw new PolicyError(`${table.name}: a queue table reveals nothing; the layer rewrites its rows on every claim`)
	}
	const own = table.scope.mode === 'dimension' ? table.scope.dimension : undefined
	const declared = plainRecord(input, `${table.name}: memberReveals`)
	const names = ownKeys(declared)
	const reveals: MemberRevealModel[] = []
	for (let index = 0; index < names.length; index++) {
		const source = names[index] ?? ''
		const what = `${table.name}: memberReveals.${source}`
		let path: SecondaryPath | undefined
		for (let position = 0; source !== own && position < readThrough.length; position++) {
			if (readThrough[position]?.dimension === source) path = readThrough[position]
		}
		if (source !== own && path === undefined) {
			throw new PolicyError(
				`${what}: ${source} is neither the own dimension of ${table.name} (${
					own ?? 'none'
				}) nor one it reads through; a row reveals to a grant at its own node or at the node its path names`,
			)
		}
		const policy = plainRecord(ownEntry(declared, source), what)
		onlyFields(policy, MEMBER_REVEALS_FIELDS, what)
		const { to, column, actions, when } = parseRevealed(table, policy, what, vocabulary, tables, hops)
		if (path?.via !== undefined) {
			throw new PolicyError(
				`${what}: ${table.name} reads ${source} through its container ${path.via.table}; declare the member reveal on ${path.via.table}`,
			)
		}
		if (path !== undefined && table.chain[0]?.dimension !== to) {
			throw new PolicyError(
				`${what}.to: ${to} lies above ${table.name}'s nearest container; a move of an ancestor rewrites ${column}, so a member reveal through a path reveals the nearest container only`,
			)
		}
		const assign = parseRevealAssign(table, path, ownEntry(policy, 'assign'), what)
		const key = path === undefined ? table.scope.key : path.column
		reveals[reveals.length] = freeze({ source, table: table.name, key, path, assign, dimension: to, column, actions, when })
	}
	return freeze(reveals)
}

/**
 * A reveal matched through a secondary path delegates on insert, since the row's writer picks the node: a table with an
 * insert action states the bound, as a relation source does. A reveal by the row's own key delegates nothing.
 */
function parseRevealAssign(table: LinkedTable, path: SecondaryPath | undefined, input: unknown, what: string): RevealModel['assign'] {
	if (path === undefined || table.actions.insert.length === 0) {
		if (input !== undefined) {
			throw new PolicyError(
				path === undefined
					? `${what}.assign: the reveal matches the row's own key, so no writer picks its node`
					: `${what}.assign: ${table.name} has no insert action, so no handler writes a row to delegate with`,
			)
		}
		return undefined
	}
	if (input === undefined) {
		throw new PolicyError(
			`${what}: inserting a row of ${table.name} (${
				table.actions.insert.join(', ')
			}) picks the ${path.dimension} node the reveal holds at; state assign: { self? }`,
		)
	}
	const assign = plainRecord(input, `${what}.assign`)
	onlyFields(assign, REVEAL_ASSIGN_FIELDS, `${what}.assign`)
	const self = ownEntry(assign, 'self')
	if (self !== undefined && self !== true) {
		throw new PolicyError(`${what}.assign.self takes true`)
	}
	return freeze({ self: self === true })
}

/**
 * A row of the table hands out access that its writer places: it confers a relation, reveals through a path, or reveals
 * its ancestor to the grants at its node. Such a row is written only through the handles, and never moves.
 */
export function delegates(model: TableModel): boolean {
	for (let index = 0; index < model.reveals.length; index++) {
		if (model.reveals[index]?.path !== undefined) return true
	}
	return model.confers.length > 0 || model.memberReveals.length > 0
}

/**
 * The tables whose rows hand out access, which no raw statement writes, lowercased as the tag compares names: a relation
 * source, a path reveal or a path column that holds actions (`writeThrough`), whose writer the layer bounds; a
 * member-revealing table, whose key the layer generates so no write revives a node a stale grant still names; and the
 * tables a principal path or a relation's condition reads, whose columns decide whom a source row names and what it
 * confers.
 */
export function accessTablesOf(models: TableModels): readonly string[] {
	const tables: string[] = []
	const names = ownKeys(models)
	for (let index = 0; index < names.length; index++) {
		const model = modelOf(models, names[index] ?? '')
		if (model !== undefined && (delegates(model) || pathWriters(models, model).length > 0)) {
			tables[tables.length] = model.name.toLowerCase()
		}
		for (let position = 0; model !== undefined && position < model.confers.length; position++) {
			const source = model.confers[position]
			const path = source?.principalPath
			if (path !== undefined) tables[tables.length] = path.table.toLowerCase()
			if (source?.when !== undefined) {
				conditionReach(source.when, (table) => {
					tables[tables.length] = table.toLowerCase()
				})
			}
		}
	}
	return tables
}

/** A path column whose insert hands out the listed actions at the node it names: the bound its writer is held to. */
export interface PathWriter {
	readonly path: SecondaryPath
	/** The path's own `writes` and those of every table that reads the same dimension through this table's column. */
	readonly actions: readonly string[]
}

/**
 * The columns of `model` whose insert hands out actions through a secondary path: its own paths that hold actions, and
 * its paths that a table below follows through it (`'<link>.<column>'`) with actions of its own. Such a table is written
 * only through the handles, so no write sets the column past the bound.
 */
export function pathWriters(models: Readonly<Record<string, TableModel>>, model: TableModel): readonly PathWriter[] {
	const writers: PathWriter[] = []
	const names = ownKeys(models)
	for (let index = 0; index < model.readThrough.length; index++) {
		const path = model.readThrough[index]
		if (path === undefined || path.via !== undefined) continue
		const actions: string[] = []
		for (let position = 0; position < path.writes.length; position++) {
			const action = path.writes[position] ?? ''
			if (!includes(actions, action)) actions[actions.length] = action
		}
		for (let position = 0; position < names.length; position++) {
			const below = ownEntry(models, names[position] ?? '')
			for (let at = 0; below !== undefined && at < below.readThrough.length; at++) {
				const through = below.readThrough[at]
				if (through?.via?.table !== model.name || through.dimension !== path.dimension) continue
				for (let written = 0; written < through.writes.length; written++) {
					const action = through.writes[written] ?? ''
					if (!includes(actions, action)) actions[actions.length] = action
				}
			}
		}
		if (actions.length > 0) writers[writers.length] = freeze({ path, actions: freeze(actions) })
	}
	return freeze(writers)
}

function containsLink(chain: readonly Container[], dimension: string): boolean {
	for (let index = 0; index < chain.length; index++) {
		if (chain[index]?.dimension === dimension) return true
	}
	return false
}

/** The column of `table` that places a row at a node of `dimension`: its key for its own dimension, else a chain link. */
export function nodeColumnOf(table: Pick<TableModel, 'scope' | 'chain'>, dimension: string): string | undefined {
	if (table.scope.mode === 'dimension' && table.scope.dimension === dimension) {
		return table.scope.key
	}
	for (let index = 0; index < table.chain.length; index++) {
		const link = table.chain[index]
		if (link?.dimension === dimension) {
			return link.column
		}
	}
	return undefined
}

/**
 * `confers`: relation → its columns on this table. The node is the table's own column for the relation's dimension,
 * which the layer stamps from the inserting Ref, so a row names only a node its writer acts on. The principal, the
 * node, the expiry and the condition's columns are never updated: a row that confers more is a new row, which its
 * insert action bounds (`assign`).
 */
function parseConfers(
	table: LinkedTable,
	input: unknown,
	relations: Readonly<Record<string, string>>,
	tables: (name: string) => ConditionTable | undefined,
	linked: (name: string) => LinkedTable | undefined,
	hops: HopRule,
): readonly RelationSource[] {
	if (input === undefined) {
		return freeze([])
	}
	if (table.scope.mode !== 'dimension' && table.scope.mode !== 'child') {
		throw new PolicyError(`${table.name}: a ${table.scope.mode} table confers no relation; its rows lie at no node`)
	}
	if (table.view) {
		throw new PolicyError(
			`${table.name}: a view confers no relation; its rows change with every write to the tables it reads, which no delegation bound sees`,
		)
	}
	if (table.queue !== undefined) {
		// A claim, a requeue and `done: true` rewrite `due` and `version` past every update-column check.
		throw new PolicyError(`${table.name}: a queue table confers no relation; the layer rewrites its rows on every claim`)
	}
	const declared = plainRecord(input, `${table.name}: confers`)
	const names = ownKeys(declared)
	const sources: RelationSource[] = []
	for (let index = 0; index < names.length; index++) {
		const relation = names[index] ?? ''
		const what = `${table.name}: confers.${relation}`
		const dimension = ownEntry(relations, relation)
		if (dimension === undefined) {
			throw new PolicyError(`${what}: ${relation} is not a relation of the vocabulary (relations: ${ownKeys(relations).join(', ') || 'none'})`)
		}
		const policy = plainRecord(ownEntry(declared, relation), what)
		onlyFields(policy, CONFERS_FIELDS, what)
		const column = (value: unknown, field: string): string => {
			if (!inSet(table.columns, value)) {
				throw new PolicyError(`${what}.${field} names ${String(value)}, which is not a column of ${table.name}`)
			}
			return value
		}
		const { column: principal, path: principalPath } = parsePrincipal(table, ownEntry(policy, 'principal'), linked, what)
		const placed = nodeColumnOf(table, dimension)
		if (placed === undefined) {
			throw new PolicyError(`${what}: ${table.name} does not lie in ${dimension}, the relation's dimension, so its rows name no node of it`)
		}
		const own = table.scope.mode === 'dimension' && table.scope.dimension === dimension
		if (!own && table.chain[0]?.column !== placed) {
			// An inherited column follows a move of an ancestor (ON UPDATE CASCADE), which no delegation bound sees.
			throw new PolicyError(
				`${what}: ${dimension} is above ${table.name}'s own container, and a move of an ancestor rewrites ${placed}; a relation's node is the row's key or its own container or parent column`,
			)
		}
		const nodeInput = ownEntry(policy, 'node')
		const node = nodeInput === undefined ? placed : column(nodeInput, 'node')
		if (node !== placed) {
			throw new PolicyError(`${what}.node is ${node}, but a row's ${dimension} is ${placed}: the node is the column the inserting Ref stamps`)
		}
		const expiresInput = ownEntry(policy, 'expires')
		const expires = expiresInput === undefined ? undefined : column(expiresInput, 'expires')
		if (expires !== undefined && !inSet(table.timestamps, expires)) {
			throw new PolicyError(`${what}.expires names ${expires}, which is not a timestamp column`)
		}
		const whenInput = ownEntry(policy, 'when')
		const when = whenInput === undefined ? undefined : parseSourceWhen(table, whenInput, tables, linked, hops, `${what}.when`)
		const fixed: string[] = [principal]
		if (expires !== undefined) fixed[fixed.length] = expires
		const read = when === undefined ? [] : conditionColumns(when)
		for (let position = 0; position < read.length; position++) {
			fixed[fixed.length] = read[position] ?? ''
		}
		for (let position = 0; position < fixed.length; position++) {
			const name = fixed[position] ?? ''
			if (name === table.version) {
				throw new PolicyError(`${what}: ${name} is the version column, which every update rewrites; it decides nothing a row confers`)
			}
			if (inSet(table.update, name) || hasOwn(table.columnWrites, name)) {
				throw new PolicyError(`${what}: ${name} decides what a row confers, so no update writes it; replace the row instead`)
			}
		}
		if (principal === node || principal === table.version || hasOwn(table.files, principal)) {
			throw new PolicyError(`${what}.principal ${principal} is a column the layer stamps; it holds the principal the row names`)
		}
		if (principalPath === undefined) refuseReferencing(table, principal, `${what}.principal`, 'holds the principal', undefined)
		const assign = parseAssign(table, policy, expires, what)
		if (principal === table.createdBy && principalPath !== undefined) {
			throw new PolicyError(`${what}.principal ${principal} is the createdBy column, which holds a principal; a principal path starts at a foreign key`)
		}
		// The layer stamps createdBy with the writer, so every row such a source confers names its writer.
		if (principal === table.createdBy && assign !== undefined && !assign.self) {
			throw new PolicyError(
				`${what}.principal ${principal} is the createdBy column, so every inserted row names its writer: state assign: { self: true }`,
			)
		}
		sources[sources.length] = freeze({ relation, dimension, table: table.name, principal, principalPath, node, expires, when, assign })
	}
	return freeze(sources)
}

/**
 * `confers.<relation>.when`: a condition on the source row, which may follow one foreign key to the row it names (the far
 * side of a many-to-many source). What it reads decides whom the relation reaches, so it is held as the principal is:
 * no update writes it, on the source or on the far row, and nothing a write elsewhere cascades rewrites it.
 */
function parseSourceWhen(
	table: LinkedTable,
	input: unknown,
	tables: (name: string) => ConditionTable | undefined,
	linked: (name: string) => LinkedTable | undefined,
	hops: HopRule,
	what: string,
): ConditionModel {
	const condition = parseCondition(input, table, tables, what, hops)
	const visit = (node: ConditionModel): void => {
		if (node.kind === 'not') {
			visit(node.term)
		} else if (node.kind === 'some') {
			// Every writer of the naming table adds and removes such rows; no rule holds a set of rows still.
			throw new PolicyError(
				`${what}: a relation's condition takes no some or none: the rows naming a source row are written outside its delegation bound`,
			)
		} else if (node.kind === 'test') {
			const hop = node.hops[0]
			if (node.hops.length > 1) {
				// The far row is read inside every relation term, beside a principal path, four subqueries deep under a reveal.
				throw new PolicyError(`${what}: a relation's condition follows at most one foreign key, to the row the source row names`)
			}
			if (hop !== undefined) farColumn(table, hop, node.column, linked, what)
		} else {
			for (let index = 0; index < node.terms.length; index++) {
				const term = node.terms[index]
				if (term !== undefined) visit(term)
			}
		}
	}
	visit(condition)
	return condition
}

/** The column a relation's condition tests on the row one foreign key of the source names: fixed like a principal. */
function farColumn(
	table: LinkedTable,
	hop: ConditionHop,
	held: string,
	linked: (name: string) => LinkedTable | undefined,
	what: string,
): void {
	refuseReferencing(table, hop.column, what, "starts the condition's path", hop)
	const target = linked(hop.table)
	if (target === undefined) {
		throw new PolicyError(`${what}: ${table.name}.${hop.column} references ${hop.table}, which has no policy`)
	}
	if (target.view) {
		throw new PolicyError(`${what}: ${hop.table} is a view, whose rows change with every write to the tables it reads`)
	}
	if (target.queue !== undefined) {
		throw new PolicyError(`${what}: ${hop.table} is a queue table, whose rows the layer rewrites on every claim`)
	}
	const scope = target.scope
	if (scope.mode === 'dimension' && scope.container === undefined) {
		// Its key is the inserting Ref's, so a deferred foreign key lets a delete and an insert re-point the source rows.
		throw new PolicyError(
			`${what}: ${hop.table} is a top-level dimension table, whose key an insert takes from its Ref; a relation's condition reads a row whose key the layer generates`,
		)
	}
	if (scope.mode !== 'reference') {
		refuseReferencing(target, scope.key, what, "is the key the condition's path follows", undefined)
	}
	if (held === target.version) {
		throw new PolicyError(`${what}: ${hop.table}.${held} is the version column, which every update rewrites; it decides nothing a row confers`)
	}
	if (inSet(target.update, held) || hasOwn(target.columnWrites, held)) {
		throw new PolicyError(`${what}: ${hop.table}.${held} decides what a row confers, so no update of ${hop.table} writes it; replace the row instead`)
	}
	if (chainColumn(target, held)) {
		throw new PolicyError(`${what}: ${hop.table}.${held} is a containment column, which a move rewrites; it decides nothing a row confers`)
	}
	refuseReferencing(target, held, what, 'decides what a row confers', undefined)
}

/**
 * `confers.<relation>.principal`: a column of the source, or `<column>.<principal column>`, one single-column foreign key
 * of the source into the key of a table P whose column holds the principal. Every column that decides the principal is
 * one no update writes, on P as on the source, so a row names someone else only as a new row its insert bounds.
 */
function parsePrincipal(
	table: LinkedTable,
	input: unknown,
	linked: (name: string) => LinkedTable | undefined,
	what: string,
): { readonly column: string; readonly path: PrincipalPath | undefined } {
	const field = `${what}.principal`
	if (typeof input !== 'string') {
		throw new PolicyError(`${field} names ${String(input)}, which is not a column of ${table.name}`)
	}
	const segments = splitPath(input)
	if (segments.length === 1) {
		if (!inSet(table.columns, input)) {
			throw new PolicyError(`${field} names ${input}, which is not a column of ${table.name}`)
		}
		return { column: input, path: undefined }
	}
	if (segments.length !== 2) {
		throw new PolicyError(`${field} ${input} follows more than one foreign key; a principal path is <column>.<principal column>`)
	}
	const column = segments[0] ?? ''
	const held = segments[1] ?? ''
	// A move rewrites a chain column (ON UPDATE CASCADE), and the layer stamps the key and the version: none is fixed.
	const own = table.scope.mode === 'reference' ? undefined : table.scope.key
	if (column === own || column === table.version || hasOwn(table.files, column) || chainColumn(table, column)) {
		throw new PolicyError(
			`${field}: ${table.name}.${column} is a key, a containment, a version or a file column, which the layer stamps or a move rewrites; a principal path starts at a foreign key no update writes`,
		)
	}
	const hop = singleForeignKey(table, column, field)
	const target = linked(hop.table)
	if (target === undefined) {
		throw new PolicyError(`${field}: ${table.name}.${column} references ${hop.table}, which has no policy`)
	}
	if (target.view) {
		throw new PolicyError(`${field}: ${hop.table} is a view, whose rows change with every write to the tables it reads; a table holds the principal`)
	}
	if (target.queue !== undefined) {
		throw new PolicyError(`${field}: ${hop.table} is a queue table, whose rows the layer rewrites on every claim`)
	}
	const scope = target.scope
	if (scope.mode !== 'dimension' && scope.mode !== 'child' && scope.mode !== 'app') {
		throw new PolicyError(`${field}: ${hop.table} is a ${scope.mode} table; the principal is held by a table whose key ${column} references`)
	}
	if (scope.mode === 'dimension' && scope.container === undefined) {
		// Its key is the inserting Ref's, so a deferred foreign key lets a delete and an insert re-point the source rows.
		throw new PolicyError(
			`${field}: ${hop.table} is a top-level dimension table, whose key an insert takes from its Ref; the principal is held by a table whose key the layer generates`,
		)
	}
	if (scope.key !== hop.key) {
		throw new PolicyError(`${field}: ${table.name}.${column} references ${hop.table}.${hop.key}, not its key ${scope.key}`)
	}
	// Only the hop's own key, or a tenant-holding one that maps the column to the same key, may hold the start column.
	refuseReferencing(table, column, field, 'starts the principal path', hop)
	refuseReferencing(target, scope.key, field, 'is the key the principal path follows', undefined)
	if (!inSet(target.columns, held)) {
		throw new PolicyError(`${field}: ${held} is not a column of ${hop.table}`)
	}
	if (held === target.version) {
		throw new PolicyError(`${field}: ${hop.table}.${held} is the version column, which every update rewrites; it decides nothing a row confers`)
	}
	if (inSet(target.update, held) || hasOwn(target.columnWrites, held)) {
		throw new PolicyError(`${field}: ${hop.table}.${held} decides whom a row names, so no update of ${hop.table} writes it; replace the row instead`)
	}
	if (held === scope.key || hasOwn(target.files, held) || inSet(target.json, held) || chainColumn(target, held)) {
		throw new PolicyError(`${field}: ${hop.table}.${held} is a key, a containment, a file or a JSON column; it holds no principal`)
	}
	refuseReferencing(target, held, field, 'holds the principal', undefined)
	return { column, path: freeze({ table: hop.table, key: hop.key, column: held }) }
}

function chainColumn(table: Pick<TableModel, 'chain'>, column: string): boolean {
	for (let index = 0; index < table.chain.length; index++) {
		if (table.chain[index]?.column === column) return true
	}
	return false
}

/**
 * A column that decides whom a row names references nothing but `hop` (a key into `hop.table` that maps it to
 * `hop.key`): the column list carries no foreign key's actions, and one that cascades on update would let a write to
 * the referenced table change whom every row names.
 */
function refuseReferencing(
	table: Pick<TableModel, 'name' | 'foreignKeys'>,
	column: string,
	field: string,
	role: string,
	hop: { readonly table: string; readonly key: string } | undefined,
): void {
	for (let index = 0; index < table.foreignKeys.length; index++) {
		const key = table.foreignKeys[index]
		if (key === undefined) continue
		for (let position = 0; position < key.columns.length; position++) {
			if (key.columns[position] !== column) continue
			if (hop !== undefined && key.table === hop.table && key.references[position] === hop.key) continue
			throw new PolicyError(
				`${field}: ${table.name}.${column} ${role} and is a column of a foreign key to ${key.table}, which an update there may rewrite; it references nothing else`,
			)
		}
	}
}

function parseAssign(
	table: LinkedTable,
	policy: Readonly<Record<string, unknown>>,
	expires: string | undefined,
	what: string,
): RelationSource['assign'] {
	const input = ownEntry(policy, 'assign')
	if (table.actions.insert.length === 0) {
		if (input !== undefined) {
			throw new PolicyError(`${what}.assign: ${table.name} has no insert action, so no handler writes a row to delegate with`)
		}
		return undefined
	}
	if (input === undefined) {
		throw new PolicyError(
			`${what}: inserting a row of ${table.name} (${table.actions.insert.join(', ')}) delegates the relation; state assign: { maxDays?, self? }`,
		)
	}
	const assign = plainRecord(input, `${what}.assign`)
	onlyFields(assign, ASSIGN_FIELDS, `${what}.assign`)
	const maxDays = ownEntry(assign, 'maxDays')
	if (maxDays !== undefined && (typeof maxDays !== 'number' || !isSafeInteger(maxDays) || maxDays < 1 || maxDays > MAX_ASSIGN_DAYS)) {
		throw new PolicyError(`${what}.assign.maxDays takes a whole number of days from 1 to ${MAX_ASSIGN_DAYS}`)
	}
	if (maxDays !== undefined && expires === undefined) {
		throw new PolicyError(`${what}.assign.maxDays bounds a row's expires, which the relation does not declare`)
	}
	const self = ownEntry(assign, 'self')
	if (self !== undefined && self !== true) {
		throw new PolicyError(`${what}.assign.self takes true`)
	}
	return freeze({ maxDays: typeof maxDays === 'number' ? maxDays : undefined, self: self === true })
}

/** The own columns a condition reads. */
function conditionColumns(condition: ConditionModel): readonly string[] {
	if (condition.kind === 'test') {
		return condition.hops.length === 0 ? [condition.column] : [condition.hops[0]?.column ?? '']
	}
	if (condition.kind === 'not') {
		return conditionColumns(condition.term)
	}
	if (condition.kind === 'some') {
		return [condition.hops[0]?.column ?? condition.key]
	}
	const columns: string[] = []
	for (let index = 0; index < condition.terms.length; index++) {
		const term = condition.terms[index]
		const inner = term === undefined ? [] : conditionColumns(term)
		for (let position = 0; position < inner.length; position++) {
			columns[columns.length] = inner[position] ?? ''
		}
	}
	return columns
}

/** A table's scope with nothing left to derive, and its containment chain. */
interface Resolved {
	readonly scope: ScopeModel
	readonly chain: readonly Container[]
}

function resolveChain(
	table: ParsedTable,
	byName: Readonly<Record<string, ParsedTable>>,
	owners: Readonly<Record<string, ParsedTable>>,
	containment: Containment,
	chainOf: (table: ParsedTable) => readonly Container[],
): Resolved {
	/**
	 * The links above `dimension`: the chain of the table that owns it, whose ancestors' columns a contained row carries
	 * under the same names; past a dimension no table owns, the vocabulary's ancestry on the `<dimension>_id` convention.
	 */
	const above = (dimension: string): readonly Container[] => {
		const owner = ownEntry(owners, dimension)
		if (owner !== undefined) {
			return chainOf(owner)
		}
		const container = ownEntry(containment, dimension)?.container
		return container === undefined ? freeze([]) : prepend({ dimension: container, column: `${container}_id` }, above(container))
	}
	const scope = table.scope
	if (scope.mode === 'dimension') {
		const container = scope.container
		if (container === undefined) {
			return { scope, chain: freeze([]) }
		}
		const owner = ownEntry(owners, container.dimension)
		if (owner !== undefined) {
			requireReference(table, container, owner, (column) => `scope.in: { column: '${column}' }`)
			requireCoveringKey(table, container, owner, chainOf(owner))
		}
		return { scope, chain: prepend(container, above(container.dimension)) }
	}
	if (scope.mode !== 'child') {
		return { scope, chain: freeze([]) }
	}
	const parent = ownEntry(byName, scope.parent)
	if (parent === undefined || parent.scope.mode !== 'dimension') {
		throw new PolicyError(`${table.name}: the parent ${scope.parent} must be a dimension table`)
	}
	const parentChain = chainOf(parent)
	const expected: string[] = []
	for (let index = 0; index < parentChain.length; index++) {
		expected[index] = parentChain[index]?.column ?? ''
	}
	const dimension = parent.scope.dimension
	const link = { dimension, column: scope.column ?? parentColumn(table, `${dimension}_id`, scope.parent) }
	// A view has no foreign key: its rows are read through the parent row its parent column names (ADR-0072).
	if (table.view) {
		const inherit = scope.inherit ?? freeze(carried(table, expected))
		for (let index = 0; index < inherit.length; index++) {
			if (!includes(expected, inherit[index])) {
				throw new PolicyError(
					`${table.name}: inherits ${inherit[index]}, which is not a containment column of ${scope.parent} (${expected.join(', ') || 'none'})`,
				)
			}
		}
		return { scope: freeze({ mode: 'child', parent: scope.parent, key: scope.key, column: link.column, inherit }), chain: freeze([link]) }
	}
	const inherit = scope.inherit ?? freeze(expected)
	const inherited = nameSet(inherit)
	let matches = inherit.length === expected.length && namesOf(inherited).length === expected.length
	for (let index = 0; index < expected.length; index++) {
		matches = matches && inSet(inherited, expected[index])
	}
	if (!matches) {
		throw new PolicyError(
			`${table.name}: must inherit exactly the containment columns of ${scope.parent} (${
				expected.join(', ') || 'none'
			}), so a composite foreign key keeps it in scope`,
		)
	}
	requireReference(table, link, parent, (column) => `scope.column: '${column}'`)
	requireCoveringKey(table, link, parent, parentChain)
	return {
		scope: freeze({ mode: 'child', parent: scope.parent, key: scope.key, column: link.column, inherit }),
		chain: prepend(link, parentChain),
	}
}

/** The columns of `names` that `table` has: the parent's containment columns a view carries, which a join of it compares. */
function carried(table: ParsedTable, names: readonly string[]): readonly string[] {
	const found: string[] = []
	for (let index = 0; index < names.length; index++) {
		const name = names[index] ?? ''
		if (inSet(table.columns, name)) found[found.length] = name
	}
	return found
}

/** Whether a foreign key of `table` takes `column` to `key` of `target`, alone or as part of a composite key. */
function references(table: ParsedTable, column: string, target: string, key: string): boolean {
	for (let index = 0; index < table.foreignKeys.length; index++) {
		const foreignKey = table.foreignKeys[index]
		if (foreignKey === undefined || foreignKey.table !== target) {
			continue
		}
		for (let position = 0; position < foreignKey.columns.length; position++) {
			if (foreignKey.columns[position] === column && foreignKey.references[position] === key) {
				return true
			}
		}
	}
	return false
}

/**
 * A containment column is a foreign key to the key of the table that owns the container: a column that only shares
 * the convention's name would place a row in a scope its real reference contradicts.
 */
function requireReference(table: ParsedTable, link: Container, owner: ParsedTable, fix: (column: string) => string): void {
	const key = owner.scope.mode === 'dimension' ? owner.scope.key : ''
	if (references(table, link.column, owner.name, key)) {
		return
	}
	const names = namesOf(table.columns)
	const candidates: string[] = []
	for (let index = 0; index < names.length; index++) {
		const name = names[index] ?? ''
		if (references(table, name, owner.name, key)) {
			candidates[candidates.length] = name
		}
	}
	const [only] = candidates
	const hint = candidates.length === 1 && only !== undefined
		? `state ${fix(only)}`
		: `add a foreign key from ${link.column} to ${owner.name} (${key}) in a migration`
	throw new PolicyError(`${table.name}: ${link.column} is not a foreign key to ${owner.name}.${key}, which owns ${link.dimension}; ${hint}`)
}

/**
 * The columns a row inherits from its owner's chain are bound to the owner's own values by one composite foreign key,
 * with the containment column: `(project_id, org_id) references projects (id, org_id)`. A `Within` of an ancestor
 * reads a row by its inherited column alone, so a column the database does not tie to the owner would place the row
 * in a scope its owner is not in.
 */
function requireCoveringKey(table: ParsedTable, link: Container, owner: ParsedTable, ownerChain: readonly Container[]): void {
	if (ownerChain.length === 0) {
		return
	}
	const key = owner.scope.mode === 'dimension' ? owner.scope.key : ''
	const pairs: [string, string][] = [[link.column, key]]
	for (let index = 0; index < ownerChain.length; index++) {
		const column = ownerChain[index]?.column ?? ''
		if (!inSet(table.columns, column)) {
			// The chain check refuses the missing column itself, with the message that names it.
			return
		}
		pairs[pairs.length] = [column, column]
	}
	for (let index = 0; index < table.foreignKeys.length; index++) {
		const foreignKey = table.foreignKeys[index]
		if (foreignKey !== undefined && foreignKey.table === owner.name && coversPairs(foreignKey, pairs)) {
			return
		}
	}
	const columns: string[] = []
	const referenced: string[] = []
	for (let index = 0; index < pairs.length; index++) {
		columns[index] = pairs[index]?.[0] ?? ''
		referenced[index] = pairs[index]?.[1] ?? ''
	}
	throw new PolicyError(
		`${table.name}: ${link.column} and the chain it inherits must be one foreign key to ${owner.name}, so a row lies where its ${link.dimension} lies; add foreign key (${
			columns.join(', ')
		}) references ${owner.name} (${referenced.join(', ')}) in a migration, with unique (${referenced.join(', ')}) on ${owner.name}`,
	)
}

/**
 * The column pairs of the covering key a containment column follows (`requireCoveringKey`): the column and the key,
 * then each column of the owner's chain, which the contained row carries under the same name.
 */
function containmentPairs(column: string, key: string, ownerChain: readonly Container[]): [string, string][] {
	const pairs: [string, string][] = [[column, key]]
	for (let index = 0; index < ownerChain.length; index++) {
		const link = ownerChain[index]
		if (link !== undefined) pairs[pairs.length] = [link.column, link.column]
	}
	return pairs
}

/**
 * The column pairs a foreign key from `column` of `table` to a row keyed by `key` with chain `chain` holds to keep that
 * row in `table`'s own tenant: the column and the key, then each ancestor of `chain` that `table` also lies in.
 */
function tenantPairs(table: Resolved, column: string, key: string, chain: readonly Container[]): [string, string][] {
	const pairs: [string, string][] = [[column, key]]
	for (let index = 0; index < chain.length; index++) {
		const link = chain[index]
		const shared = link === undefined ? undefined : nodeColumnOf(table, link.dimension)
		if (link !== undefined && shared !== undefined) pairs[pairs.length] = [shared, link.column]
	}
	return pairs
}

/**
 * The ancestor columns of a tenant key (every pair but the first) must be NOT NULL: under MATCH SIMPLE a null one skips
 * the key, and a row written raw with it null would reach another tenant's row.
 */
function requireNotNullAncestors(
	what: string,
	table: { readonly name: string; readonly notNull: NameSet },
	pairs: readonly (readonly [string, string])[],
): void {
	const nullable: string[] = []
	for (let index = 1; index < pairs.length; index++) {
		const column = pairs[index]?.[0] ?? ''
		if (!inSet(table.notNull, column)) nullable[nullable.length] = column
	}
	if (nullable.length > 0) {
		throw new PolicyError(
			`${what}: ${nullable.join(', ')} of ${table.name} may be null, and a null skips the foreign key that holds the row's tenant; declare ${
				nullable.join(', ')
			} not null and run fabrika db codegen`,
		)
	}
}

/** One foreign key to `table` of exactly `pairs`: a further nullable column would let the database skip the whole key. */
function holdsExactly(foreignKeys: readonly ForeignKey[], table: string, pairs: readonly (readonly [string, string])[]): boolean {
	for (let index = 0; index < foreignKeys.length; index++) {
		const foreignKey = foreignKeys[index]
		if (foreignKey !== undefined && foreignKey.table === table && foreignKey.columns.length === pairs.length && coversPairs(foreignKey, pairs)) {
			return true
		}
	}
	return false
}
/** Whether every `[column, referenced]` pair is a column of `foreignKey` with that referenced column. */
function coversPairs(foreignKey: ForeignKey, pairs: readonly (readonly [string, string])[]): boolean {
	for (let index = 0; index < pairs.length; index++) {
		const [column, referenced] = pairs[index] ?? ['', '']
		let found = false
		for (let position = 0; position < foreignKey.columns.length; position++) {
			found = found || (foreignKey.columns[position] === column && foreignKey.references[position] === referenced)
		}
		if (!found) {
			return false
		}
	}
	return true
}

/** Every foreign key names a table of the column list and columns it has. */
function checkForeignKeys(table: ParsedTable, byName: Readonly<Record<string, ParsedTable>>): void {
	for (let index = 0; index < table.foreignKeys.length; index++) {
		const foreignKey = table.foreignKeys[index]
		if (foreignKey === undefined) {
			continue
		}
		const target = ownEntry(byName, foreignKey.table)
		if (target === undefined) {
			throw new PolicyError(`${table.name}: a foreign key references ${foreignKey.table}, which is not a table of the column list`)
		}
		for (let position = 0; position < foreignKey.references.length; position++) {
			const referenced = foreignKey.references[position]
			if (!inSet(target.columns, referenced)) {
				throw new PolicyError(`${table.name}: a foreign key references ${foreignKey.table}.${String(referenced)}, which is not a column`)
			}
		}
	}
}

/** A child's column for its parent defaults to `<parent dimension>_id`. */
function parentColumn(table: ParsedTable, column: string, parent: string): string {
	if (!inSet(table.columns, column)) {
		throw new PolicyError(
			`${table.name}: scope.column defaults to ${column} (the key of its parent ${parent}), which is not a column; state scope.column (columns: ${
				namesOf(table.columns).join(', ')
			})`,
		)
	}
	return column
}

type PolicyOf<P, T> = T extends keyof P ? P[T] : never
type ScopeOf<P, T> = PolicyOf<P, T> extends { readonly scope: infer S } ? S : never

export type Operation = 'read' | 'insert' | 'update' | 'delete'

/**
 * The action, or the union of the actions, of operation `Op` on table `T`; `never` when the policy names none, and for
 * the read of a table read with `'any'` (`ReadsAny`).
 */
export type ActionOf<P, T, Op extends Operation> = PolicyOf<P, T> extends { readonly actions: infer Acts }
	? Acts extends { readonly [K in Op]: infer A } ? A extends typeof READ_ANY ? never
		: A extends string ? A
		: A extends readonly (infer L extends string)[] ? L
		: never
	: never
	: never

/** Whether table `T` is read with `'any'`: by every `app` endpoint, job and webhook, whatever its action. */
export type ReadsAny<P, T> = PolicyOf<P, T> extends { readonly actions: { readonly read: typeof READ_ANY } } ? true : false

export type DimensionOf<P, T> = ScopeOf<P, T> extends { readonly dimension: infer D extends string } ? D : never
export type ContainerOf<P, T> = ScopeOf<P, T> extends { readonly in: { readonly dimension: infer D extends string } } ? D : never
/** The dimension that lists and inserts of T are scoped by: its container, or for a top-level table its own. */
export type ListDimensionOf<P, T> = [ContainerOf<P, T>] extends [never] ? DimensionOf<P, T> : ContainerOf<P, T>
export type ParentOf<P, T> = ScopeOf<P, T> extends { readonly child: infer C extends string } ? C : never

export type DimensionTableName<P> = { [K in keyof P]: P[K] extends { readonly scope: { readonly dimension: string } } ? K : never }[keyof P] & string
export type ChildTableName<P> = { [K in keyof P]: P[K] extends { readonly scope: { readonly child: string } } ? K : never }[keyof P] & string
export type ApplicationTableName<P> = { [K in keyof P]: P[K] extends { readonly scope: { readonly app: string } } ? K : never }[keyof P] & string

type ListedColumns<P, T, Field extends 'insert' | 'update'> = PolicyOf<P, T> extends { readonly [K in Field]: readonly (infer C extends string)[] }
	? C
	: never

type Flat<T> = { [K in keyof T]: T[K] }

type ColumnPoliciesOf<P, T> = PolicyOf<P, T> extends { readonly columns: infer C } ? C : never
type TableReadAction<P, T> = PolicyOf<P, T> extends { readonly scope: { readonly read: infer A } } ? A : ActionOf<P, T, 'read'>
/** Columns whose own read actions leave out one of the table's: no read by the table's read action returns them. */
type RestrictedColumns<P, T> = [ColumnPoliciesOf<P, T>] extends [never] ? never
	: {
		[K in keyof ColumnPoliciesOf<P, T>]: ColumnPoliciesOf<P, T>[K] extends { readonly read: infer R }
			? ([TableReadAction<P, T>] extends [R extends readonly (infer L extends string)[] ? L : R] ? never : K)
			: never
	}[keyof ColumnPoliciesOf<P, T>]

/** A row of table `T` as a store reads it, by the table's read action. */
export type PolicyRow<DB, P, T> = T extends keyof DB
	? WithJson<Flat<Omit<Selectable<DB[T]>, RestrictedColumns<P, T>>>, JsonSchemasOf<P, T>, DB[T], 'output'>
	: never
export type InsertValues<DB, P, T> = T extends keyof DB
	? WithJson<Flat<Pick<Insertable<DB[T]>, ListedColumns<P, T, 'insert'> & keyof Insertable<DB[T]>>>, JsonSchemasOf<P, T>, DB[T], 'input'>
	: never
export type UpdateValues<DB, P, T> = T extends keyof DB
	? WithJson<Flat<Pick<Updateable<DB[T]>, ListedColumns<P, T, 'update'> & keyof Updateable<DB[T]>>>, JsonSchemasOf<P, T>, DB[T], 'input'>
	: never

/** The values a store inserts into table `T` of a `defineTables` result: `TableInsert<typeof tables, 'deals'>`. */
export type TableInsert<Tb, T> = Tb extends Tables<infer DB, infer P> ? InsertValues<DB, P, T> : never
/** The values a store updates in table `T` of a `defineTables` result: `TableUpdate<typeof tables, 'deals'>`. */
export type TableUpdate<Tb, T> = Tb extends Tables<infer DB, infer P> ? UpdateValues<DB, P, T> : never

/** What a mutation answers: the key, and the new version of a versioned table. It returns no row data. */
export type Acknowledgement<P, T> = PolicyOf<P, T> extends { readonly version: string } ? { readonly id: string; readonly version: number }
	: { readonly id: string }

/** A move also answers the object's new containment chain, by dimension. */
export type MoveAcknowledgement<P, T> = Acknowledgement<P, T> & { readonly chain: Readonly<Record<string, string>> }

/** A table with a version column takes `{ expectVersion }` on update; one without takes nothing. */
export type VersionArguments<P, T> = PolicyOf<P, T> extends { readonly version: string } ? [options: { readonly expectVersion: number }] : []

/** Children of T that a select of T can join: their read action is T's read action. */
export type JoinableChildren<DB, P, T> = {
	[K in ChildTableName<P> as ParentOf<P, K> extends T ? (ActionOf<P, K, 'read'> extends ActionOf<P, T, 'read'> ? K : never) : never]: PolicyRow<
		DB,
		P,
		K
	>
}
