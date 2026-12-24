// The mini-ORM's handle types: what `ctx.db` holds for each access form, looked up in a `DbIndex` an application's kit
// builds once. Types only, so `@fabrika/db/tables` exports them to the browser-safe contract. A method an endpoint
// may not call is an `Unavailable` tuple: calling it fails at the call, and the message names the fix.

import type { Selectable, Updateable } from 'kysely'
import type { RowRef } from './capability'
import type { ComparableColumn, ConditionTuple } from './description'
import type { FileReference } from './file-references'
import type {
	ActionOf,
	ApplicationTableName,
	ChildTableName,
	DimensionOf,
	DimensionTableName,
	InsertValues,
	JsonSchemasOf,
	ListDimensionOf,
	ParentOf,
	ReadsAny,
	Tables,
	UpdateValues,
	WithJson,
} from './policy'
import type { AggregateRow, AggregateSpec } from './store'
import type { VocabularyContainerOf } from './vocabulary-tables'

/** A member an endpoint may not use. It has no call signature, so a call fails at its line with this message. */
export type Unavailable<Message extends string> = readonly [unavailable: Message]

/** A query reads; a mutation also writes and locks; a job reads, and writes only inside its fenced transaction. */
export type DataKind = 'query' | 'mutation' | 'job'

/** What an endpoint's access form makes of `ctx.db.target`: one object (`on`), or a scope to read and insert in (`in`). */
export type TargetForm = 'on' | 'in'

type Flat<T> = { [K in keyof T]: T[K] }

type PolicyOf<P, T> = T extends keyof P ? P[T] : never

type ModeOf<P, T> = PolicyOf<P, T> extends { readonly scope: infer S } ? S extends { readonly dimension: string } ? 'dimension'
	: S extends { readonly child: string } ? 'child'
	: S extends { readonly app: string } ? 'app'
	: S extends { readonly reference: string } ? 'reference'
	: never
	: never

/** The actions a table's `actions.appRead` or `actions.appCount` lists; `never` when it lists none. */
type AppActionsOf<P, T, F extends 'appRead' | 'appCount'> = PolicyOf<P, T> extends
	{ readonly actions: { readonly [K in F]: readonly (infer A extends string)[] } } ? A
	: never

/** Each column that declares its own read actions, by column: the union of the actions it lists. */
type ColumnReadsOf<P, T> = PolicyOf<P, T> extends { readonly columns: infer C } ? {
		readonly [K in keyof C as C[K] extends { readonly read: string | readonly string[] } ? K : never]: C[K] extends
			{ readonly read: infer A extends string | readonly string[] } ? A extends readonly (infer L extends string)[] ? L : A
			: never
	}
	: Record<never, never>

/** The actions the table's `when` narrows; every action of a policy typed wider than its literal, which may hold one. */
type ConditionedOf<P, T> = PolicyOf<P, T> extends { readonly when?: infer W } ? keyof NonNullable<W> & string : never

type ColumnPoliciesOf<P, T> = PolicyOf<P, T> extends { readonly columns: infer C } ? C : never

/** The actions a column's own `write` names: one action, or each of a list. */
type WriteActionsOf<P> = P extends { readonly write: infer W } ? W extends readonly (infer L extends string)[] ? L : W extends string ? W : never
	: never

/** The columns that list `A` among their own write actions. */
type ColumnsWrittenBy<C, A> = { [K in keyof C]: [A] extends [WriteActionsOf<C[K]>] ? K : never }[keyof C]

/**
 * Each action that updates the table, with the values a capability of it updates: the update action its update list,
 * a column's own write action the columns that list it (an update action both), and no other.
 */
type UpdatesOf<DB, P, T extends keyof DB> =
	& { readonly [A in ActionOf<P, T, 'update'>]: UpdateValues<DB, P, T> }
	& {
		readonly [A in ColumnWriteAction<ColumnPoliciesOf<P, T>>]: WithJson<
			Flat<Pick<Updateable<DB[T]>, ColumnsWrittenBy<ColumnPoliciesOf<P, T>, A> & keyof Updateable<DB[T]>>>,
			JsonSchemasOf<P, T>,
			DB[T],
			'input'
		>
	}

type ColumnWriteAction<C> = { [K in keyof C]: WriteActionsOf<C[K]> }[keyof C]

/** One table, as every handle reads it. */
export interface IndexedTable {
	readonly mode: 'dimension' | 'child' | 'app' | 'reference'
	/** The dimension a dimension table owns. */
	readonly dimension: string
	/** The dimension its rows are listed and inserted in: the container's, or a top-level table's own. */
	readonly list: string
	/** A child table's parent table. */
	readonly parent: string
	/** `read` is `never` for a table read with `'any'` (`readsAny`). */
	readonly actions: { readonly read: string; readonly insert: string; readonly update: string; readonly delete: string }
	/** An application table read with `'any'`: every `app` endpoint, job and webhook reads it, no public procedure or scoped site. */
	readonly readsAny: boolean
	/** The actions besides `read` with which an `app` endpoint lists every row (`actions.appRead`). */
	readonly appRead: string
	/** The actions with which an `app` endpoint only counts every row (`actions.appCount`). */
	readonly appCount: string
	/** Every column, before any is hidden. */
	readonly row: object
	/** The columns that declare their own read action. */
	readonly reads: object
	/** The actions whose `when` narrows the rows they reach. */
	readonly conditioned: string
	readonly insert: object
	readonly update: object
	/** Each action that updates the table, with the values it updates (`columns: { assignee: { write: 'tasks.assign' } }`). */
	readonly writes: object
	/** The containment columns a row carries: what a scoped write stamps from its capability, and an unscoped one takes. */
	readonly chain: string
	/** The dimensions whose `Ref` reaches the table: a dimension table's own and every dimension of its chain. */
	readonly refs: string
	/** The dimensions whose `Within` lists the table: every dimension of its chain, and a dimension table's own. */
	readonly reach: string
	readonly versioned: boolean
	/** A queue table: its rows are claimed and finished through `row.ref`. */
	readonly queued: boolean
	/** A view: read like its scope's tables, written by no site (ADR-0072). */
	readonly view: boolean
}

type IndexedTableOf<DB, P, T extends keyof P & keyof DB & string, V = unknown> = {
	readonly mode: ModeOf<P, T>
	readonly dimension: DimensionOf<P, T>
	readonly list: ListDimensionOf<P, T>
	readonly parent: ParentOf<P, T>
	readonly actions: {
		readonly read: ActionOf<P, T, 'read'>
		readonly insert: ActionOf<P, T, 'insert'>
		readonly update: ActionOf<P, T, 'update'>
		readonly delete: ActionOf<P, T, 'delete'>
	}
	readonly readsAny: ReadsAny<P, T>
	readonly appRead: AppActionsOf<P, T, 'appRead'>
	readonly appCount: AppActionsOf<P, T, 'appCount'>
	readonly row: WithJson<WithFiles<RowType<DB[T]>, FileColumnsOf<P, T>>, JsonSchemasOf<P, T>, DB[T], 'output'>
	readonly reads: ColumnReadsOf<P, T>
	readonly conditioned: ConditionedOf<P, T>
	readonly insert: WithFiles<InsertValues<DB, P, T>, FileColumnsOf<P, T>>
	readonly update: WithFiles<UpdateValues<DB, P, T>, FileColumnsOf<P, T>>
	readonly writes: { readonly [A in keyof UpdatesOf<DB, P, T>]: WithFiles<UpdatesOf<DB, P, T>[A], FileColumnsOf<P, T>> }
	readonly chain: ChainColumns<P, T, V>
	readonly refs: DimensionOf<P, T> | ChainDimensions<P, T, V>
	readonly reach: ReachOf<P, T, V>
	readonly versioned: PolicyOf<P, T> extends { readonly version: string } ? true : false
	readonly queued: PolicyOf<P, T> extends { readonly queue: object } ? true : false
	readonly view: PolicyOf<P, T> extends { readonly view: true } ? true : false
}

type OwnerTable<P, D> = { [K in keyof P]: P[K] extends { readonly scope: { readonly dimension: D } } ? K : never }[keyof P]

/** The dimensions above `D` by the vocabulary `V`, nearest first: `never` without a vocabulary or at the top. */
type VocabularyAncestors<V, D> = VocabularyContainerOf<V, D> extends infer C extends string
	? [C] extends [never] ? never : C | VocabularyAncestors<V, C>
	: never

/**
 * A row's containment columns: a dimension table's container and its chain; a child's parent and its. Above a dimension
 * no table owns, the vocabulary's ancestry on the `<dimension>_id` convention, as the layer stamps it.
 */
type ChainColumns<P, T, V> = PolicyOf<P, T> extends { readonly scope: infer S } ? S extends {
		readonly in: { readonly dimension: infer C extends string; readonly column: infer Col extends string }
	} ? Col | ([OwnerTable<P, C>] extends [never] ? `${VocabularyAncestors<V, C>}_id` : ChainColumns<P, OwnerTable<P, C>, V>)
	: S extends { readonly child: infer Parent extends string; readonly column: infer Col extends string } ? Col | ChainColumns<P, Parent, V>
	: never
	: never

/** The dimensions of a row's containment chain: a dimension table's container and above; a child's parent and above. */
type ChainDimensions<P, T, V> = PolicyOf<P, T> extends { readonly scope: infer S }
	? S extends { readonly in: { readonly dimension: infer C extends string } }
		? C | ([OwnerTable<P, C>] extends [never] ? VocabularyAncestors<V, C> : ChainDimensions<P, OwnerTable<P, C>, V>)
	: S extends { readonly child: infer Parent extends string } ? DimensionOf<P, Parent> | ChainDimensions<P, Parent, V>
	: never
	: never

/** The dimensions whose `Within` lists table `T`: every dimension of its chain, and a dimension table's own. */
type ReachOf<P, T, V> = DimensionOf<P, T> | ChainDimensions<P, T, V>

/**
 * The dimensions outside its chain whose `Within` reads table `T` through a foreign key (`readThrough`); a child view's
 * are its parent's, as it is read through its parent row.
 */
type ReadThroughOf<P, T> = PolicyOf<P, T> extends { readonly readThrough: infer R } ? keyof R & string
	: PolicyOf<P, T> extends { readonly view: true; readonly scope: { readonly child: infer Parent extends string } } ? ReadThroughOf<P, Parent>
	: never

/**
 * A row as reads return it: the generated interface itself where no column has a separate write type, so a
 * diagnostic names it (`DealsTable`), and Kysely's `Selectable` of it otherwise.
 */
type RowType<R> = [R] extends [Selectable<R>] ? [Selectable<R>] extends [R] ? R : Selectable<R> : Selectable<R>

/** The file columns of table `T`'s policy (`files: { <column>: '<kind>' }`). */
type FileColumnsOf<P, T> = PolicyOf<P, T> extends { readonly files: infer F } ? keyof F & string : never

/** A row or write of a table with file columns: each holds a file reference, `null` where the column is nullable. */
type WithFiles<R, Files extends string> = [Files] extends [never] ? R
	: { [K in keyof R]: K extends Files ? (null extends R[K] ? FileReference | null : FileReference) : R[K] }

type ReferenceTableName<P> = { [K in keyof P]: P[K] extends { readonly scope: { readonly reference: string } } ? K : never }[keyof P] & string

/**
 * Every table of an application, and the lookups the handles need, built once by the kit (`defineApp`) so that each
 * endpoint's context is a property lookup, not a pass over the policies. `V`, the vocabulary, gives a row's chain above
 * a dimension no table owns, as the layer derives it.
 */
export type DbIndex<DB, P, V = unknown> = {
	readonly tables: { readonly [T in keyof P & keyof DB & string]: IndexedTableOf<DB, P, T, V> }
	/** Dimension → the table that owns it. */
	readonly owner: { readonly [T in DimensionTableName<P> as DimensionOf<P, T>]: T }
	/** Parent table → its child tables. */
	readonly children: { readonly [T in ChildTableName<P> as ParentOf<P, T>]: T }
	/** Dimension → the dimension tables listed in it: those it contains, and a top-level table its own. */
	readonly listed: { readonly [T in DimensionTableName<P> as ListDimensionOf<P, T>]: T }
	/**
	 * Dimension → the tables an `over` of it lists: each whose containment chain holds it, a dimension table its own, and
	 * each that reads through it (`readThrough`).
	 */
	readonly within: { readonly [T in DimensionTableName<P> | ChildTableName<P> as ReachOf<P, T, V> | ReadThroughOf<P, T>]: T }
	readonly references: ReferenceTableName<P>
	/** The application tables: an `app` endpoint reads and writes them. */
	readonly applications: ApplicationTableName<P>
	/** The dimension and child tables: an `app` endpoint reads each whose read action is its own. */
	readonly records: DimensionTableName<P> | ChildTableName<P>
}

/** What every handle type takes: a `DbIndex`. */
export interface AnyDbIndex {
	readonly tables: { readonly [table: string]: IndexedTable }
	readonly owner: object
	readonly children: object
	readonly listed: object
	readonly within: object
	readonly references: string
	readonly applications: string
	readonly records: string
}

type TableName<Ix extends AnyDbIndex> = keyof Ix['tables'] & string
type Lookup<M, K> = K extends keyof M ? M[K] & string : never
type OwnerOf<Ix extends AnyDbIndex, D> = Lookup<Ix['owner'], D>
type ChildrenOf<Ix extends AnyDbIndex, T> = Lookup<Ix['children'], T>
type ListedIn<Ix extends AnyDbIndex, D> = Lookup<Ix['listed'], D>
type WithinIn<Ix extends AnyDbIndex, D> = Lookup<Ix['within'], D>

/**
 * The columns a capability of `A` cannot read: each whose own read actions do not include every action of `A`. A union
 * `A` (an `anyOf` endpoint's, or a widened capability type) reads one only where no action of it is `Conditioned`: the
 * runtime answers it where every reaching action reads every row alone (`readsAsAction`), and the held ones are known
 * only per request.
 */
type HiddenFor<Reads, A, Conditioned> = {
	[C in keyof Reads]: [A] extends [never] ? C
		: [A] extends [Reads[C]] ? (IsSingle<A> extends true ? never : [Extract<A, Conditioned>] extends [never] ? never : C)
		: C
}[keyof Reads]

/** Whether `A` is one literal, not a union of several. */
type IsSingle<A, All = A> = [A] extends [never] ? false : A extends unknown ? ([All] extends [A] ? true : false) : never

/**
 * A row as a capability of `A` reads, filters and sorts it: a column whose own read actions leave out an action of `A`
 * is absent, and so is one a union `A` with a `when` may not read (`HiddenFor`). The type keeps the generated row's
 * name, so a read of a hidden column reports `Property 'margin' does not exist on type 'Omit<Selectable<DealsTable>, "margin">'`.
 */
export type RowFor<E extends IndexedTable, A extends string> = [HiddenFor<E['reads'], A, E['conditioned']>] extends [never] ? E['row']
	: Omit<E['row'], HiddenFor<E['reads'], A, E['conditioned']>>

/** What a paved-road write answers: the key, and the new version of a versioned table. */
export type Saved<E extends IndexedTable> = E['versioned'] extends true ? { readonly id: string; readonly version: number } : { readonly id: string }

/** A versioned table's update and remove take `{ expectVersion }`; another table's take nothing. */
export type VersionArguments<E extends IndexedTable> = E['versioned'] extends true ? [options: { readonly expectVersion: number }] : []

/** The values an insert takes: the columns of the table's `insert` list. */
type InsertValuesOf<E extends IndexedTable> = { [C in keyof E['insert']]: E['insert'][C] }

/** `onConflict` of an insert: the columns of a unique index the migrations create, and what a conflict does. */
export interface InsertConflict<E extends IndexedTable, M extends 'nothing' | 'update'> {
	readonly onConflict: { readonly columns: readonly ComparableColumn<E['row']>[]; readonly do: M }
}

/**
 * An insert: with `onConflict`, a conflict of its columns writes nothing (`'nothing'`, which answers `{ inserted: false }`)
 * or updates the conflicting row's update columns (`'update'`, which also needs the table's update action).
 */
export interface InsertMethod<E extends IndexedTable> {
	(values: InsertValuesOf<E>, options: InsertConflict<E, 'nothing'>): Promise<(Saved<E> & { readonly inserted: true }) | { readonly inserted: false }>
	(values: InsertValuesOf<E>, options: InsertConflict<E, 'update'>): Promise<Saved<E> & { readonly inserted: boolean }>
	// Last, so `Parameters` and `ReturnType`, which read the last signature, read the plain insert.
	(values: InsertValuesOf<E>): Promise<Saved<E>>
}

/** What a claim takes: how many rows to lease, at most `MAX_LIST_LIMIT`, and conditions on the columns its action reads. */
export interface ClaimOptions<Row> {
	readonly limit: number
	readonly where?: readonly ConditionTuple<Row>[]
}

/** A claimed row: the columns of the claim's action, its new `version`, and `ref`, which `tx.db.on(ref)` finishes it through. */
export type ClaimedRow<T extends string, E extends IndexedTable, A extends string> =
	& RowFor<E, A>
	& { readonly version: number; readonly ref: RowRef<T, A> }

type ClaimRefusal<K extends DataKind> = K extends 'query' ? 'claim leases rows, so it runs only in a job'
	: 'claim leases rows in a transaction of its own: a job calls it on ctx.db before ctx.transaction, never inside one or in a request'

/** `claim` of a queue table, in a job, for a capability of its update action. */
type Claim<T extends string, E extends IndexedTable, A extends string, K extends DataKind> = K extends 'job'
	? E['queued'] extends true ? [A] extends [E['actions']['update']] ? (options: ClaimOptions<RowFor<E, A>>) => Promise<ClaimedRow<T, E, A>[]>
		: Unavailable<`a claim of ${T} needs its update action '${E['actions']['update'] & string}', and this capability holds '${A}'`>
	: Unavailable<`${T} is not a queue table: declare queue: { attempts, due } in its policy`>
	: Unavailable<ClaimRefusal<K>>

type JobWrite = Unavailable<'a job writes inside ctx.transaction((tx) => …): use tx.db there'>

/**
 * `tx.db.on(row.ref)`: one claimed row, finished in the job's transaction. `update` writes the claim action's columns and,
 * with `done: true`, clears `due`; `remove` needs the table's delete action; `requeue` makes the row due again at `at`
 * (now by default) with no attempts.
 */
export interface ClaimedRowHandle<T extends string, E extends IndexedTable, A extends string, K extends DataKind> {
	readonly update: K extends 'mutation' ? (
			values: { [C in keyof UpdateValuesOf<E, A>]: UpdateValuesOf<E, A>[C] },
			options: { readonly expectVersion: number; readonly done?: boolean },
		) => Promise<Saved<E>>
		: JobWrite
	readonly remove: K extends 'mutation' ? [A] extends [E['actions']['delete']] ? (options: { readonly expectVersion: number }) => Promise<void>
		: [E['actions']['delete']] extends [never] ? Unavailable<`${T} allows no remove: its policy declares no delete action`>
		: Unavailable<`remove of a claimed ${T} row needs its delete action '${E['actions']['delete'] & string}', and this row was claimed with '${A}'`>
		: JobWrite
	readonly requeue: K extends 'mutation' ? (options?: { readonly at?: Date | string }) => Promise<Saved<E>> : JobWrite
}

/** The actions table `E` names: its read, insert, update and delete actions, and each column's own write action. */
type NamedActions<E extends IndexedTable> = (E['actions'][keyof E['actions']] | keyof E['writes']) & string

type Names<E extends IndexedTable, A extends string> = [A] extends [NamedActions<E>] ? true : false

/**
 * Whether an action of `A` is one of `Allowed`. An `app` capability of several actions, an `anyOf` endpoint's, allows
 * what any of them allows, as one role holding them; the runtime refuses an operation none of the held ones allows.
 */
type AnyAllowed<A extends string, Allowed> = [Extract<A, Allowed>] extends [never] ? false : true

/** `U`'s members as one object: the columns any action of an `app` capability updates, with their values. */
type Merged<U> = (U extends unknown ? (value: U) => void : never) extends (value: infer I) => void ? I : never

type Operation = 'insert' | 'update' | 'delete'

/**
 * `Member` in a mutation whose action is the table's `Op` action (`Allowed`, any action of an `app` capability's);
 * otherwise the message that says which fix applies.
 */
type Write<
	T extends string,
	E extends IndexedTable,
	Op extends Operation,
	A extends string,
	K extends DataKind,
	Member,
	Allowed extends boolean = [A] extends [E['actions'][Op]] ? true : false,
> = K extends 'mutation' ? Allowed extends true ? Member
	: Unavailable<`${Op} on ${T} needs the action '${E['actions'][Op] & string}', and this endpoint holds '${A}'`>
	: K extends 'job' ? Unavailable<'a job writes inside ctx.transaction((tx) => …): use tx.db there'>
	: Unavailable<`${Op extends 'delete' ? 'remove' : Op} writes, so it runs only in a mutation: declare the endpoint with r.mutation`>

/** What an update of `T` needs, for a capability of `A` that updates nothing of it. */
type UpdateRefusal<T extends string, E extends IndexedTable, A extends string> = [Exclude<keyof E['writes'], E['actions']['update']>] extends [never]
	? `update on ${T} needs the action '${E['actions']['update'] & string}', and this endpoint holds '${A}'`
	: [E['actions']['update']] extends [never] ? `update on ${T} needs a column's own write action, and this endpoint holds '${A}'`
	: `update on ${T} needs the action '${E['actions']['update'] & string}' or a column's own write action, and this endpoint holds '${A}'`

/**
 * `Member` in a mutation whose action updates columns of the table (the update action, or a column's own write
 * action; `Allowed`, any action of an `app` capability's); otherwise the message that says which fix applies.
 */
type Update<
	T extends string,
	E extends IndexedTable,
	A extends string,
	K extends DataKind,
	Member,
	Allowed extends boolean = [A] extends [keyof E['writes']] ? true : false,
> = K extends 'mutation' ? Allowed extends true ? Member : Unavailable<UpdateRefusal<T, E, A>>
	: K extends 'job' ? Unavailable<'a job writes inside ctx.transaction((tx) => …): use tx.db there'>
	: Unavailable<'update writes, so it runs only in a mutation: declare the endpoint with r.mutation'>

/** An update's values: any non-empty subset of the columns a capability of `A` updates; an empty one is refused. */
type UpdateValuesOf<E extends IndexedTable, A extends string> = E['writes'][A & keyof E['writes']]

/** An `app` capability's update values: the columns any of its actions updates, one action's as `UpdateValuesOf`. */
type AppUpdateValuesOf<E extends IndexedTable, A extends string> = Merged<UpdateValuesOf<E, A>>

type Read<T extends string, E extends IndexedTable, A extends string, Member, Allowed extends boolean = Names<E, A>> = Allowed extends true ? Member
	: Unavailable<`${T} does not name the action '${A}': read it from an endpoint whose action ${T} names, or declare unscoped`>

/** One page of a keyset list; `next` is the cursor `after` takes, `null` on the last page. */
export interface ListPage<Row> {
	readonly items: Row[]
	readonly next: string | null
}

export type OrderTerm<Row> = { [C in ComparableColumn<Row>]: readonly [C, 'asc' | 'desc'] }[ComparableColumn<Row>]

/**
 * What `list()` takes, by the conditions and order terms of its row. It is generic in those unions, not the row, so a
 * handle that reads more columns, whose options take more, passes where one that reads fewer is expected.
 */
export interface ListQuery<Condition, Order> {
	readonly where?: readonly Condition[]
	readonly orderBy?: readonly Order[]
	readonly limit?: number
	readonly after?: string
}
/** `ListQuery` over the columns of `Row`. */
export type ListOptions<Row> = ListQuery<ConditionTuple<Row>, OrderTerm<Row>>

/** What `all()` takes: a list's filter and order, and no page; it answers every row or refuses past `MAX_ALL_ROWS`. */
export interface AllQuery<Condition, Order> {
	readonly where?: readonly Condition[]
	readonly orderBy?: readonly Order[]
}
/** `AllQuery` over the columns of `Row`. */
export type AllOptions<Row> = AllQuery<ConditionTuple<Row>, OrderTerm<Row>>

/** What `count()` takes: a list's filter. */
export interface CountQuery<Condition> {
	readonly where?: readonly Condition[]
}
/** `CountQuery` over the columns of `Row`. */
export type CountOptions<Row> = CountQuery<ConditionTuple<Row>>

/** The target's own row: `ctx.db.target` (or `ctx.db.created`) of an `on`, `in` or `creates` endpoint. */
export interface TargetRow<T extends string, E extends IndexedTable, A extends string, K extends DataKind, F extends TargetForm> {
	/** The row; a column that declares another read action than `A` is hidden. */
	readonly get: Read<T, E, A, () => Promise<RowFor<E, A>>>
	/** `SELECT … FOR UPDATE` on the target: a precondition read that no concurrent write overtakes. */
	readonly getForUpdate: K extends 'mutation'
		? F extends 'on' ? Read<T, E, A, () => Promise<RowFor<E, A>>> : Unavailable<'getForUpdate locks one object: declare access with on'>
		: K extends 'job' ? Unavailable<'a job writes inside ctx.transaction((tx) => …): use tx.db there'>
		: Unavailable<'getForUpdate locks the row, so it runs only in a mutation: declare the endpoint with r.mutation'>
	readonly update: F extends 'on' ? Update<
			T,
			E,
			A,
			K,
			(values: { [C in keyof UpdateValuesOf<E, A>]: UpdateValuesOf<E, A>[C] }, ...version: VersionArguments<E>) => Promise<Saved<E>>
		>
		: Unavailable<'update acts on one object: declare access with on'>
	readonly remove: F extends 'on' ? Write<T, E, 'delete', A, K, (...version: VersionArguments<E>) => Promise<void>>
		: Unavailable<'remove acts on one object: declare access with on'>
}

/**
 * The row of a top-level scope, under `in` or `creates`: IAM holds the scope, the application inserts its row, keyed
 * by the scope's value.
 */
export interface OwnerRow<T extends string, E extends IndexedTable, A extends string, K extends DataKind> {
	readonly insert: Write<T, E, 'insert', A, K, InsertMethod<E>>
}

/** A dimension no table owns has no row of its own; its subtree tables are still reachable. */
export interface UnownedTarget<D extends string> {
	readonly get: Unavailable<`no table owns the dimension ${D}, so ctx.db.target has no row of its own`>
	readonly getForUpdate: Unavailable<`no table owns the dimension ${D}, so ctx.db.target has no row of its own`>
	readonly update: Unavailable<`no table owns the dimension ${D}, so ctx.db.target has no row of its own`>
	readonly remove: Unavailable<`no table owns the dimension ${D}, so ctx.db.target has no row of its own`>
}

/** A child table of the target: its rows are addressed by their own key under the target; a view's are only read. */
export interface ChildRows<T extends string, E extends IndexedTable, A extends string, K extends DataKind> {
	readonly list: Read<T, E, A, (options?: ListOptions<RowFor<E, A>>) => Promise<ListPage<RowFor<E, A>>>>
	readonly all: Read<T, E, A, (options?: AllOptions<RowFor<E, A>>) => Promise<RowFor<E, A>[]>>
	readonly get: Read<T, E, A, (key: string) => Promise<RowFor<E, A>>>
	readonly insert: E['view'] extends true ? Unavailable<`${T} is a view, which no site writes: write the tables it reads`>
		: Write<T, E, 'insert', A, K, InsertMethod<E>>
	readonly update: E['view'] extends true ? Unavailable<`${T} is a view, which no site writes: write the tables it reads`> : Update<
		T,
		E,
		A,
		K,
		(key: string, values: { [C in keyof UpdateValuesOf<E, A>]: UpdateValuesOf<E, A>[C] }, ...version: VersionArguments<E>) => Promise<Saved<E>>
	>
	readonly remove: E['view'] extends true ? Unavailable<`${T} is a view, which no site writes: write the tables it reads`>
		: Write<T, E, 'delete', A, K, (key: string, ...version: VersionArguments<E>) => Promise<void>>
}

/** A dimension table the target contains: listed in it, and inserted into it by a mutation of its insert action. */
export interface ContainedRows<T extends string, E extends IndexedTable, A extends string, K extends DataKind> {
	readonly list: Read<T, E, A, (options?: ListOptions<RowFor<E, A>>) => Promise<ListPage<RowFor<E, A>>>>
	readonly all: Read<T, E, A, (options?: AllOptions<RowFor<E, A>>) => Promise<RowFor<E, A>[]>>
	readonly insert: Write<T, E, 'insert', A, K, InsertMethod<E>>
}

type SubtreeTables<Ix extends AnyDbIndex, D extends string, A extends string, K extends DataKind, F extends TargetForm> =
	& { readonly [C in ChildrenOf<Ix, OwnerOf<Ix, D>>]: ChildRows<C, Ix['tables'][C], A, K> }
	& { readonly [C in Exclude<ListedIn<Ix, D>, OwnerOf<Ix, D>>]: ContainedRows<C, Ix['tables'][C], A, K> }
	& { readonly [C in F extends 'in' ? OwnerOf<Ix, D> & ListedIn<Ix, D> : never]: OwnerRow<C, Ix['tables'][C], A, K> }

/**
 * `ctx.db.target`: the target's row and its subtree — its child tables and the dimension tables it contains; under
 * `in` (and `creates`) also the insert of a top-level scope's own row.
 */
export type ScopeTarget<Ix extends AnyDbIndex, D extends string, A extends string, K extends DataKind, F extends TargetForm> =
	& ([OwnerOf<Ix, D>] extends [never] ? UnownedTarget<D> : TargetRow<OwnerOf<Ix, D>, Ix['tables'][OwnerOf<Ix, D>], A, K, F>)
	& SubtreeTables<Ix, D, A, K, F>

/** A table listed in an `over` endpoint's dimension, read through its `Within`; a job claims a queue table's rows through it. */
export interface WithinRows<T extends string, E extends IndexedTable, A extends string, K extends DataKind> {
	readonly claim: Claim<T, E, A, K>
	readonly list: WithinRead<T, E, A, (options?: ListOptions<RowFor<E, A>>) => Promise<ListPage<RowFor<E, A>>>>
	readonly all: WithinRead<T, E, A, (options?: AllOptions<RowFor<E, A>>) => Promise<RowFor<E, A>[]>>
	readonly count: WithinRead<T, E, A, (options?: CountOptions<RowFor<E, A>>) => Promise<number>>
	readonly aggregate: WithinRead<T, E, A, <const S extends AggregateSpec<RowFor<E, A>>>(spec: S) => Promise<AggregateRow<RowFor<E, A>, S>[]>>
}

/**
 * `Member` where a `Within` of `A` lists the table by its read action. An alias, not inline in `WithinRows`: inline, a
 * `Pick` of a handle that reads more columns is refused where one of fewer is expected. A `Within` typed for a union of
 * actions reads its row by the union rule (`HiddenFor`), stricter than the one action it holds at run time.
 */
type WithinRead<T extends string, E extends IndexedTable, A extends string, Member> = A extends E['actions']['read'] ? Member
	: Unavailable<ListRefusal<T, E, A>>

/** Inlined where used: an alias of its own would be printed by name, with the table's index entry spelled out. */
type ListRefusal<T extends string, E extends IndexedTable, A extends string> = `a list of ${T} needs its read action '${
	& E['actions']['read']
	& string}', and this endpoint holds '${A}'`

/**
 * `ctx.db.within` of an `over` endpoint: every table whose containment chain holds its dimension (tasks two levels
 * down through their stamped `org_id`), and a dimension table its own; child tables included.
 */
export type WithinTables<Ix extends AnyDbIndex, D extends string, A extends string, K extends DataKind> = {
	readonly [T in WithinIn<Ix, D>]: WithinRows<T, Ix['tables'][T], A, K>
}

/**
 * `Member` where `ctx.db.app` of action `A` lists the application table: by its read action, or any action for `'any'`;
 * an action of `A`'s does for an `anyOf` endpoint.
 */
type AppList<T extends string, E extends IndexedTable, A extends string, Member> = [E['readsAny']] extends [true] ? Member
	: AnyAllowed<A, E['actions']['read']> extends true ? Member
	: Unavailable<ListRefusal<T, E, A>>

/** `Member` where `ctx.db.app` of action `A` (any of them) reads a row of the application table by its key. */
type AppGet<T extends string, E extends IndexedTable, A extends string, Member> = [E['readsAny']] extends [true] ? Member
	: Read<T, E, A, Member, AnyAllowed<A, NamedActions<E>>>

/** `Member` where a public procedure of action `A` reads the application table: under its read action, never `'any'`. */
type PublicRead<T extends string, E extends IndexedTable, A extends string, Member> = [E['readsAny']] extends [true] ? Unavailable<
		`a public procedure does not read ${T}: it is read with 'any', which an app endpoint, a job and a webhook hold`
	>
	: A extends E['actions']['read'] ? Member
	: Unavailable<ListRefusal<T, E, A>>

/**
 * An application table under the capability of an `app` endpoint of action `A`, in a site of kind `K`; an `anyOf`
 * endpoint's `A` is its listed actions, and an operation any of them allows is typed. A column with its own read actions
 * shows only where every listed action is one of them and none has a `when` (`RowFor`): which listed actions the
 * caller holds is known only at run time.
 */
export interface ApplicationRows<T extends string, E extends IndexedTable, A extends string, K extends DataKind> {
	readonly list: AppList<T, E, A, (options?: ListOptions<RowFor<E, A>>) => Promise<ListPage<RowFor<E, A>>>>
	readonly all: AppList<T, E, A, (options?: AllOptions<RowFor<E, A>>) => Promise<RowFor<E, A>[]>>
	readonly count: AppList<T, E, A, (options?: CountOptions<RowFor<E, A>>) => Promise<number>>
	readonly aggregate: AppList<T, E, A, <const S extends AggregateSpec<RowFor<E, A>>>(spec: S) => Promise<AggregateRow<RowFor<E, A>, S>[]>>
	/** One row by its key; a column that declares another read action than `A` is hidden. */
	readonly get: AppGet<T, E, A, (key: string) => Promise<RowFor<E, A>>>
	/** `SELECT … FOR UPDATE` of one row by its key: a precondition read that no concurrent write overtakes. */
	readonly getForUpdate: K extends 'mutation' ? AppGet<T, E, A, (key: string) => Promise<RowFor<E, A>>>
		: K extends 'job' ? Unavailable<'a job writes inside ctx.transaction((tx) => …): use tx.db there'>
		: Unavailable<'getForUpdate locks the row, so it runs only in a mutation: declare the endpoint with r.mutation'>
	/** Leases due rows of a queue table: a job's drain, before its transactions. */
	readonly claim: Claim<T, E, A, K>
	readonly insert: Write<T, E, 'insert', A, K, InsertMethod<E>, AnyAllowed<A, E['actions']['insert']>>
	readonly update: Update<
		T,
		E,
		A,
		K,
		(key: string, values: { [C in keyof AppUpdateValuesOf<E, A>]: AppUpdateValuesOf<E, A>[C] }, ...version: VersionArguments<E>) => Promise<Saved<E>>,
		AnyAllowed<A, keyof E['writes']>
	>
	readonly remove: Write<T, E, 'delete', A, K, (key: string, ...version: VersionArguments<E>) => Promise<void>, AnyAllowed<A, E['actions']['delete']>>
}

/**
 * A public procedure's insert: it answers the new row's key (and version), which the data layer generated, and reads
 * no column back; a conflict of `onConflict`'s columns writes nothing.
 */
export interface PublicInsertMethod<E extends IndexedTable> {
	(values: InsertValuesOf<E>, options: InsertConflict<E, 'nothing'>): Promise<(Saved<E> & { readonly inserted: true }) | { readonly inserted: false }>
	(values: InsertValuesOf<E>): Promise<Saved<E>>
}

type PublicRefusal<Op extends string> = Unavailable<`a public procedure does not ${Op} a row: it inserts, and reads under the table's read action`>

/** A public procedure updates and removes only a versioned row, by an id a verified signed token of its request carries. */
type PublicVersioned<T extends string, E extends IndexedTable, Member> = E['versioned'] extends true ? Member
	: Unavailable<`a public procedure updates and removes only a versioned row: give ${T} a version column`>

/**
 * An application table of a public procedure of action `A`, in a site of kind `K`: read under its read action only,
 * inserted with nothing read back, and updated or removed only by the id a verified signed token of the request carries,
 * under `expectVersion`; never locked or claimed.
 */
export interface PublicApplicationRows<T extends string, E extends IndexedTable, A extends string, K extends DataKind> {
	readonly list: PublicRead<T, E, A, (options?: ListOptions<RowFor<E, A>>) => Promise<ListPage<RowFor<E, A>>>>
	readonly all: Unavailable<'a public procedure pages its reads: read the table with list'>
	readonly count: PublicRead<T, E, A, (options?: CountOptions<RowFor<E, A>>) => Promise<number>>
	readonly aggregate: PublicRead<T, E, A, <const S extends AggregateSpec<RowFor<E, A>>>(spec: S) => Promise<AggregateRow<RowFor<E, A>, S>[]>>
	readonly get: PublicRead<T, E, A, (key: string) => Promise<RowFor<E, A>>>
	readonly getForUpdate: PublicRefusal<'lock'>
	readonly claim: PublicRefusal<'claim'>
	/** By the id a verified signed token of the request carries; answers only the new version. */
	readonly update: PublicVersioned<
		T,
		E,
		Update<
			T,
			E,
			A,
			K,
			(
				key: string,
				values: { [C in keyof UpdateValuesOf<E, A>]: UpdateValuesOf<E, A>[C] },
				options: { readonly expectVersion: number },
			) => Promise<{ readonly version: number }>
		>
	>
	/** By the id a verified signed token of the request carries. */
	readonly remove: PublicVersioned<T, E, Write<T, E, 'delete', A, K, (key: string, options: { readonly expectVersion: number }) => Promise<void>>>
	readonly insert: Write<T, E, 'insert', A, K, PublicInsertMethod<E>>
}

/** `ctx.db.app('<action>')` of a public procedure: the application tables only, each as `PublicApplicationRows`. */
export type PublicApplicationTables<Ix extends AnyDbIndex, A extends string, K extends DataKind> = {
	readonly [T in Ix['applications']]: PublicApplicationRows<T, Ix['tables'][T], A, K>
}

/**
 * A dimension or child table under an `app` endpoint of action `A`: every row read-only, with the columns `A` reads
 * (`RowFor`), or only how many rows match. A count-only action has no `aggregate`: a group or a minimum is a value.
 */
export interface AppRecordRows<T extends string, E extends IndexedTable, A extends string> {
	readonly list: AnyAllowed<A, E['actions']['read'] | E['appRead']> extends true
		? (options?: ListOptions<RowFor<E, A>>) => Promise<ListPage<RowFor<E, A>>>
		: Unavailable<
			`a list of ${T} needs its read action '${E['actions']['read'] & string}' or an action of its appRead, and this endpoint holds '${A}'`
		>
	readonly all: AnyAllowed<A, E['actions']['read'] | E['appRead']> extends true ? (options?: AllOptions<RowFor<E, A>>) => Promise<RowFor<E, A>[]>
		: Unavailable<
			`a list of ${T} needs its read action '${E['actions']['read'] & string}' or an action of its appRead, and this endpoint holds '${A}'`
		>
	readonly count: AnyAllowed<A, E['actions']['read'] | E['appRead'] | E['appCount']> extends true
		? (options?: CountOptions<RowFor<E, A>>) => Promise<number>
		: Unavailable<
			`a count of ${T} needs its read action '${E['actions']['read'] & string}' or an action of its appRead or appCount, and this endpoint holds '${A}'`
		>
	readonly aggregate: AnyAllowed<A, E['actions']['read'] | E['appRead']> extends true
		? <const S extends AggregateSpec<RowFor<E, A>>>(spec: S) => Promise<AggregateRow<RowFor<E, A>, S>[]>
		: Unavailable<
			`an aggregate of ${T} needs its read action '${
				& E['actions']['read']
				& string}' or an action of its appRead, and this endpoint holds '${A}': an appCount action only counts`
		>
}

/**
 * `ctx.db.app` of an `app` endpoint: every application table, and every dimension and child table read-only, all
 * rows, where the endpoint's action is its read action or an action of its `appRead` (`over` with `'all'` reads them
 * so), or only their counts with an action of its `appCount`.
 */
export type ApplicationTables<Ix extends AnyDbIndex, A extends string, K extends DataKind> =
	& { readonly [T in Ix['applications']]: ApplicationRows<T, Ix['tables'][T], A, K> }
	& { readonly [T in Ix['records']]: AppRecordRows<T, Ix['tables'][T], A> }

/** The row a site reads without a capability of its own: through the table's read action. */
type TableRow<E extends IndexedTable> = RowFor<E, E['actions']['read']>

/**
 * An application table read from an `on`, `in` or `over` endpoint whose action is its read action: every row, as a
 * reference table is read, and no write.
 */
export interface ScopedApplicationRows<E extends IndexedTable> {
	list(options?: ListOptions<TableRow<E>>): Promise<ListPage<TableRow<E>>>
	all(options?: AllOptions<TableRow<E>>): Promise<TableRow<E>[]>
	count(options?: CountOptions<TableRow<E>>): Promise<number>
	aggregate<const S extends AggregateSpec<TableRow<E>>>(spec: S): Promise<AggregateRow<TableRow<E>, S>[]>
	/** One row by its key. */
	get(key: string): Promise<TableRow<E>>
	readonly getForUpdate: Unavailable<
		'a scoped endpoint only reads an application table: write it from an endpoint declared access: { action, app: true }'
	>
	readonly insert: Unavailable<'a scoped endpoint only reads an application table: write it from an endpoint declared access: { action, app: true }'>
	readonly update: Unavailable<'a scoped endpoint only reads an application table: write it from an endpoint declared access: { action, app: true }'>
	readonly remove: Unavailable<'a scoped endpoint only reads an application table: write it from an endpoint declared access: { action, app: true }'>
}

/**
 * `ctx.db.app` of an `on`, `in` or `over` endpoint of action `A`: each application table whose read action is `A`,
 * read-only; any other is the message that names its read action.
 */
export type ScopedApplicationTables<Ix extends AnyDbIndex, A extends string> = {
	readonly [T in Ix['applications']]: [Ix['tables'][T]['readsAny']] extends [true] ? Unavailable<
			`a scoped endpoint does not read ${T}: it is read with 'any', which an app endpoint, a job and a webhook hold`
		>
		: [A] extends [Ix['tables'][T]['actions']['read']] ? ScopedApplicationRows<Ix['tables'][T]>
		: Unavailable<
			`a scoped endpoint reads ${T} with its read action '${Ix['tables'][T]['actions']['read'] & string}', and this endpoint holds '${A}'`
		>
}

/** A reference table: every endpoint reads it, through its read action, and none writes it. */
export interface ReferenceRows<E extends IndexedTable> {
	list(options?: ListOptions<TableRow<E>>): Promise<ListPage<TableRow<E>>>
	all(options?: AllOptions<TableRow<E>>): Promise<TableRow<E>[]>
	count(options?: CountOptions<TableRow<E>>): Promise<number>
}

/** `ctx.db.reference`. */
export type ReferenceTables<Ix extends AnyDbIndex> = { readonly [T in Ix['references']]: ReferenceRows<Ix['tables'][T]> }

/** The mode an endpoint, job or webhook declares for a table outside its scope. */
export type UnscopedMode = 'read' | 'write'

/** `unscoped: { <table>: 'read' | 'write' }` as a site may declare it: only tables of `src/db/tables.ts`. */
export type UnscopedDeclaration<Table extends string, Mode extends UnscopedMode> = { readonly [T in Table]?: Mode }

/**
 * The tables of `U` whose mode may be `'write'` that no site writes: a reference table or a view. A union or optional
 * mode that admits `'write'` counts, because the declaration it types may hold it.
 */
type ReadOnlyWritten<Ix extends AnyDbIndex, U> = {
	[T in keyof U & TableName<Ix>]: 'write' extends U[T]
		? Ix['tables'][T]['mode'] extends 'reference' ? T : Ix['tables'][T]['view'] extends true ? T : never
		: never
}[keyof U & TableName<Ix>]

type ReadOnlyMessage<T extends string, E extends IndexedTable> = E['view'] extends true
	? `${T} is a view, which no site writes: its rows come from the tables it reads, so declare unscoped: { ${T}: 'read' }`
	: `${T} is a reference table, which no site writes: its rows come from a migration, so declare unscoped: { ${T}: 'read' }`

/** An `unscoped` declaration's `'write'` of a reference table, refused at its own line. */
export type ReadOnlyUnscoped<Ix extends AnyDbIndex, U> = [ReadOnlyWritten<Ix, U>] extends [never] ? unknown
	: { readonly [T in ReadOnlyWritten<Ix, U>]: Unavailable<ReadOnlyMessage<T, Ix['tables'][T]>> }

type KeylessMessage<T extends string> = `${T} is a reference table, which has no key: read it with list`

/** A table a site declared `unscoped`: its scope predicate is `true`, and `'read'` writes nothing. */
export interface UnscopedRows<T extends string, E extends IndexedTable, M extends UnscopedMode, K extends DataKind> {
	list(options?: ListOptions<TableRow<E>>): Promise<ListPage<TableRow<E>>>
	all(options?: AllOptions<TableRow<E>>): Promise<TableRow<E>[]>
	count(options?: CountOptions<TableRow<E>>): Promise<number>
	aggregate<const S extends AggregateSpec<TableRow<E>>>(spec: S): Promise<AggregateRow<TableRow<E>, S>[]>
	readonly get: E['mode'] extends 'reference' ? Unavailable<KeylessMessage<T>> : (key: string) => Promise<TableRow<E>>
	readonly insert: UnscopedWrite<T, M, K, 'insert', (values: { [C in keyof UnscopedInsert<E>]: UnscopedInsert<E>[C] }) => Promise<Saved<E>>>
	readonly update: UnscopedWrite<
		T,
		M,
		K,
		'update',
		(key: string, values: { [C in keyof E['update']]: E['update'][C] }, ...version: VersionArguments<E>) => Promise<Saved<E>>
	>
	readonly remove: UnscopedWrite<T, M, K, 'remove', (key: string, ...version: VersionArguments<E>) => Promise<void>>
}

/**
 * An unscoped insert has no capability to stamp the containment from, so it takes the containment columns; the key,
 * the version and the creator stay the layer's.
 */
export type UnscopedInsert<E extends IndexedTable> = Flat<E['insert'] & { [C in E['chain'] & keyof E['row']]: E['row'][C] }>

/** `Member` for a table declared `'write'`, in a site that writes there; otherwise the declaration or place to fix. */
type UnscopedWrite<T extends string, M extends UnscopedMode, K extends DataKind, Op extends string, Member> = M extends 'write'
	? K extends 'job' ? Unavailable<'a job writes inside ctx.transaction((tx) => …): use tx.db there'> : Member
	: Unavailable<`${T} is declared unscoped: 'read', so ${Op} needs unscoped: { ${T}: 'write' }`>

/** `ctx.db.unscoped`: the declared tables in their mode; any other table names the declaration to add. */
export type UnscopedTables<Ix extends AnyDbIndex, U, K extends DataKind> = {
	readonly [T in TableName<Ix>]: U extends { readonly [Q in T]: infer M extends UnscopedMode } ? UnscopedRows<T, Ix['tables'][T], M, K>
		: Unavailable<`${T} is outside this site's scope: declare unscoped: { ${T}: 'read' } on it`>
}

/** `ctx.db.unscoped` of a site that declares none. */
export type NoUnscoped = Unavailable<"this site declares no unscoped table: add unscoped: { <table>: 'read' } to its declaration">

type TableEntry<Tb, T> = Tb extends Tables<infer DB, infer P> ? T extends keyof P & keyof DB & string ? IndexedTableOf<DB, P, T> : never : never

/** The tables of a `defineTables` result. */
export type TableNameOf<Tb> = Tb extends Tables<infer DB, infer P> ? keyof P & keyof DB & string : never

/**
 * The row of table `T` as a capability of `A` reads it — what `ctx.db.*.get()` and a list's items are:
 * `RowOf<typeof tables, 'tasks', 'tasks.read'>`. `A` is an action the table names and defaults to its read action;
 * every column that declares another read action is absent.
 */
export type RowOf<
	Tb,
	T extends TableNameOf<Tb>,
	A extends (TableEntry<Tb, T>['actions'][keyof TableEntry<Tb, T>['actions']] | keyof TableEntry<Tb, T>['writes']) & string = TableEntry<
		Tb,
		T
	>['actions']['read'],
> = RowFor<TableEntry<Tb, T>, A>

/** What a capability type says of itself: its kind, and its dimension and action. */
type GrantOf<C> = C extends { readonly '~capability': infer G } ? G : never

/** The tables a fragment of a `Ref` of `D` and `A` reads: its chain's with an action they name, and an application table's by its read action. */
type RefFragment<Ix extends AnyDbIndex, D extends string, A extends string> = {
	[T in TableName<Ix>]: Ix['tables'][T]['mode'] extends 'app' ? (A extends Ix['tables'][T]['actions']['read'] ? T : never)
		: D extends Ix['tables'][T]['refs'] ? (A extends NamedActions<Ix['tables'][T]> ? T : never)
		: never
}[TableName<Ix>]

/**
 * What a `Within` or an `app` capability writes on a `'write'` site: the table of a fragment of `use: 'update'` or
 * `'delete'` whose action it holds, a column's own write action included (the statement's columns are the approver's to
 * review, not checked).
 */
type FragmentWrites<E extends IndexedTable, M extends 'read' | 'write'> = M extends 'write'
	? E['actions']['update'] | E['actions']['delete'] | (keyof E['writes'] & string)
	: never

/**
 * The tables a fragment of a `Within` of `D` and `A` reaches: those it lists by their read action, or writes on `M`. One
 * it reads through a foreign key (`readThrough`) only on a `'read'` site, as the runtime renders it.
 */
type WithinFragment<Ix extends AnyDbIndex, D extends string, A extends string, M extends 'read' | 'write'> = {
	[T in TableName<Ix>]: Ix['tables'][T]['mode'] extends 'app' ? (A extends Ix['tables'][T]['actions']['read'] ? T : never)
		: D extends Ix['tables'][T]['reach'] ? (A extends Ix['tables'][T]['actions']['read'] | FragmentWrites<Ix['tables'][T], M> ? T : never)
		: [M, T] extends ['read', WithinIn<Ix, D>] ? (A extends Ix['tables'][T]['actions']['read'] ? T : never)
		: never
}[TableName<Ix>]

/** The tables a fragment of an `app` capability of `A` reaches: as `ctx.db.app` lists them for that action, or writes on `M`. */
type AppFragment<Ix extends AnyDbIndex, A extends string, M extends 'read' | 'write'> = {
	[T in TableName<Ix>]: Ix['tables'][T]['mode'] extends 'app' ? ([Ix['tables'][T]['readsAny']] extends [true] ? T
			: A extends Ix['tables'][T]['actions']['read'] | FragmentWrites<Ix['tables'][T], M> ? T
			: never)
		: Ix['tables'][T]['mode'] extends 'dimension' | 'child' ? (A extends Ix['tables'][T]['actions']['read'] | Ix['tables'][T]['appRead'] ? T : never)
		: never
}[TableName<Ix>]

/**
 * The tables `ctx.sql.scope(capability, table)` takes for a capability of type `C` on a site of mode `M`: those its
 * fragment reaches for a use the site may make of it, so a fragment the runtime refuses for every use is a type error
 * at the table. A dimension or an action widened to `string` proves nothing, so it takes any table.
 */
export type FragmentTable<Ix extends AnyDbIndex, C, M extends 'read' | 'write'> = GrantOf<C> extends
	{ readonly kind: 'ref'; readonly dimension: infer D extends string; readonly action: infer A extends string }
	? string extends D | A ? TableName<Ix> : OrNoTable<RefFragment<Ix, D, A>, A>
	: GrantOf<C> extends { readonly kind: 'within'; readonly dimension: infer D extends string; readonly action: infer A extends string }
		? string extends D | A ? TableName<Ix> : OrNoTable<WithinFragment<Ix, D, A, M>, A>
	: GrantOf<C> extends { readonly kind: 'app'; readonly action: infer A extends string }
		? string extends A ? TableName<Ix> : OrNoTable<AppFragment<Ix, A, M>, A>
	: TableName<Ix>

/** The tables, or the message that says none takes a fragment of `A`: a parameter of type `never` names no fix. */
type OrNoTable<T, A extends string> = [T] extends [never] ? `no table takes a scope fragment of ${A}: reach its tables through ctx.db` : T
