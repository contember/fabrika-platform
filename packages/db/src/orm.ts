// The mini-ORM at runtime: the handles `ctx.db` holds, which `orm-types.ts` types. They are built for one site of one
// invocation and run every statement in that invocation's session. Every call first checks that the work running now
// is that invocation, then refuses what the site may not do with the message its types give, then runs the store's
// own checks of kind, dimension and action against the capability.

import { uuidv7 } from '@fabrika/platform'
import type { OperationNode } from 'kysely'
import { AndNode, BinaryOperationNode, OperatorNode, ValueNode } from 'kysely'
import { refScope, type RelationSources } from './authority'
import {
	defineLazy,
	freeze,
	hasOwn,
	inSet,
	isSafeInteger,
	type NameSet,
	nameSet,
	namesOf,
	ownDescriptor,
	ownKeys,
	ownNames,
	parseList,
	setOwn,
} from './builtins'
import { type CapabilityGrant, describeGrant, type RefGrant } from './capability'
import type { InvocationTransaction, Session } from './database'
import {
	columnOf,
	comparableColumnOf,
	type Compare,
	type Contains,
	parseCondition,
	type Primitive,
	type SelectState,
	type TableShape,
} from './description'
import { CapabilityError, NotFoundError, type QueryRefusal, QueryRefusedError } from './errors'
import { answerFiles, type FileBinding } from './file-columns'
import { databaseNow } from './job-leases'
import { rearmClaim } from './job-wakes'
import { cursorKey, type CursorValue, openCursor, signCursor } from './list-cursor'
import { isLiveRead, type LiveAnswer, liveAnswer, type LiveQuestion, type ReadLog } from './live-reads'
import {
	aggregateNode,
	allOf,
	anyOf,
	claimNode,
	column,
	cursorAlias,
	equals,
	everything,
	inList,
	lockedSelectNode,
	nextClaimNode,
	scopedWhere,
	selectNode,
	updateNode,
	withCursorColumns,
} from './nodes'
import type { DataKind, TargetForm, UnscopedMode } from './orm-types'
import {
	accessTablesOf,
	delegates,
	modelOf,
	namesAction,
	type ReadReach,
	soleReach,
	type TableModels,
	updatableBy,
	visibleFor,
	visibleThrough,
} from './policy'
import { type SqlSite, type SqlTag, sqlTag } from './sql'
import {
	actionShape,
	aggregateRows,
	type AggregateSpec,
	answer,
	appGetScope,
	appKeyPredicate,
	appKeyScope,
	appListPredicate,
	appListRead,
	type AppRead,
	appRecordRead,
	appRowPredicate,
	appUpdate,
	boundTerms,
	boundValues,
	childObjectPredicate,
	childScope,
	claimedRowPredicate,
	claimScope,
	type DataLayerRuntime,
	dialectOf,
	heldAction,
	insertPrepared,
	insertRow,
	keyOf,
	objectPredicate,
	ownerOf,
	parentPredicate,
	prepareApplicationInsert,
	prepareChildInsert,
	prepareDimensionInsert,
	reachedBy,
	reachPredicate,
	readValues,
	removeRow,
	rowColumnsOf,
	type Runner,
	runtimeOf,
	scopedApplicationRead,
	scopeTerms,
	selectOne,
	selfLinks,
	type TableContext,
	updateRow,
	updatingRef,
	versionArgument,
} from './store'
import { answerRows, timestampInput } from './temporal'

/** A list page holds this many rows unless the caller asks for fewer, and never more than `MAX_LIST_LIMIT`. */
export const DEFAULT_LIST_LIMIT = 50
export const MAX_LIST_LIMIT = 500
/**
 * The most rows `all()` answers; past it, it refuses instead of truncating. It bounds rows, not bytes: 10 000 rows of
 * ~1 KB, held two or three times over (driver, answer, response), is tens of MB of the one 128 MB Durable Object
 * isolate every concurrent invocation of the environment shares. Wide rows or a growing set page with `list`.
 */
export const MAX_ALL_ROWS = 10_000

/** The framework's own tables; no declaration reaches one. */
const FRAMEWORK_PREFIX = 'fabrika_'

/** What every handle of one site, in one invocation, is made for. */
export interface DataSite {
	/** A query reads; a mutation also writes and locks; a job reads, and writes only in its fenced transaction. */
	readonly kind: DataKind
	/** The tables the site declares `unscoped`, each in its mode. */
	readonly unscoped: Readonly<Record<string, UnscopedMode>>
	/** Who an unscoped insert is stamped with (`createdBy`): no capability carries a principal for it. */
	readonly principal: string
	/** A job's schedule period, in ms: a queue claim's first backoff, doubled at each later claim of the row. */
	readonly tickMs?: number
	/**
	 * A public procedure, which anyone calls: its `ctx.db.app` inserts and reads nothing back, reads only under a table's
	 * read action, and reaches application tables only. It updates or removes only a versioned row whose id a verified
	 * signed token of its request carries (`carried`); it never locks or claims a row.
	 */
	readonly public?: true
	/**
	 * Where the site's file references belong: each file column it reads answers one, and a file column it writes takes
	 * only one it holds. Absent where the framework serves no file; the columns then read as ids and refuse every write.
	 */
	readonly files?: FileBinding
	/**
	 * The actions a job holds over the whole application: those it declares that its key's token carries. A queue claim
	 * answers a file reference its holder may open when one of them reads the table, as a re-read of the row would.
	 */
	readonly holds?: readonly string[]
	/** Runs the transaction of a queue claim, which is one of its own, in place of `DataAccess.transaction`. */
	readonly fenced?: DataAccess['transaction']
	/** The texts the verified signed tokens of a public procedure's request carry: the row ids it may update or remove. */
	readonly carried?: ReadonlySet<string>
	/** Hears what the site reads, and by what, where a page may be told that it changed. */
	readonly reads?: ReadLog
	/** Throws unless the work running now is the invocation these handles were made for. */
	check(): void
	/** The session every statement of the site runs in. */
	session(): Promise<Session>
}

/** The handles of one site; the framework composes `ctx.db` from them by the site's access form. */
export interface DataHandles {
	/** `ctx.db.target` (or `ctx.db.created`, or a job's `ctx.db.on`/`.in`): a `Ref`'s row and subtree. */
	target(capability: unknown, form: TargetForm): object
	/** `ctx.db.within` (or a job's `ctx.db.over`): every table listed in a `Within`'s dimension. */
	within(capability: unknown): object
	/**
	 * `ctx.db.app`. Of an `app` endpoint: each application table, and each dimension and child table, read-only, by the
	 * capability's action held application-wide. Of an `on`, `in` or `over` endpoint (a `Ref` or a `Within`): each
	 * application table, read-only, every row, where the capability's action is its read action.
	 */
	app(capability: unknown): object
	/** `ctx.db.reference`. */
	readonly reference: object
	/** `ctx.db.unscoped`, or `undefined` for a site that declares none. */
	readonly unscoped: object | undefined
	/**
	 * At most two rows of `table` whose `column` holds `value`, as an unscoped read answers them: the framework's read of
	 * the caller's own row (`ctx.caller` of `@fabrika/app`). No handle of an application reaches it.
	 */
	rowsNaming(table: string, column: string, value: string): Promise<readonly Readonly<Record<string, unknown>>[]>
	/**
	 * Whether the object of a `Ref` is there for its action, as `ctx.db.target.get()` would find it: the conditions of the
	 * row and of the relations count (`when`, `relationWhen`). True where nothing states one: a dimension no table owns, or an
	 * action that its table does not name.
	 */
	isThere(capability: unknown): Promise<boolean>
}

/** The data side of one bound layer, which only the framework reaches (`@fabrika/db/framework`). */
export interface DataAccess {
	/** One invocation's transaction over the bound connection; a query's is `READ ONLY`. */
	invocation(readOnly: boolean): InvocationTransaction
	/** A statement-at-a-time session: what a job's reads outside its transaction run in. */
	direct(): Session
	/** One transaction, fenced by the lease of the job attempt running now: a job's `ctx.transaction`. */
	transaction<T>(work: (session: Session) => Promise<T>): Promise<T>
	/** The handles of one site. Throws for a declaration this layer cannot honour. */
	handles(site: DataSite): DataHandles
	/** `ctx.sql` of a site that declares it, running in the site's session on the application's schema. */
	sql(site: SqlSite & { readonly reads?: ReadLog }): SqlTag
	/** What a page that shows the answer of `question`'s reads may be told of. */
	live(question: LiveQuestion, session: () => Promise<Session>): Promise<LiveAnswer>
	/** Whether a procedure may name `read` in `live.reads`. */
	isLiveRead(read: string): boolean
}

/** What `scoped` hands this module: the layer's tables and the way to its runtime. */
export interface DataLayerParts {
	readonly models: TableModels
	readonly relations: RelationSources
	contextOf(table: string): TableContext
	runtime(): DataLayerRuntime
	newSession(runtime: DataLayerRuntime): Session
	newInvocation(runtime: DataLayerRuntime, readOnly: boolean): InvocationTransaction
	fenced<T>(runtime: DataLayerRuntime, work: (session: Session) => Promise<T>): Promise<T>
}

export function dataAccess(parts: DataLayerParts): DataAccess {
	return freeze({
		invocation: (readOnly: boolean) => parts.newInvocation(parts.runtime(), readOnly),
		direct: () => parts.newSession(parts.runtime()),
		transaction: <T>(work: (session: Session) => Promise<T>) => parts.fenced(parts.runtime(), work),
		handles: (site: DataSite) => handlesOf(parts, site),
		live: (question: LiveQuestion, session: () => Promise<Session>) => liveAnswer(parts.models, parts.relations, question, session),
		isLiveRead: (read: string) => isLiveRead(parts.models, read),
		sql: (site: SqlSite & { readonly reads?: ReadLog }) => {
			const database = parts.runtime().database
			return sqlTag(
				site,
				database.dialect === 'postgres' ? { dialect: 'postgres', schema: database.schema ?? '' } : { dialect: 'sqlite' },
				(capability, table, use) => {
					if (!hasOwn(parts.models, table)) {
						throw new QueryRefusedError('unknown_table', `ctx.sql.scope: ${table} is not a table of src/db/tables.ts`)
					}
					const terms = scopeTerms(parts.contextOf(table), capability, use)
					const grant = resolved(parts, capability)
					site.reads?.held(grant)
					site.reads?.read(table, grant, true)
					return terms
				},
				accessTablesOf(parts.models),
			)
		},
	})
}

function runnerOf(site: DataSite): Runner {
	return {
		read: () => site.session(),
		write: async (work) => work(await site.session()),
		...(site.files === undefined ? {} : { files: site.files }),
	}
}

/** Every handle method checks its invocation first, so a captured one refuses before it reads its arguments. */
function bound<A extends unknown[], R>(site: DataSite, method: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
	return async (...args: A) => {
		site.check()
		return method(...args)
	}
}

/** `bound`, for a method that reads rows of `context`'s table: by `capability`, or by none for a table it does not bound. */
function reading<A extends unknown[], R>(
	site: DataSite,
	context: TableContext,
	capability: unknown,
	method: (...args: A) => Promise<R>,
): (...args: A) => Promise<R> {
	const { reads } = site
	if (reads === undefined) return bound(site, method)
	const note = (): void =>
		reads.read(context.model.name, capability === undefined ? null : runtimeOf(context.connection).capabilities.resolve(capability))
	return bound(site, async (...args: A) => {
		try {
			const answer = await method(...args)
			note()
			return answer
		} catch (error) {
			// A row that is not there is an answer too, which its coming changes. Any other refusal read nothing.
			if (error instanceof NotFoundError) note()
			throw error
		}
	})
}

/** A method this site may not call: it throws the message its type gives, whatever the arguments. */
function refused(site: DataSite, reason: QueryRefusal, message: string): () => Promise<never> {
	return async () => {
		site.check()
		throw new QueryRefusedError(reason, message)
	}
}

/** The message of a write the site's kind refuses, or `undefined` in a mutation. */
function writeRefusal(site: DataSite, operation: 'insert' | 'update' | 'remove'): string | undefined {
	if (site.kind === 'job') {
		return 'a job writes inside ctx.transaction((tx) => …): use tx.db there'
	}
	if (site.kind === 'query') {
		return `${operation} writes, so it runs only in a mutation: declare the endpoint with r.mutation`
	}
	return undefined
}

function writing<A extends unknown[], R>(
	site: DataSite,
	operation: 'insert' | 'update' | 'remove',
	method: (...args: A) => Promise<R>,
): (...args: A) => Promise<R> {
	const refusal = writeRefusal(site, operation)
	return refusal === undefined ? bound(site, method) : refused(site, 'read_only', refusal)
}

/** A `Ref` of `dimension` whose action the table names: a capability reads its own target and its subtree with it. */
function namedRef(context: TableContext, capability: unknown, dimension: string): RefGrant {
	const grant = runtimeOf(context.connection).capabilities.resolve(capability)
	const table = context.model.name
	if (grant.kind !== 'ref' || grant.dimension !== dimension) {
		throw new CapabilityError('wrong_capability', `a read of ${table} here needs a Ref of ${dimension}, got ${describeGrant(grant)}`)
	}
	if (!namesAction(context.model, grant.action)) {
		throw new CapabilityError(
			'wrong_action',
			`${table} does not name the action '${grant.action}': read it from an endpoint whose action ${table} names, or declare unscoped`,
		)
	}
	return grant
}

function resolved(parts: DataLayerParts, capability: unknown): CapabilityGrant {
	return parts.runtime().capabilities.resolve(capability)
}

function handlesOf(parts: DataLayerParts, site: DataSite): DataHandles {
	const run = runnerOf(site)
	const unscoped = unscopedTables(parts, site, run)
	return freeze({
		target: (capability: unknown, form: TargetForm) => {
			site.check()
			return scopeTarget(parts, site, run, capability, form)
		},
		within: (capability: unknown) => {
			site.check()
			return withinTables(parts, site, run, capability)
		},
		app: (capability: unknown) => {
			site.check()
			return applicationTables(parts, site, run, capability)
		},
		reference: referenceTables(parts, site, run),
		unscoped,
		rowsNaming: async (table: string, column: string, value: string) => {
			site.check()
			const model = table.startsWith(FRAMEWORK_PREFIX) ? undefined : modelOf(parts.models, table)
			if (model === undefined) {
				throw new QueryRefusedError('unknown_table', `the caller's table ${table} is not a table of src/db/tables.ts`)
			}
			const keyed = model.scope.mode === 'dimension' || model.scope.mode === 'child' || model.scope.mode === 'app'
			const page = await listRows(
				parts.contextOf(table),
				run,
				everything(),
				model.visible,
				{ where: [[column, '=', value]], limit: 2 },
				keyed ? [keyOf(model)] : model.visible,
				soleReach(model.actions.read[0] ?? ''),
			)
			return page.items
		},
		isThere: async (capability: unknown) => {
			site.check()
			const grant = resolved(parts, capability)
			if (grant.kind !== 'ref') {
				throw new CapabilityError('wrong_capability', `whether an object is there is asked by a Ref, not by ${describeGrant(grant)}`)
			}
			const owner = ownerOf(parts.models, grant.dimension)
			// Only an action that the table names has a condition there; for another one the object itself was looked up already.
			if (owner === undefined || !namesAction(owner, grant.action)) return true
			const context = parts.contextOf(owner.name)
			try {
				await selectOne(context, run, targetPredicate(context, namedRef(context, capability, grant.dimension)), [keyOf(owner)])
				return true
			} catch (error) {
				if (error instanceof NotFoundError) return false
				throw error
			}
		},
	})
}

/** Adds one table's handle; a table named like a target member would shadow it, so it is refused instead. */
function addTable(handle: Record<string, unknown>, table: string, rows: object): void {
	if (hasOwn(handle, table)) {
		throw new QueryRefusedError('invalid_name', `the table ${table} has the name of a ctx.db.target member; rename the table`)
	}
	setOwn(handle, table, rows)
}

function scopeTarget(parts: DataLayerParts, site: DataSite, run: Runner, capability: unknown, form: TargetForm): object {
	const grant = resolved(parts, capability)
	site.reads?.held(grant)
	if (grant.kind === 'row' && form === 'on') {
		return claimedRow(parts.contextOf(grant.table), site, run, capability)
	}
	if (grant.kind !== 'ref') {
		throw new CapabilityError('wrong_capability', 'ctx.db.target is built from a Ref; an over endpoint lists through ctx.db.within')
	}
	const dimension = grant.dimension
	const owner = ownerOf(parts.models, dimension)
	const handle: Record<string, unknown> = owner === undefined
		? unownedTarget(site, dimension)
		: targetRow(parts.contextOf(owner.name), site, run, capability, dimension, form)
	const tables = ownKeys(parts.models)
	for (let index = 0; index < tables.length; index++) {
		const model = modelOf(parts.models, tables[index] ?? '')
		if (model === undefined) {
			continue
		}
		const scope = model.scope
		if (scope.mode === 'child' && owner !== undefined && scope.parent === owner.name) {
			addTable(handle, model.name, childRows(parts.contextOf(model.name), site, run, capability))
		} else if (scope.mode === 'dimension' && scope.container?.dimension === dimension) {
			addTable(handle, model.name, containedRows(parts.contextOf(model.name), site, run, capability, dimension))
		} else if (form === 'in' && scope.mode === 'dimension' && model === owner && scope.container === undefined) {
			addTable(handle, model.name, ownerRow(parts.contextOf(model.name), site, run, capability))
		}
	}
	return freeze(handle)
}

function unownedTarget(site: DataSite, dimension: string): Record<string, unknown> {
	const message = `no table owns the dimension ${dimension}, so ctx.db.target has no row of its own`
	const refuse = refused(site, 'unknown_table', message)
	return { get: refuse, getForUpdate: refuse, update: refuse, remove: refuse }
}

/** The predicate of the target object, over the whole chain its `Ref` carries. */
function targetPredicate(context: TableContext, grant: RefGrant): OperationNode {
	return refScope(context, context.model, selfLinks(context.model), grant, new Date())
}

function targetRow(
	context: TableContext,
	site: DataSite,
	run: Runner,
	capability: unknown,
	dimension: string,
	form: TargetForm,
): Record<string, unknown> {
	const onOnly = (operation: string) => `${operation} acts on one object: declare access with on`
	const get = reading(site, context, capability, async () => {
		const grant = namedRef(context, capability, dimension)
		return selectOne(context, run, targetPredicate(context, grant), visibleFor(context.model, grant.action), soleReach(grant.action))
	})
	const lock = bound(site, async () => {
		const grant = namedRef(context, capability, dimension)
		const scope = targetPredicate(context, grant)
		const node = lockedSelectNode(context.model.name, visibleFor(context.model, grant.action), scope, context.model.dates)
		const session = await run.read()
		const rows = await session.run(node, {
			root: 'SelectQueryNode',
			table: context.model.name,
			joins: {},
			scope,
			lock: 'update',
			subqueries: context.subqueries,
		})
		const [row] = answerRows(dialectOf(context), context.model.name, rowColumnsOf(context.model), rows)
		if (row === undefined) {
			throw new NotFoundError(`${context.model.name} not found`)
		}
		await answerFiles(context.model, run.files, session, [row], soleReach(grant.action))
		return row
	})
	const getForUpdate = site.kind === 'job'
		? refused(site, 'read_only', 'a job writes inside ctx.transaction((tx) => …): use tx.db there')
		: site.kind === 'query'
		? refused(site, 'read_only', 'getForUpdate locks the row, so it runs only in a mutation: declare the endpoint with r.mutation')
		: form === 'on'
		? lock
		: refused(site, 'row_address', 'getForUpdate locks one object: declare access with on')
	const update = form === 'on'
		? writing(site, 'update', async (values: unknown, ...options: unknown[]) => {
			const grant = updatingRef(context, capability, dimension)
			const changes = readValues(values, updatableBy(context.model, grant.action), 'update', context.model)
			return updateRow(context, run, { scope: targetPredicate(context, grant) }, changes, versionArgument(context, options))
		})
		: refused(site, 'row_address', onOnly('update'))
	const remove = form === 'on'
		? writing(site, 'remove', async (...options: unknown[]) => {
			const scope = objectPredicate(context, capability, 'delete')
			await removeRow(context, run, { scope }, versionArgument(context, options))
		})
		: refused(site, 'row_address', onOnly('remove'))
	return { get, getForUpdate, update, remove }
}

/** A child table of the target: its rows under the target, addressed by their own key. */
function childRows(context: TableContext, site: DataSite, run: Runner, capability: unknown): object {
	const parent = childScope(context).parent.dimension
	const key = keyOf(context.model)
	return freeze({
		list: reading(site, context, capability, async (options?: unknown) => {
			const grant = namedRef(context, capability, parent)
			return listRows(context, run, parentPredicate(context, grant), visibleFor(context.model, grant.action), options, [key], soleReach(grant.action))
		}),
		all: reading(site, context, capability, async (options?: unknown) => {
			const grant = namedRef(context, capability, parent)
			return allRows(context, run, parentPredicate(context, grant), visibleFor(context.model, grant.action), options, [key], soleReach(grant.action))
		}),
		get: reading(site, context, capability, async (id: unknown) => {
			const grant = namedRef(context, capability, parent)
			if (typeof id !== 'string' || id.length === 0) {
				throw new QueryRefusedError('row_address', `a ${context.model.name} row is addressed by its ${key}, a non-empty string`)
			}
			return selectOne(context, run, parentPredicate(context, grant, id), visibleFor(context.model, grant.action), soleReach(grant.action))
		}),
		insert: writing(
			site,
			'insert',
			async (values: unknown, options?: unknown) => insertPrepared(context, run, prepareChildInsert(context, capability, values, options)),
		),
		update: writing(site, 'update', async (id: unknown, values: unknown, ...options: unknown[]) => {
			if (typeof id !== 'string' || id.length === 0) {
				throw new QueryRefusedError('row_address', `a ${context.model.name} row is addressed by its parent Ref and its ${key}`)
			}
			const grant = updatingRef(context, capability, parent)
			const changes = readValues(values, updatableBy(context.model, grant.action), 'update', context.model)
			return updateRow(context, run, { scope: parentPredicate(context, grant, id) }, changes, versionArgument(context, options))
		}),
		remove: writing(site, 'remove', async (id: unknown, ...options: unknown[]) => {
			await removeRow(context, run, { scope: childObjectPredicate(context, capability, id, 'delete') }, versionArgument(context, options))
		}),
	})
}

/** A dimension table the target contains: its rows listed in the target, and inserted into it. */
function containedRows(context: TableContext, site: DataSite, run: Runner, capability: unknown, dimension: string): object {
	return freeze({
		list: reading(site, context, capability, async (options?: unknown) => {
			const grant = namedRef(context, capability, dimension)
			const scope = refScope(context, context.model, context.model.chain, grant, new Date())
			return listRows(context, run, scope, visibleFor(context.model, grant.action), options, [keyOf(context.model)], soleReach(grant.action))
		}),
		all: reading(site, context, capability, async (options?: unknown) => {
			const grant = namedRef(context, capability, dimension)
			const scope = refScope(context, context.model, context.model.chain, grant, new Date())
			return allRows(context, run, scope, visibleFor(context.model, grant.action), options, [keyOf(context.model)], soleReach(grant.action))
		}),
		insert: writing(
			site,
			'insert',
			async (values: unknown, options?: unknown) => insertPrepared(context, run, prepareDimensionInsert(context, capability, values, options)),
		),
	})
}

/** A top-level scope's own row, keyed by the scope's value: what an `in` or `creates` endpoint inserts. */
function ownerRow(context: TableContext, site: DataSite, run: Runner, capability: unknown): object {
	return freeze({
		insert: writing(
			site,
			'insert',
			async (values: unknown, options?: unknown) => insertPrepared(context, run, prepareDimensionInsert(context, capability, values, options)),
		),
	})
}

function withinTables(parts: DataLayerParts, site: DataSite, run: Runner, capability: unknown): object {
	const grant = resolved(parts, capability)
	site.reads?.held(grant)
	if (grant.kind !== 'within') {
		throw new CapabilityError('wrong_capability', 'ctx.db.within is built from a Within; an on or in endpoint reaches its rows through ctx.db.target')
	}
	const handle: Record<string, unknown> = {}
	const tables = ownKeys(parts.models)
	for (let index = 0; index < tables.length; index++) {
		const model = modelOf(parts.models, tables[index] ?? '')
		const listable = model?.scope.mode === 'dimension' || model?.scope.mode === 'child'
		const context = model !== undefined && listable ? parts.contextOf(model.name) : undefined
		if (context !== undefined && reachedBy(context, grant.dimension)) {
			setOwn(handle, context.model.name, listedRows(parts, context, site, run, capability, () => reachPredicate(context, capability)))
		}
	}
	return freeze(handle)
}

/**
 * A table read through a `Within` by one of its read actions, with the columns that action reads: `undefined` from
 * `scope` is an empty `Within`, which reads nothing.
 */
function listedRows(
	parts: DataLayerParts,
	context: TableContext,
	site: DataSite,
	run: Runner,
	capability: unknown,
	scope: () => OperationNode | undefined,
): object {
	const key = [keyOf(context.model)]
	const visible = () => visibleFor(context.model, heldAction(context, capability))
	return freeze({
		claim: claiming(parts, context, site, capability),
		list: reading(site, context, capability, async (options?: unknown) => {
			const predicate = scope()
			return listRows(context, run, predicate, visible(), options, key, soleReach(heldAction(context, capability)))
		}),
		all: reading(site, context, capability, async (options?: unknown) => {
			const predicate = scope()
			return allRows(context, run, predicate, visible(), options, key, soleReach(heldAction(context, capability)))
		}),
		count: reading(site, context, capability, async (options?: unknown) => {
			const predicate = scope()
			return countRows(context, run, predicate, visible(), options)
		}),
		aggregate: reading(site, context, capability, async <Row>(spec: AggregateSpec<Row>) => {
			const predicate = scope()
			return aggregateRows(context, run, predicate, actionShape(context.model, visible()), spec)
		}),
	})
}

function applicationTables(parts: DataLayerParts, site: DataSite, run: Runner, capability: unknown): object {
	const grant = resolved(parts, capability)
	site.reads?.held(grant)
	if (grant.kind !== 'app') {
		return scopedApplicationTables(parts, site, run, capability)
	}
	// Each table this site reaches is listed, its handle built on its first read: a handler reads a few tables of many.
	const publicSite = site.public === true
	const handle = {}
	const tables = ownKeys(parts.models)
	for (let index = 0; index < tables.length; index++) {
		const model = modelOf(parts.models, tables[index] ?? '')
		if (model === undefined) {
			continue
		}
		const table = model.name
		if (model.scope.mode === 'app') {
			defineLazy(handle, table, () => {
				const context = parts.contextOf(table)
				const rows = applicationRows(parts, context, site, run, capability)
				return publicSite ? publicApplicationRows(context, site, run, capability, rows) : freeze(rows)
			})
		} else if (!publicSite && (model.scope.mode === 'dimension' || model.scope.mode === 'child')) {
			defineLazy(handle, table, () => appRecordRows(parts.contextOf(table), site, run, capability))
		}
	}
	return freeze(handle)
}

/**
 * A dimension or child table under an `app` capability, read-only and every row, with the columns its reaching actions
 * read alone (`visibleThrough`): listed and aggregated with its read action or an action of its `appRead`, counted with
 * those or an action of its `appCount`.
 */
function appRecordRows(context: TableContext, site: DataSite, run: Runner, capability: unknown): object {
	const model = context.model
	const key = [keyOf(model)]
	return freeze({
		list: reading(site, context, capability, async (options?: unknown) => {
			const { predicate, reach } = appRecordRead(context, capability, 'rows')
			return listRows(context, run, predicate, visibleThrough(model, reach), options, key, reach)
		}),
		all: reading(site, context, capability, async (options?: unknown) => {
			const { predicate, reach } = appRecordRead(context, capability, 'rows')
			return allRows(context, run, predicate, visibleThrough(model, reach), options, key, reach)
		}),
		count: reading(site, context, capability, async (options?: unknown) => {
			const { predicate, reach } = appRecordRead(context, capability, 'counts')
			return countRows(context, run, predicate, visibleThrough(model, reach), options)
		}),
		aggregate: reading(site, context, capability, async <Row>(spec: AggregateSpec<Row>) => {
			const { predicate, reach } = appRecordRead(context, capability, 'rows')
			return aggregateRows(context, run, predicate, actionShape(model, visibleThrough(model, reach)), spec)
		}),
	})
}

/** `ctx.db.app` of a scoped site: every application table, each read only under its read action (`scopedApplicationRead`). */
function scopedApplicationTables(parts: DataLayerParts, site: DataSite, run: Runner, capability: unknown): object {
	const handle = {}
	const tables = ownKeys(parts.models)
	for (let index = 0; index < tables.length; index++) {
		const model = modelOf(parts.models, tables[index] ?? '')
		if (model?.scope.mode === 'app') {
			const table = model.name
			defineLazy(handle, table, () => scopedApplicationRows(parts.contextOf(table), site, run, capability))
		}
	}
	return freeze(handle)
}

/** An application table read from a scoped site: listed, counted, aggregated and read by key, every row, writing nothing. */
function scopedApplicationRows(context: TableContext, site: DataSite, run: Runner, capability: unknown): object {
	const model = context.model
	const visible = model.visible
	const key = [keyOf(model)]
	const scope = () => scopedApplicationRead(context, capability)
	return freeze({
		list: reading(
			site,
			context,
			capability,
			async (options?: unknown) => listRows(context, run, scope(), visible, options, key, soleReach(heldAction(context, capability))),
		),
		all: reading(
			site,
			context,
			capability,
			async (options?: unknown) => allRows(context, run, scope(), visible, options, key, soleReach(heldAction(context, capability))),
		),
		count: reading(site, context, capability, async (options?: unknown) => countRows(context, run, scope(), visible, options)),
		aggregate: reading(site, context, capability, async <Row>(spec: AggregateSpec<Row>) => aggregateRows(context, run, scope(), context.shape, spec)),
		get: reading(
			site,
			context,
			capability,
			async (id: unknown) =>
				selectOne(
					context,
					run,
					scopedApplicationRead(context, capability, appKeyPredicate(model, id)),
					visible,
					soleReach(heldAction(context, capability)),
				),
		),
	})
}

/**
 * The row `key` names, for an `app` capability with an action the application table names, or any but a public
 * procedure's on a table read with `'any'`: within the conditions of the actions it holds that the table names, any one
 * admitting the row, and with the columns they read alone (`visibleThrough`).
 */
function namedAppRead(context: TableContext, capability: unknown, key: unknown): AppRead {
	const grant = runtimeOf(context.connection).capabilities.resolve(capability)
	const model = context.model
	const table = model.name
	if (grant.kind !== 'app') {
		throw new CapabilityError('wrong_capability', `a read of ${table} here needs the capability of an app endpoint, got ${describeGrant(grant)}`)
	}
	if (model.actions.readAny) {
		// Refuses a public procedure's grant, which reads no table read with 'any'.
		appListPredicate(context, capability)
		return { predicate: appGetScope(model, grant.actions, key), reach: freeze({ actions: grant.actions, narrowed: false }) }
	}
	const named: string[] = []
	for (let index = 0; index < grant.actions.length; index++) {
		const action = grant.actions[index]
		if (action !== undefined && namesAction(model, action)) {
			named[named.length] = action
		}
	}
	if (named.length === 0) {
		throw new CapabilityError(
			'wrong_action',
			`${table} does not name the action '${grant.actions.join("', '")}': read it from an app endpoint whose action ${table} names`,
		)
	}
	return { predicate: appGetScope(model, named, key), reach: freeze({ actions: named, narrowed: true }) }
}

/**
 * An application table under an `app` capability: listed, counted and aggregated with its read action; one row read
 * (and locked) with any action it names; inserted, updated and removed with that operation's action.
 */
function applicationRows(
	parts: DataLayerParts,
	context: TableContext,
	site: DataSite,
	run: Runner,
	capability: unknown,
): Readonly<Record<string, unknown>> {
	const model = context.model
	const table = model.name
	const key = [keyOf(model)]
	const getForUpdate = site.kind === 'job'
		? refused(site, 'read_only', 'a job writes inside ctx.transaction((tx) => …): use tx.db there')
		: site.kind === 'query'
		? refused(site, 'read_only', 'getForUpdate locks the row, so it runs only in a mutation: declare the endpoint with r.mutation')
		: bound(site, async (id: unknown) => {
			const { predicate: scope, reach } = namedAppRead(context, capability, id)
			const node = lockedSelectNode(table, visibleThrough(model, reach), scope, model.dates)
			const session = await run.read()
			const rows = await session.run(node, { root: 'SelectQueryNode', table, joins: {}, scope, lock: 'update', subqueries: context.subqueries })
			const [row] = answerRows(dialectOf(context), table, rowColumnsOf(model), rows)
			if (row === undefined) {
				throw new NotFoundError(`${table} not found`)
			}
			await answerFiles(model, run.files, session, [row], reach)
			return row
		})
	return {
		list: reading(site, context, capability, async (options?: unknown) => {
			const { predicate, reach } = appListRead(context, capability)
			return listRows(context, run, predicate, visibleThrough(model, reach), options, key, reach)
		}),
		all: reading(site, context, capability, async (options?: unknown) => {
			const { predicate, reach } = appListRead(context, capability)
			return allRows(context, run, predicate, visibleThrough(model, reach), options, key, reach)
		}),
		count: reading(site, context, capability, async (options?: unknown) => {
			const { predicate, reach } = appListRead(context, capability)
			return countRows(context, run, predicate, visibleThrough(model, reach), options)
		}),
		aggregate: reading(site, context, capability, async <Row>(spec: AggregateSpec<Row>) => {
			const { predicate, reach } = appListRead(context, capability)
			return aggregateRows(context, run, predicate, actionShape(model, visibleThrough(model, reach)), spec)
		}),
		get: reading(site, context, capability, async (id: unknown) => {
			const { predicate, reach } = namedAppRead(context, capability, id)
			return selectOne(context, run, predicate, visibleThrough(model, reach), reach)
		}),
		getForUpdate,
		claim: claiming(parts, context, site, capability),
		insert: writing(
			site,
			'insert',
			async (values: unknown, options?: unknown) => insertPrepared(context, run, prepareApplicationInsert(context, capability, values, options)),
		),
		update: writing(site, 'update', async (id: unknown, values: unknown, ...options: unknown[]) => {
			const { scope, changes } = appUpdate(context, capability, id, values)
			return updateRow(context, run, { scope }, changes, versionArgument(context, options))
		}),
		remove: writing(site, 'remove', async (id: unknown, ...options: unknown[]) => {
			await removeRow(context, run, { scope: appRowPredicate(context, capability, id, 'delete') }, versionArgument(context, options))
		}),
	}
}

/**
 * An application table of a public procedure: listed, counted, aggregated and read by key under its read action only;
 * inserted with only the new key and version answered; updated or removed only by an id a verified signed token of the
 * request carries, under `expectVersion`, answering only the new version; never locked or claimed.
 */
function publicApplicationRows(
	context: TableContext,
	site: DataSite,
	run: Runner,
	capability: unknown,
	rows: Readonly<Record<string, unknown>>,
): object {
	const model = context.model
	const refusal = (operation: string) =>
		refused(site, 'public_reach', `a public procedure does not ${operation} a ${model.name} row: it inserts, and reads under the read action`)
	/** A row a public procedure may change: one a verified token names, of a table whose rows carry a version. */
	const tokenRow = (operation: string, id: unknown): void => {
		if (model.version === undefined) {
			throw new QueryRefusedError('public_reach', `a public procedure ${operation}s only a versioned row, and ${model.name} declares no version`)
		}
		if (typeof id !== 'string' || site.carried?.has(id) !== true) {
			throw new QueryRefusedError(
				'public_reach',
				`a public procedure ${operation}s a ${model.name} row only by an id a verified signed token of its request carries`,
			)
		}
	}
	return freeze({
		list: rows['list'],
		all: bound(site, async () => {
			// The table's own read refusal first, as list answers it, so the message never points to a list it refuses too.
			appListPredicate(context, capability)
			throw new QueryRefusedError('public_reach', 'a public procedure pages its reads: read the table with list')
		}),
		count: rows['count'],
		aggregate: rows['aggregate'],
		get: bound(site, async (id: unknown) => {
			appListPredicate(context, capability)
			const action = heldAction(context, capability)
			return selectOne(context, run, appKeyScope(model, [action], id), visibleFor(model, action), soleReach(action))
		}),
		getForUpdate: refusal('lock'),
		claim: refusal('claim'),
		update: writing(site, 'update', async (id: unknown, values: unknown, ...options: unknown[]) => {
			tokenRow('update', id)
			const { scope, changes } = appUpdate(context, capability, id, values)
			const saved = await updateRow<Readonly<Record<string, unknown>>>(context, run, { scope }, changes, versionArgument(context, options))
			return freeze({ version: saved['version'] })
		}),
		remove: writing(site, 'remove', async (id: unknown, ...options: unknown[]) => {
			tokenRow('remove', id)
			await removeRow(context, run, { scope: appRowPredicate(context, capability, id, 'delete') }, versionArgument(context, options))
		}),
		insert: bound(site, async (values: unknown, options?: unknown) => {
			const prepared = prepareApplicationInsert(context, capability, values, options)
			if (prepared.conflict !== undefined && prepared.conflict.mode !== 'nothing') {
				throw new QueryRefusedError('public_reach', `a public procedure's insert into ${model.name} takes onConflict do: 'nothing' only`)
			}
			return insertPrepared(context, run, prepared)
		}),
	})
}

// ── Queues: a claim's lease, then each row finished through its row.ref ───────────────────────────────────────────────

/** A claim's first backoff where the site names no schedule period: one minute, the shortest cron period. */
const DEFAULT_TICK_MS = 60_000
/** The longest backoff: past it the doubling stops, so a row with many attempts is still due within a month. */
const MAX_BACKOFF_MS = 30 * 24 * 60 * 60_000
/** A claim re-arms its job no sooner than this after it ran, unless it took its full limit. */
const CLAIM_REARM_MIN_MS = 1_000

/**
 * When a claim that leased rows re-arms its job, by the claim's own clock `now`: at once after a full claim, else
 * at the next due row it would take but no sooner than a second after it, or never when it would take none.
 */
export function claimRearmAt(now: Date, full: boolean, next: Date | null): Date | null {
	if (full) {
		return new Date(now.getTime() + 1)
	}
	return next === null ? null : new Date(Math.max(next.getTime(), now.getTime() + CLAIM_REARM_MIN_MS))
}

/** The backoff after a row's `attempts`-th claim: one tick, doubling with each further claim. */
function backoffMs(tickMs: number, attempts: number): number {
	let backoff = tickMs
	for (let claim = 1; claim < attempts && backoff < MAX_BACKOFF_MS; claim++) {
		backoff *= 2
	}
	return Math.min(backoff, MAX_BACKOFF_MS)
}

/** A queue row's due time as the layer answers it. */
function dueOf(row: Readonly<Record<string, unknown>>, table: string, column: string): Date {
	const due = row[column]
	if (!(due instanceof Date)) {
		throw new QueryRefusedError('unexpected_row', `${table}.${column} came back as ${typeof due}; a queue's due column is a timestamp`)
	}
	return due
}

/** `claim`, where the site may lease: a job outside its transaction. Inside one a failure would roll the lease back. */
function claiming(parts: DataLayerParts, context: TableContext, site: DataSite, capability: unknown): (options?: unknown) => Promise<unknown> {
	if (site.kind === 'query') {
		return refused(site, 'claim_site', 'claim leases rows, so it runs only in a job')
	}
	if (site.kind === 'mutation') {
		return refused(
			site,
			'claim_site',
			'claim leases rows in a transaction of its own: a job calls it on ctx.db before ctx.transaction, never inside one or in a request',
		)
	}
	return bound(site, (options?: unknown) => claimRows(parts, context, site, capability, options))
}

/**
 * How many claimed ids one lease update names. SQLite in a Durable Object binds at most 100 parameters a statement; its
 * compiler now binds an `in` list of texts (the ids, a Within's values) as one JSON parameter, so this only bounds a
 * statement's size. Every chunk runs in the claim's one fenced transaction.
 */
const CLAIM_UPDATE_IDS = 50

/**
 * Leases up to `limit` due rows in a transaction of its own, fenced by the job attempt's lease: each claimed row's
 * attempts grow by one and its `due` moves by the backoff, so a failure or a crash leaves it due again later. Answers
 * each row with the columns the capability's action reads, its new version and attempts, and its `ref`.
 */
async function claimRows(
	parts: DataLayerParts,
	context: TableContext,
	site: DataSite,
	capability: unknown,
	input: unknown,
): Promise<readonly Readonly<Record<string, unknown>>[]> {
	const model = context.model
	const table = model.name
	const { grant, action, scope } = claimScope(context, capability)
	const queue = model.queue
	const version = model.version
	if (queue === undefined || version === undefined) {
		throw new CapabilityError('undeclared_operation', `${table} is not a queue table: its policy declares no queue`)
	}
	const options = readOptions(input, ['limit', 'where'], 'claim')
	if (options['limit'] === undefined) {
		throw new QueryRefusedError('list_page', 'claim takes { limit }: attempts count claims, so claim only what the run will reach')
	}
	const limit = limitOf(options['limit'])
	const visible = visibleFor(model, action)
	const conditions = conditionsOf(context, actionShape(model, visible), options['where'])
	if (scope === undefined || conditions === undefined) {
		return []
	}
	const dialect = dialectOf(context)
	const key = keyOf(model)
	const chain = model.chain.map((link) => link.column)
	const selected = namesOf(nameSet([...visible, key, version, queue.attempts, ...chain]))
	const tickMs = site.tickMs ?? DEFAULT_TICK_MS
	const byDue = { column: queue.due, direction: 'asc' as const }
	const order = [byDue, { column: key, direction: 'asc' as const }]
	const runtime = parts.runtime()
	const fenced = site.fenced ?? ((work) => parts.fenced(runtime, work))
	const leased = await fenced(async (session) => {
		const now = await databaseNow(session)
		const waiting = { due: queue.due, attempts: queue.attempts, now, maxAttempts: queue.maxAttempts }
		const node = claimNode(rowState(table, conditions, order, limit), selected, waiting, scope, model.dates, dialect)
		const rows = await session.run<Readonly<Record<string, unknown>>>(node, {
			root: 'SelectQueryNode',
			table,
			joins: {},
			scope,
			lock: 'claim',
			subqueries: context.subqueries,
		})
		const byAttempts = new Map<number, string[]>()
		for (const row of rows) {
			const attempts = row[queue.attempts]
			const id = row[key]
			if (typeof attempts !== 'number' || !isSafeInteger(attempts) || typeof id !== 'string') {
				throw new QueryRefusedError('unexpected_row', `${table}.${queue.attempts} must be an integer and ${table}.${key} text`)
			}
			byAttempts.set(attempts, [...(byAttempts.get(attempts) ?? []), id])
		}
		const claimed = new Map<string, { readonly version: number; readonly attempts: number; readonly due: Date }>()
		for (const [attempts, ids] of byAttempts) {
			const due = new Date(now.getTime() + backoffMs(tickMs, attempts + 1))
			const changes = new Map<string, Primitive>([[queue.attempts, attempts + 1], [queue.due, due]])
			for (let start = 0; start < ids.length; start += CLAIM_UPDATE_IDS) {
				const chunk = ids.slice(start, start + CLAIM_UPDATE_IDS)
				const updated = await session.run<Readonly<Record<string, unknown>>>(
					updateNode(table, boundValues(context, changes), version, scopedWhere(inList(table, key, chunk), scope), answer(context)),
					{ root: 'UpdateQueryNode', table, joins: {}, scope, subqueries: context.subqueries },
				)
				for (const row of updated) {
					const id = row['id']
					const next = row['version']
					if (typeof id !== 'string' || typeof next !== 'number' || !isSafeInteger(next)) {
						throw new QueryRefusedError('unexpected_row', `${table}.${version} came back as ${typeof next}; a version column is INTEGER`)
					}
					claimed.set(id, { version: next, attempts: attempts + 1, due })
				}
			}
		}
		// The job runs again when this claim would next find a row; a claim that found nothing leaves the re-arm as it is.
		const fence = runtime.capabilities.fence()
		if (fence !== null && rows.length > 0) {
			const full = rows.length >= limit
			let next: Date | null = null
			if (!full) {
				const later = nextClaimNode(rowState(table, conditions, [byDue], 1), waiting, scope, model.dates, dialect)
				const [row] = answerRows(
					dialect,
					table,
					rowColumnsOf(model),
					await session.run<Readonly<Record<string, unknown>>>(later, {
						root: 'SelectQueryNode',
						table,
						joins: {},
						scope,
						subqueries: context.subqueries,
					}),
				)
				next = row === undefined ? null : dueOf(row, table, queue.due)
			}
			await rearmClaim(runtime, session, fence, claimRearmAt(now, full, next))
		}
		return {
			rows: await answerFiles(
				model,
				site.files,
				session,
				answerRows(dialect, table, rowColumnsOf(model), rows),
				soleReach(action),
				nameSet(site.holds ?? []),
			),
			claimed,
		}
	})
	return leased.rows.map((row) => {
		const id = String(row[key])
		const lease = leased.claimed.get(id)
		if (lease === undefined) {
			throw new QueryRefusedError('unexpected_row', `the claim of ${table} updated no row ${id}`)
		}
		const links = new Map<string, string>()
		for (const name of chain) {
			links.set(name, String(row[name]))
		}
		const ref = runtimeOf(context.connection).capabilities.row({ table, action, principal: grant.principal, id, chain: links })
		const answered: Record<string, unknown> = {}
		for (const name of visible) {
			setOwn(answered, name, row[name])
		}
		setOwn(answered, version, lease.version)
		setOwn(answered, 'version', lease.version)
		if (inSet(nameSet(visible), queue.attempts)) {
			setOwn(answered, queue.attempts, lease.attempts)
		}
		if (inSet(nameSet(visible), queue.due)) {
			setOwn(answered, queue.due, lease.due)
		}
		setOwn(answered, 'ref', ref)
		return freeze(answered)
	})
}

/**
 * `tx.db.on(row.ref)`: the claimed row, finished in the job's transaction. `update(values, { expectVersion, done })`
 * writes the columns of the claim's action and, with `done: true`, clears `due` in the same statement; `remove` deletes
 * it with the table's delete action; `requeue({ at })` makes it due at `at` (now by default) with no attempts.
 */
function claimedRow(context: TableContext, site: DataSite, run: Runner, capability: unknown): object {
	const model = context.model
	const queue = model.queue
	if (queue === undefined) {
		throw new CapabilityError('undeclared_operation', `${model.name} is not a queue table: its policy declares no queue`)
	}
	return freeze({
		update: writing(site, 'update', async (values: unknown, input?: unknown) => {
			const scope = claimedRowPredicate(context, capability, 'update')
			const options = readOptions(input, ['expectVersion', 'done'], 'update')
			const done = options['done']
			if (done !== undefined && typeof done !== 'boolean') {
				throw new QueryRefusedError('invalid_argument', 'update takes done: true to finish the row, or no done')
			}
			const changes = readValues(values, updatableBy(model, heldAction(context, capability)), 'update', model)
			if (done === true) {
				changes.set(queue.due, null)
			}
			return updateRow(context, run, { scope }, changes, versionArgument(context, [options]))
		}),
		remove: writing(site, 'remove', async (input?: unknown) => {
			const scope = claimedRowPredicate(context, capability, 'delete')
			const options = readOptions(input, ['expectVersion'], 'remove')
			await removeRow(context, run, { scope }, versionArgument(context, [options]))
		}),
		requeue: writing(site, 'update', async (input?: unknown) => {
			const scope = claimedRowPredicate(context, capability, 'update')
			const options = readOptions(input, ['at'], 'requeue')
			const at = options['at'] === undefined ? await databaseNow(await run.read()) : dueTime(model.name, queue.due, options['at'])
			const changes = new Map<string, Primitive>([[queue.due, at], [queue.attempts, 0]])
			return updateRow(context, run, { scope }, changes, undefined)
		}),
	})
}

/** A requeue's time: a valid `Date`, or ISO 8601 text with an offset. */
function dueTime(table: string, column: string, value: unknown): Date | string {
	if (value instanceof Date) {
		if (Number.isNaN(value.getTime())) {
			throw new QueryRefusedError('invalid_value', `requeue takes at, a valid Date`)
		}
		return value
	}
	if (typeof value === 'string') {
		return timestampInput(value, `${table}.${column}`)
	}
	throw new QueryRefusedError('invalid_argument', 'requeue takes { at?: Date | ISO 8601 text }')
}

function referenceTables(parts: DataLayerParts, site: DataSite, run: Runner): object {
	const handle: Record<string, unknown> = {}
	const tables = ownKeys(parts.models)
	for (let index = 0; index < tables.length; index++) {
		const model = modelOf(parts.models, tables[index] ?? '')
		if (model?.scope.mode === 'reference') {
			const context = parts.contextOf(model.name)
			setOwn(
				handle,
				model.name,
				freeze({
					list: reading(
						site,
						context,
						undefined,
						async (options?: unknown) => listRows(context, run, everything(), model.visible, options, model.visible),
					),
					all: reading(site, context, undefined, async (options?: unknown) => allRows(context, run, everything(), model.visible, options, model.visible)),
					count: reading(site, context, undefined, async (options?: unknown) => countRows(context, run, everything(), model.visible, options)),
				}),
			)
		}
	}
	return freeze(handle)
}

function unscopedTables(parts: DataLayerParts, site: DataSite, run: Runner): object | undefined {
	const declared = ownKeys(site.unscoped)
	if (declared.length === 0) {
		return undefined
	}
	const handle: Record<string, unknown> = {}
	for (let index = 0; index < declared.length; index++) {
		const table = declared[index] ?? ''
		const mode = site.unscoped[table]
		if (table.startsWith(FRAMEWORK_PREFIX)) {
			throw new QueryRefusedError('framework_table', `${table} is a framework table; unscoped reaches only the tables of src/db/tables.ts`)
		}
		if (modelOf(parts.models, table) === undefined) {
			throw new QueryRefusedError('unknown_table', `unscoped declares ${table}, which is not a table of src/db/tables.ts`)
		}
		if (mode !== 'read' && mode !== 'write') {
			throw new QueryRefusedError('undeclared_reach', `unscoped declares ${table} as ${String(mode)}; the modes are 'read' and 'write'`)
		}
		setOwn(handle, table, unscopedRows(parts.contextOf(table), site, run, mode))
	}
	return freeze(handle)
}

/** A table outside the site's scope, declared: its scope predicate is `true`, and in `'read'` it writes nothing. */
function unscopedRows(context: TableContext, site: DataSite, run: Runner, mode: UnscopedMode): object {
	const model = context.model
	const table = model.name
	const visible = model.visible
	const keyed = model.scope.mode === 'dimension' || model.scope.mode === 'child' || model.scope.mode === 'app'
	// An unscoped read reads through the table's read action.
	const unscopedRead = model.actions.read[0] ?? ''
	const byKey = (id: unknown): OperationNode => {
		if (!keyed) {
			throw new QueryRefusedError('row_address', `${table} has no key; read it with list`)
		}
		if (typeof id !== 'string' || id.length === 0) {
			throw new QueryRefusedError('row_address', `a ${table} row is addressed by its ${keyOf(model)}, a non-empty string`)
		}
		return equals(table, keyOf(model), id)
	}
	const write = <A extends unknown[], R>(operation: 'insert' | 'update' | 'remove', method: (...args: A) => Promise<R>) => {
		if (model.view) {
			return refused(site, 'read_only', `${table} is a view, which no handler writes`)
		}
		// A row that hands out access is placed by its writer; an unscoped write would delegate without the writer's bound.
		if (delegates(model) || context.writers.length > 0) {
			return refused(
				site,
				'undeclared_reach',
				`${table} hands out access, so it is written through a capability only, never unscoped`,
			)
		}
		if (mode === 'read') {
			const verb = operation === 'remove' ? 'remove' : operation
			return refused(site, 'undeclared_reach', `${table} is declared unscoped: 'read', so ${verb} needs unscoped: { ${table}: 'write' }`)
		}
		return writing(site, operation, method)
	}
	return freeze({
		list: reading(
			site,
			context,
			undefined,
			async (options?: unknown) => listRows(context, run, everything(), visible, options, keyed ? [keyOf(model)] : visible, soleReach(unscopedRead)),
		),
		all: reading(
			site,
			context,
			undefined,
			async (options?: unknown) => allRows(context, run, everything(), visible, options, keyed ? [keyOf(model)] : visible, soleReach(unscopedRead)),
		),
		count: reading(site, context, undefined, async (options?: unknown) => countRows(context, run, everything(), visible, options)),
		aggregate: reading(
			site,
			context,
			undefined,
			async <Row>(spec: AggregateSpec<Row>) => aggregateRows(context, run, everything(), context.shape, spec),
		),
		get: reading(site, context, undefined, async (id: unknown) => {
			const scope = everything()
			const dialect = dialectOf(context)
			const node = selectNode(rowState(table, [], [], 1), visible, scope, byKey(id), model.dates, dialect)
			const session = await run.read()
			const rows = await session.run(node, { root: 'SelectQueryNode', table, joins: {}, scope, subqueries: context.subqueries })
			const [row] = answerRows(dialect, table, rowColumnsOf(model), rows)
			if (row === undefined) {
				throw new NotFoundError(`${table} not found`)
			}
			await answerFiles(model, run.files, session, [row], soleReach(unscopedRead))
			return row
		}),
		insert: write('insert', async (values: unknown) => insertUnscoped(context, run, site.principal, values)),
		update: write('update', async (id: unknown, values: unknown, ...options: unknown[]) => {
			const changes = readValues(values, model.update, 'update', model)
			return updateRow(context, run, { scope: everything(), conditions: byKey(id) }, changes, versionArgument(context, options))
		}),
		remove: write('remove', async (id: unknown, ...options: unknown[]) => {
			await removeRow(context, run, { scope: everything(), conditions: byKey(id) }, versionArgument(context, options))
		}),
	})
}

/**
 * No capability stamps an unscoped row's containment, so the caller names every containment column; the key, the
 * version and the creator stay the layer's.
 */
async function insertUnscoped(context: TableContext, run: Runner, principal: string, values: unknown): Promise<unknown> {
	const model = context.model
	if (model.scope.mode !== 'dimension' && model.scope.mode !== 'child' && model.scope.mode !== 'app') {
		throw new QueryRefusedError('read_only', `${model.name} is a ${model.scope.mode} table, which no handler writes`)
	}
	const chain: string[] = []
	for (let index = 0; index < model.chain.length; index++) {
		chain[chain.length] = model.chain[index]?.column ?? ''
	}
	const allowed = nameSet([...namesOf(model.insert), ...chain])
	const row = readValues(values, allowed, 'insert', model)
	for (let index = 0; index < chain.length; index++) {
		const name = chain[index] ?? ''
		const value = row.get(name)
		if (typeof value !== 'string' || value.length === 0) {
			throw new QueryRefusedError(
				'invalid_argument',
				`an unscoped insert into ${model.name} names its containment: ${name} (containment columns: ${chain.join(', ')})`,
			)
		}
	}
	row.set(keyOf(model), uuidv7())
	if (model.version !== undefined) {
		row.set(model.version, 1)
	}
	if (model.createdBy !== undefined) {
		row.set(model.createdBy, principal)
	}
	return insertRow(context, run, row, undefined)
}

// ── Lists: keyset pages over the visible columns ──────────────────────────────────────────────────────────────────────

interface OrderColumn {
	readonly column: string
	readonly direction: 'asc' | 'desc'
}

/** The option object a list or a count takes, read through own data properties only; an unknown field is refused. */
function readOptions(options: unknown, allowed: readonly string[], what: string): Readonly<Record<string, unknown>> {
	if (options === undefined) {
		return {}
	}
	if (typeof options !== 'object' || options === null) {
		throw new QueryRefusedError('invalid_argument', `${what} takes { ${allowed.join(', ')} }`)
	}
	const fields = nameSet(allowed)
	const keys = ownNames(options)
	const read: Record<string, unknown> = {}
	for (let index = 0; index < keys.length; index++) {
		const key = keys[index] ?? ''
		const descriptor = ownDescriptor(options, key)
		if (!inSet(fields, key)) {
			throw new QueryRefusedError('invalid_argument', `${key} is not an option of ${what} (options: ${allowed.join(', ')})`)
		}
		if (descriptor === undefined || !hasOwn(descriptor, 'value')) {
			throw new QueryRefusedError('invalid_argument', `${what}.${key} is an accessor; ${what} takes plain values`)
		}
		setOwn(read, key, descriptor.value)
	}
	return read
}

/**
 * A list's `where`, parsed, with each value as its dialect binds it (`boundTerms`). Undefined when a condition is an
 * `in` with an empty list: it matches no row, so the read answers nothing and sends no statement, as an empty `Within`.
 */
function conditionsOf(context: TableContext, shape: TableShape, where: unknown): readonly (Compare | Contains)[] | undefined {
	if (where === undefined) {
		return []
	}
	const parsed = parseList(where, (condition): Compare | Contains | undefined => {
		const parts = parseList(condition, (part) => part)
		if (parts === undefined || parts.length !== 3) {
			throw new QueryRefusedError('invalid_argument', 'where takes [column, operator, value] conditions, each a plain array')
		}
		if (parts[1] === 'in' && parseList(parts[2], (item) => item)?.length === 0) {
			// The column is still held to the capability's columns: an empty list does not make a hidden one nameable.
			comparableColumnOf(shape, parts[0], 'compares')
			return undefined
		}
		return parseCondition(shape, parts[0], parts[1], parts[2])
	})
	if (parsed === undefined) {
		throw new QueryRefusedError('invalid_argument', 'where takes a plain array of [column, operator, value] conditions')
	}
	const conditions: (Compare | Contains)[] = []
	for (let index = 0; index < parsed.length; index++) {
		const condition = parsed[index]
		if (condition === undefined) {
			return undefined
		}
		conditions[index] = condition
	}
	return boundTerms(context, context.model, conditions)
}

function orderOf(shape: TableShape, orderBy: unknown, tiebreak: readonly string[]): OrderColumn[] {
	const terms = orderBy === undefined ? [] : parseList(orderBy, (term): OrderColumn => {
		const parts = parseList(term, (part) => part)
		const direction = parts?.[1]
		if (parts === undefined || parts.length !== 2 || (direction !== 'asc' && direction !== 'desc')) {
			throw new QueryRefusedError('list_page', "orderBy takes [column, 'asc' | 'desc'] terms, each a plain array")
		}
		return { column: comparableColumnOf(shape, parts[0], 'orders by'), direction }
	})
	if (terms === undefined) {
		throw new QueryRefusedError('list_page', "orderBy takes a plain array of [column, 'asc' | 'desc'] terms")
	}
	const order = [...terms]
	const named = nameSet(terms.map((term) => term.column))
	for (let index = 0; index < tiebreak.length; index++) {
		// The tiebreak is held to the capability's columns like the caller's terms: a page never orders by a hidden one.
		const name = columnOf(shape, tiebreak[index])
		if (!inSet(named, name)) {
			order[order.length] = { column: name, direction: 'asc' }
		}
	}
	return order
}

function limitOf(limit: unknown): number {
	if (limit === undefined) {
		return DEFAULT_LIST_LIMIT
	}
	if (typeof limit !== 'number' || !isSafeInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
		throw new QueryRefusedError('list_page', `limit must be an integer from 1 to ${MAX_LIST_LIMIT}`)
	}
	return limit
}

function rowState(table: string, conditions: readonly (Compare | Contains)[], order: readonly OrderColumn[], limit: number | undefined): SelectState {
	return { origin: freeze({}), table, columns: undefined, conditions, orderBy: order, limit, offset: undefined, joins: [], matchesNone: false }
}

/** The list a cursor belongs to, as its signature covers it: its table and its whole order, the tiebreak included. */
function cursorList(table: string, order: readonly OrderColumn[]): string {
	return JSON.stringify([table, order.map((term) => [term.column, term.direction])])
}

/** A page's position: the text of its last row's order columns (`keyset.c<n>`), signed for its list. */
async function encodeCursor(
	key: () => Promise<CryptoKey>,
	table: string,
	row: Readonly<Record<string, unknown>>,
	order: readonly OrderColumn[],
): Promise<string> {
	const values: CursorValue[] = order.map(({ column: name }, index) => {
		const value = hasOwn(row, cursorAlias(index)) ? row[cursorAlias(index)] : null
		if (typeof value === 'string' || value === null) {
			return value
		}
		throw new QueryRefusedError('list_page', `${name} came back as ${typeof value} text, which a list cannot page by`)
	})
	return await signCursor(key, cursorList(table, order), values)
}

/** A row as the caller sees it: the position columns stay the layer's. */
function withoutCursor(row: Readonly<Record<string, unknown>>, order: readonly OrderColumn[]): Readonly<Record<string, unknown>> {
	const item: Record<string, unknown> = {}
	const keys = ownKeys(row)
	const cursor = nameSet(order.map((_term, index) => cursorAlias(index)))
	for (let index = 0; index < keys.length; index++) {
		const key = keys[index] ?? ''
		if (!inSet(cursor, key)) {
			setOwn(item, key, row[key])
		}
	}
	return item
}

function compare(table: string, name: string, operator: '>' | '>=' | '<' | '<=' | '=', value: Primitive): OperationNode {
	return BinaryOperationNode.create(column(table, name), OperatorNode.create(operator), ValueNode.create(value))
}

function isNull(table: string, name: string, negated: boolean): OperationNode {
	return BinaryOperationNode.create(column(table, name), OperatorNode.create(negated ? 'is not' : 'is'), ValueNode.createImmediate(null))
}

/**
 * Rows after `value` in one order column, where Postgres sorts nulls last ascending and first descending. A NOT NULL
 * column holds no null, so its terms leave the null out.
 */
function after(table: string, order: OrderColumn, value: CursorValue, notNull: NameSet): OperationNode | undefined {
	if (order.direction === 'asc') {
		if (value === null) {
			return undefined
		}
		const later = compare(table, order.column, '>', value)
		return inSet(notNull, order.column) ? later : anyOf([later, isNull(table, order.column, false)])
	}
	return value === null ? isNull(table, order.column, true) : compare(table, order.column, '<', value)
}

/** Rows at or after `value` in one order column, or undefined where that is every row (a null, descending). */
function atOrAfter(table: string, order: OrderColumn, value: CursorValue, notNull: NameSet): OperationNode | undefined {
	if (order.direction === 'desc') {
		return value === null ? undefined : compare(table, order.column, '<=', value)
	}
	if (value === null) {
		return isNull(table, order.column, false)
	}
	const later = compare(table, order.column, '>=', value)
	return inSet(notNull, order.column) ? later : anyOf([later, isNull(table, order.column, false)])
}

/**
 * `(c1 after v1) or (c1 = v1 and c2 after v2) or …`: every row the order puts after the cursor's. The first column's
 * bound is ANDed before it, though every branch implies it: a database reads that bound as a range of an index on the
 * order and stops after the page, where the disjunction alone makes it fetch and sort every row before the cursor's.
 */
function keysetAfter(table: string, order: readonly OrderColumn[], values: readonly CursorValue[], notNull: NameSet): OperationNode {
	const branches: OperationNode[] = []
	for (let index = 0; index < order.length; index++) {
		const term = order[index]
		const position = term === undefined ? undefined : after(table, term, values[index] ?? null, notNull)
		if (term === undefined || position === undefined) {
			continue
		}
		const equal: OperationNode[] = []
		for (let previous = 0; previous < index; previous++) {
			const name = order[previous]?.column ?? ''
			const value = values[previous] ?? null
			equal[equal.length] = value === null ? isNull(table, name, false) : compare(table, name, '=', value)
		}
		branches[branches.length] = equal.length === 0 ? position : allOf([...equal, position])
	}
	if (branches.length === 0) {
		return ValueNode.createImmediate(false)
	}
	const first = order[0]
	const bound = first === undefined ? undefined : atOrAfter(table, first, values[0] ?? null, notNull)
	const rows = anyOf(branches)
	return bound === undefined ? rows : AndNode.create(bound, rows)
}

/** One keyset page: `limit` rows in the order asked, the tiebreak columns last, and the cursor of the next page. */
async function listRows(
	context: TableContext,
	run: Runner,
	scope: OperationNode | undefined,
	visible: readonly string[],
	input: unknown,
	tiebreak: readonly string[],
	reach?: ReadReach,
): Promise<{ readonly items: Readonly<Record<string, unknown>>[]; readonly next: string | null }> {
	const table = context.model.name
	const options = readOptions(input, ['where', 'orderBy', 'limit', 'after'], 'list')
	const shape = actionShape(context.model, visible)
	const conditions = conditionsOf(context, shape, options['where'])
	const order = orderOf(shape, options['orderBy'], tiebreak)
	const limit = limitOf(options['limit'])
	const session = await run.read()
	// Read once per page, whether the page verifies `after`, signs `next` or both.
	let read: Promise<CryptoKey> | undefined
	const key = (): Promise<CryptoKey> => (read ??= cursorKey(session))
	const position = options['after'] === undefined
		? undefined
		: keysetAfter(table, order, await openCursor(key, cursorList(table, order), options['after'], order.length), context.model.notNull)
	if (scope === undefined || conditions === undefined) {
		return { items: [], next: null }
	}
	const dialect = dialectOf(context)
	const node = withCursorColumns(
		selectNode(rowState(table, conditions, order, limit + 1), visible, scope, position, context.model.dates, dialect, context.model.notNull),
		table,
		order.map((term) => term.column),
	)
	const rows = await session.run<Readonly<Record<string, unknown>>>(node, {
		root: 'SelectQueryNode',
		table,
		joins: {},
		scope,
		subqueries: context.subqueries,
		through: context.through,
	})
	const page = answerRows(dialect, table, rowColumnsOf(context.model), rows.slice(0, limit))
	const last = page[page.length - 1]
	const items = page.map((row) => withoutCursor(row, order))
	return {
		items: reach === undefined ? items : await answerFiles(context.model, run.files, session, items, reach),
		next: rows.length > limit && last !== undefined ? await encodeCursor(key, table, last, order) : null,
	}
}

/**
 * Every row of a read in one statement, in the order asked with the tiebreak last, or a refusal when more than
 * `MAX_ALL_ROWS` match: it never answers a truncated set.
 */
async function allRows(
	context: TableContext,
	run: Runner,
	scope: OperationNode | undefined,
	visible: readonly string[],
	input: unknown,
	tiebreak: readonly string[],
	reach?: ReadReach,
): Promise<Readonly<Record<string, unknown>>[]> {
	const table = context.model.name
	const options = readOptions(input, ['where', 'orderBy'], 'all')
	const shape = actionShape(context.model, visible)
	const conditions = conditionsOf(context, shape, options['where'])
	const order = orderOf(shape, options['orderBy'], tiebreak)
	if (scope === undefined || conditions === undefined) {
		return []
	}
	const dialect = dialectOf(context)
	const node = selectNode(
		rowState(table, conditions, order, MAX_ALL_ROWS + 1),
		visible,
		scope,
		undefined,
		context.model.dates,
		dialect,
		context.model.notNull,
	)
	const session = await run.read()
	const rows = await session.run<Readonly<Record<string, unknown>>>(node, {
		root: 'SelectQueryNode',
		table,
		joins: {},
		scope,
		subqueries: context.subqueries,
		through: context.through,
	})
	if (rows.length > MAX_ALL_ROWS) {
		throw new QueryRefusedError('too_many_rows', `all() of ${table} matches more than ${MAX_ALL_ROWS} rows: narrow it with where, or page it with list`)
	}
	const items = answerRows(dialect, table, rowColumnsOf(context.model), rows)
	return reach === undefined ? items : await answerFiles(context.model, run.files, session, items, reach)
}

async function countRows(
	context: TableContext,
	run: Runner,
	scope: OperationNode | undefined,
	visible: readonly string[],
	input: unknown,
): Promise<number> {
	const table = context.model.name
	const options = readOptions(input, ['where'], 'count')
	const conditions = conditionsOf(context, actionShape(context.model, visible), options['where'])
	if (scope === undefined || conditions === undefined) {
		return 0
	}
	const node = aggregateNode(table, { groupBy: [], count: true, sum: [], min: [], max: [] }, conditions, scope)
	const [row] = await (await run.read()).run<Readonly<Record<string, unknown>>>(node, {
		root: 'SelectQueryNode',
		table,
		joins: {},
		scope,
		subqueries: context.subqueries,
		through: context.through,
	})
	const count = row === undefined ? '0' : row['count']
	return typeof count === 'string' || typeof count === 'number' ? Number(count) : 0
}
