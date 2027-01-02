import { uuidv7 } from '@fabrika/platform'
import { AndNode, BinaryOperationNode, type OperationNode, OperatorNode, ParensNode, type ReturningNode, ValueNode } from 'kysely'
import { admissions } from './admissions'
import {
	accessReach,
	type AccessRelation,
	activeRow,
	conditioned,
	conditionedAny,
	everyPath,
	gateTerms,
	heldThrough,
	holdsBesides,
	isIn,
	knownRelation,
	type LayerRelation,
	type MemberReveals,
	memberTerms,
	namesPrincipal,
	noPath,
	type PathRule,
	pathTerms,
	refScope,
	relationCondition,
	relationGate,
	relationSource,
	type RelationSources,
	relationTerms,
	revealedNodes,
	type SplitReach,
	throughPath,
	viewScope,
} from './authority'
import {
	defineValue,
	freeze,
	hasOwn,
	inSet,
	isArray,
	isSafeInteger,
	type NameSet,
	nameSet,
	namesOf,
	OBJECT_PROTOTYPE,
	ownDescriptor,
	ownEntry,
	ownKeys,
	ownNames,
	ownSymbols,
	parseList,
	prototypeOf,
	setOwn,
} from './builtins'
import {
	type AppGrant,
	type CapabilityAuthority,
	type CapabilityGrant,
	type ContainerGrant,
	describeGrant,
	MAX_WITHIN_VALUES,
	type Ref,
	type RefGrant,
	type RelationHold,
	type Within,
	type WithinGrant,
} from './capability'
import { conditionNode, subquery } from './condition-nodes'
import { type ConditionModel, conditionReach, readPaths, rowSatisfies } from './conditions'
import { type Database, InvocationTransaction, type Session, sessionOf, type SqlDialect } from './database'
import {
	type ComparableColumn,
	comparableColumnOf,
	type Compare,
	type Condition,
	type Contains,
	finishFilter,
	finishSelect,
	isPrimitive,
	type JoinShape,
	type JoinState,
	type NoColumns,
	type Primitive,
	type ScopedSelect,
	type SelectState,
	startSelect,
	type TableShape,
} from './description'
import { CapabilityError, ConflictError, NotFoundError, PolicyError, QueryRefusedError } from './errors'
import { answerFiles, type FileBinding, fileValue, referenceFiles, rowScope, storedRowScope } from './file-columns'
import { fileReference } from './file-references'
import { webhookTables } from './framework-tables'
import type { ForeignKeyPair, GuardContext, RootKind, ViewAccessLink, ViewParentLink } from './guard'
import { fencedTransaction, jobLeases } from './job-leases'
import { jobWakes, leaseProjection } from './job-wakes'
import { jsonInput, type JsonSchema, schemaInput } from './json'
import { linksPredicate, type LinkValue, linkValues } from './links'
import { liveChanges } from './live-changes'
import { memberStates } from './member-changes'
import {
	acknowledgement,
	acknowledgementNode,
	type AggregateColumns,
	aggregateNode,
	allOf,
	anyOf,
	column,
	deleteNode,
	equals,
	everything,
	existsNode,
	inList,
	insertNode,
	locateNode,
	lockNode,
	scopedWhere,
	selectNode,
	updateNode,
	valueList,
	valuesNode,
} from './nodes'
import { notifications } from './notifications'
import { dataAccess } from './orm'
import {
	type Acknowledgement,
	type ActionOf,
	type ChildTableName,
	type Container,
	type ContainerOf,
	delegates,
	type DimensionOf,
	type DimensionTableName,
	includes,
	type InsertValues,
	type JoinableChildren,
	type ListDimensionOf,
	type MemberRevealModel,
	modelOf,
	type MoveAcknowledgement,
	namesAction,
	nodeColumnOf,
	type Operation,
	type ParentOf,
	type PathWriter,
	pathWriters,
	type PolicyRow,
	type ReadReach,
	type RevealModel,
	type SecondaryPath,
	type TableModel,
	type TableModels,
	tableModels,
	type Tables,
	updatableBy,
	updatableByAny,
	updateActions,
	type UpdateValues,
	type VersionArguments,
	visibleFor,
	visibleThrough,
} from './policy'
import { pushSubscriptions } from './push-subscriptions'
import { frameworkSideOf, type ProvisionalBinding, register } from './registry'
import { requestReceipts } from './request-receipts'
import { NO_ROWS, scopeText } from './scope-text'
import { signOutRequests } from './sign-out-requests'
import type { ScopeRows, ScopeTerms, ScopeTest, ScopeUse, SqlMode } from './sql'
import { storedFiles, storedFilesMetadata } from './stored-files'
import { type TablePolicies, tablePolicies } from './tables'
import { answerRows, dayInput, type RowColumns, storedTimestamp, timestampInput } from './temporal'

export interface DataLayerRuntime {
	readonly database: Database
	readonly capabilities: CapabilityAuthority
	/** Whether the request running now may only read (an export's); its every statement then runs `READ ONLY`. */
	readonly readOnly?: () => boolean
	/**
	 * Runs inside the transaction of every change of a job's wakes or lease, after the change: the Cloudflare driver arms
	 * the alarm from `wakes.next(transaction)` there, so the alarm commits with the change. A throw rolls the change back.
	 */
	readonly projectWakes?: (transaction: Session) => Promise<void>
}

/** Empty until the framework connects the layer at boot; every table handle of one `scoped` call shares it. */
export interface Connection {
	runtime: DataLayerRuntime | undefined
}

export interface TableContext {
	readonly model: TableModel
	readonly parent: TableModel | undefined
	/** The table that owns the dimension an insert or a move targets: the container's table, or a child's parent. */
	readonly destination: TableModel | undefined
	readonly shape: TableShape
	readonly joins: Readonly<Record<string, readonly ForeignKeyPair[]>>
	/** The model of each child a select may join, by its table name. */
	readonly children: Readonly<Record<string, TableModel>>
	readonly connection: Connection
	/** Every relation of the layer with its source table: what a relation term of any table reads. */
	readonly relations: RelationSources
	/** Every member reveal of the layer, by the dimension whose grants it reveals to: what a `Within`'s read adds. */
	readonly members: MemberReveals
	/** The tables a scope predicate's subqueries read, each with the column they select: what the guard admits. */
	readonly subqueries: Readonly<Record<string, readonly string[]>>
	/** A child view's parent, which every capability reads the view's rows through; `undefined` for any other table. */
	readonly through: ViewParent | undefined
	/** The path columns whose insert hands out actions, each with the table owning the node it names (`pathWriters`). */
	readonly writers: readonly PathBound[]
}

/** A path column an insert writes under its bound, and the table that owns the dimension it names. */
export interface PathBound extends PathWriter {
	readonly owner: TableModel
}

/** A child view's parent link, with the parent's context: its model without conditions, as only the view's own narrow a read. */
export interface ViewParent extends ViewParentLink {
	readonly context: TableContext
}

/** A child view's access views, as the guard admits them on its statements: its key in each view's row column. */
function viewAccessLinks(model: TableModel, key: string): readonly ViewAccessLink[] {
	const links: ViewAccessLink[] = []
	for (let index = 0; index < model.access.length; index++) {
		const access = model.access[index]
		if (access !== undefined) links[links.length] = freeze({ key, view: access.view, row: access.row })
	}
	return freeze(links)
}

/** The dialect of the database the layer is bound to: what a read answers and a write binds depends on it. */
export function dialectOf(context: TableContext): SqlDialect {
	return runtimeOf(context.connection).database.dialect
}

/** The columns of `model`'s own rows that a read answers in a form of its own (`answerRows`). */
export function rowColumnsOf(model: TableModel): RowColumns {
	return { days: model.dates, timestamps: model.timestamps, booleans: model.booleans, json: model.json, jsonSchemas: model.jsonSchemas }
}

/** A timestamp's bound value on SQLite: its stored UTC text. Postgres takes a `Date` or ISO text as it is. */
function boundTimestamp(model: TableModel, column: string, value: Primitive): Primitive {
	if (typeof value !== 'string' && !(value instanceof Date)) {
		throw new QueryRefusedError('invalid_value', `${model.name}.${column} takes a Date or ISO 8601 text with Z or an offset`)
	}
	return storedTimestamp(value, `${model.name}.${column}`)
}

/** The values a write binds: on SQLite each timestamp as its stored UTC text, so text order is time order. */
export function boundValues(context: TableContext, values: ReadonlyMap<string, Primitive | null>): ReadonlyMap<string, Primitive | null> {
	const model = context.model
	if (dialectOf(context) === 'postgres' || ownKeys(model.timestamps).length === 0) {
		return values
	}
	const bound = new Map<string, Primitive | null>()
	for (const [name, value] of values) {
		bound.set(name, value === null || !inSet(model.timestamps, name) ? value : boundTimestamp(model, name, value))
	}
	return bound
}

/** A term's values as they are bound: on SQLite, one over a timestamp of `model` compares stored UTC text. */
function boundTerm(model: TableModel, term: Compare | Contains): Compare | Contains {
	const value = term.kind === 'compare' ? term.value : null
	if (term.kind !== 'compare' || value === null || !inSet(model.timestamps, term.column)) {
		return term
	}
	const bind = (item: Primitive): Primitive => boundTimestamp(model, term.column, item)
	return { ...term, value: isList(value) ? value.map(bind) : bind(value) }
}

function isList(value: Primitive | readonly Primitive[]): value is readonly Primitive[] {
	return isArray(value)
}

/** A list's terms over `model`'s columns, as `boundTerm` binds each. */
export function boundTerms(context: TableContext, model: TableModel, terms: readonly (Compare | Contains)[]): readonly (Compare | Contains)[] {
	if (dialectOf(context) === 'postgres' || ownKeys(model.timestamps).length === 0) {
		return terms
	}
	return terms.map((term) => boundTerm(model, term))
}

/** A description's conditions over `model`'s columns, an OR group's terms included, as `boundTerm` binds each. */
function boundConditions(context: TableContext, model: TableModel, conditions: readonly Condition[]): readonly Condition[] {
	if (dialectOf(context) === 'postgres' || ownKeys(model.timestamps).length === 0) {
		return conditions
	}
	return conditions.map((condition) =>
		condition.kind === 'any' ? { ...condition, conditions: condition.conditions.map((term) => boundTerm(model, term)) } : boundTerm(model, condition)
	)
}

/** A select's conditions, its joined children's included, as they are bound. */
function boundState(context: TableContext, state: SelectState): SelectState {
	if (dialectOf(context) === 'postgres') {
		return state
	}
	const joins = state.joins.map((join) => {
		const child = ownEntry(context.children, join.join.shape.table)
		return child === undefined ? join : { ...join, select: { ...join.select, conditions: boundConditions(context, child, join.select.conditions) } }
	})
	return { ...state, conditions: boundConditions(context, context.model, state.conditions), joins }
}

export function runtimeOf(connection: Connection): DataLayerRuntime {
	const runtime = connection.runtime
	if (runtime === undefined) {
		throw new CapabilityError(
			'layer_unbound',
			'the data layer is not connected: the framework connects it at boot, so a store runs inside a handler, never while a module loads',
		)
	}
	return runtime
}

export interface DimensionScopeModel {
	readonly dimension: string
	readonly key: string
	readonly container: Container | undefined
}

export function dimensionScope(model: TableModel): DimensionScopeModel {
	if (model.scope.mode !== 'dimension') {
		throw new CapabilityError('table_kind', `${model.name} is not a dimension table`)
	}
	return model.scope
}

export function childScope(context: TableContext): { readonly key: string; readonly column: string; readonly parent: DimensionScopeModel } {
	const scope = context.model.scope
	if (scope.mode !== 'child' || context.parent === undefined) {
		throw new CapabilityError('table_kind', `${context.model.name} is not a child table`)
	}
	return { key: scope.key, column: scope.column, parent: dimensionScope(context.parent) }
}

/** The dimension that lists and inserts are scoped by: the container, or for a top-level table its own. */
export function listDimension(scope: DimensionScopeModel): string {
	return scope.container?.dimension ?? scope.dimension
}

/** The actions that allow `operation` on the table, any one of them; throws when its policy declares none. */
export function requiredActions(context: TableContext, operation: Operation): readonly string[] {
	const actions = context.model.actions[operation]
	if (actions.length === 0) {
		throw new CapabilityError('undeclared_operation', `${context.model.name} allows no ${operation}; its policy declares no ${operation} action`)
	}
	return actions
}

/** Refuses a capability whose action is not one of `operation`'s actions on the table. */
export function checkAction(context: TableContext, operation: Operation, action: string): void {
	const actions = requiredActions(context, operation)
	if (!includes(actions, action)) {
		throw new CapabilityError('wrong_action', `${operation} on ${context.model.name} requires ${actions.join(' or ')}; the capability holds ${action}`)
	}
}

function checkGrant(context: TableContext, grant: RefGrant | WithinGrant, dimension: string, operation: Operation): void {
	requiredActions(context, operation)
	if (grant.dimension !== dimension) {
		throw new CapabilityError(
			'wrong_capability',
			`${operation} on ${context.model.name} needs a ${grant.kind} of ${dimension}, got a ${grant.kind} of ${grant.dimension}`,
		)
	}
	checkAction(context, operation, grant.action)
}

function refGrant(context: TableContext, capability: unknown, dimension: string, operation: Operation): RefGrant {
	const grant = runtimeOf(context.connection).capabilities.resolve(capability)
	if (grant.kind !== 'ref') {
		throw new CapabilityError('wrong_capability', `${operation} on ${context.model.name} needs a Ref of ${dimension}, got ${describeGrant(grant)}`)
	}
	checkGrant(context, grant, dimension, operation)
	return grant
}

function withinGrant(context: TableContext, capability: unknown, dimension: string, operation: Operation): WithinGrant {
	const grant = runtimeOf(context.connection).capabilities.resolve(capability)
	if (grant.kind !== 'within') {
		throw new CapabilityError('wrong_capability', `${operation} on ${context.model.name} needs a Within of ${dimension}, got ${describeGrant(grant)}`)
	}
	checkGrant(context, grant, dimension, operation)
	return grant
}

/**
 * The links that lie above the `Within`'s own dimension: the only columns a container grant may filter on. A dimension
 * table's own dimension counts, so its containers lie above a `Within` of it.
 */
function linksAbove(model: TableModel, dimension: string): readonly Container[] {
	const links = model.scope.mode === 'dimension' ? selfLinks(model) : model.chain
	for (let index = 0; index < links.length; index++) {
		if (links[index]?.dimension === dimension) {
			const above: Container[] = []
			for (let position = index + 1; position < links.length; position++) {
				const link = links[position]
				if (link !== undefined) {
					above[above.length] = link
				}
			}
			return above
		}
	}
	return []
}

/**
 * The links of a row that lie inside the `Within`'s own dimension: the object itself for a dimension table, and the
 * chain links nearer than `dimension`. A grant on one of them admits the row as a single-object read admits it.
 */
function linksBelow(model: TableModel, dimension: string): readonly Container[] {
	const links = model.scope.mode === 'dimension' ? selfLinks(model) : model.chain
	const below: Container[] = []
	for (let index = 0; index < links.length; index++) {
		const link = links[index]
		if (link === undefined || link.dimension === dimension) {
			return below
		}
		below[below.length] = link
	}
	return []
}

/**
 * One `<column> in (values)` per contained grant on a link of the row inside the `Within`'s dimension. A grant on a
 * dimension the table carries no link of admits none of its rows; one on the `Within`'s dimension or above it is refused.
 */
function containedTests(model: TableModel, grant: WithinGrant): { readonly column: string; readonly values: readonly string[] }[] {
	const below = linksBelow(model, grant.dimension)
	const above = linksAbove(model, grant.dimension)
	const tests: { readonly column: string; readonly values: readonly string[] }[] = []
	for (let index = 0; index < grant.contained.length; index++) {
		const contained = grant.contained[index]
		if (contained === undefined) {
			continue
		}
		if (contained.dimension === grant.dimension || linkOf(above, contained.dimension) !== undefined) {
			throw new CapabilityError(
				'unenforceable',
				`the Within of ${grant.dimension} carries a grant on ${contained.dimension}, which does not lie inside ${grant.dimension} in ${model.name}`,
			)
		}
		const link = linkOf(below, contained.dimension)
		if (link !== undefined && contained.values.length > 0) {
			tests[tests.length] = { column: link.column, values: contained.values }
		}
	}
	return tests
}

/** The link of `dimension` among `links`, by an index loop: no array method an application could replace. */
function linkOf(links: readonly Container[], dimension: string): Container | undefined {
	for (let index = 0; index < links.length; index++) {
		const link = links[index]
		if (link !== undefined && link.dimension === dimension) {
			return link
		}
	}
	return undefined
}

/** Every scope value a `Within` carries: its own, its containers' and its contained dimensions'. */
function withinCount(grant: WithinGrant): number {
	if (grant.values === 'all') {
		return 0
	}
	let count = grant.values.length
	for (let index = 0; index < grant.containers.length; index++) {
		count += grant.containers[index]?.values.length ?? 0
	}
	for (let index = 0; index < grant.contained.length; index++) {
		count += grant.contained[index]?.values.length ?? 0
	}
	for (let index = 0; index < grant.revealing.length; index++) {
		count += grant.revealing[index]?.values.length ?? 0
	}
	return count
}

/**
 * `column in (values) or <container column> in (container values) …`, one disjunct per container dimension, so
 * the statement itself judges each row by the chain it carries now. Undefined for an empty `Within`: the caller
 * answers `[]` without a query.
 */
function withinPredicate(
	context: TableContext,
	column: string,
	grant: WithinGrant,
	operation: Operation,
	now: Date = new Date(),
): OperationNode | undefined {
	const model = context.model
	if (grant.values === 'all') {
		return conditioned(model, grant.action, 'all', now)
	}
	const above = linksAbove(model, grant.dimension)
	const predicates: OperationNode[] = []
	const count = withinCount(grant)
	if (grant.values.length > 0) {
		predicates[predicates.length] = inList(model.name, column, grant.values)
	}
	for (let index = 0; index < grant.containers.length; index++) {
		const container = grant.containers[index]
		if (container === undefined) {
			continue
		}
		const link = linkOf(above, container.dimension)
		if (link === undefined) {
			throw new CapabilityError(
				'unenforceable',
				`the Within of ${grant.dimension} reaches through ${container.dimension}, which ${model.name} carries no column for above ${grant.dimension}; the layer cannot enforce it`,
			)
		}
		if (container.values.length > 0) {
			predicates[predicates.length] = inList(model.name, link.column, container.values)
		}
	}
	const contained = containedTests(model, grant)
	for (let index = 0; index < contained.length; index++) {
		const test = contained[index]
		if (test !== undefined) {
			predicates[predicates.length] = inList(model.name, test.column, test.values)
		}
	}
	if (count > MAX_WITHIN_VALUES) {
		throw new CapabilityError('within_size', `a Within carries at most ${MAX_WITHIN_VALUES} scope values; this one carries ${count}`)
	}
	addRelationTerms(context, grant, operation === 'read', predicates, now)
	if (operation === 'read') addMemberTerms(context, grant, predicates, now)
	return predicates.length === 0 ? undefined : conditioned(model, grant.action, anyOf(predicates), now)
}

/** A `Within`'s read also reaches the rows under a node its member reveals hold the action at; no write does. */
function addMemberTerms(context: TableContext, grant: WithinGrant, predicates: OperationNode[], now: Date): void {
	const terms = memberTerms(context.members, context.model, grant, now)
	for (let index = 0; index < terms.length; index++) {
		const term = terms[index]
		if (term !== undefined) predicates[predicates.length] = term
	}
}

/** The relation terms of a `Within`'s relations; a relation whose dimension this table lies at no node of reaches none of its rows. */
function addRelationTerms(context: TableContext, grant: WithinGrant, reads: boolean, predicates: OperationNode[], now: Date): void {
	for (let index = 0; index < grant.relations.length; index++) {
		const hold = grant.relations[index]
		if (hold === undefined) continue
		const terms = relationTerms(
			context.relations,
			context.model,
			hold,
			grant.principal,
			grant.action,
			now,
			reads ? everyPath : noPath,
		)
		for (let position = 0; position < terms.length; position++) {
			const term = terms[position]
			if (term !== undefined) predicates[predicates.length] = term
		}
	}
}

/**
 * The rows a `Within` of a dimension outside the chain reads through `paths`, the ones that reach it: per path
 * `T.<column> in (values)` at the path's own dimension or `T.<column> in (select D.<key> from D where D.<link> in
 * (values))` above it, the same for each container, then the relations' terms. A grant on a dimension inside the
 * Within's lies at no node the column holds, so it reaches no row here.
 */
function secondaryPredicate(context: TableContext, paths: readonly SecondaryPath[], grant: WithinGrant, now: Date): OperationNode | undefined {
	const model = context.model
	if (grant.values === 'all') {
		return conditioned(model, grant.action, 'all', now)
	}
	if (withinCount(grant) > MAX_WITHIN_VALUES) {
		throw new CapabilityError('within_size', `a Within carries at most ${MAX_WITHIN_VALUES} scope values; this one carries ${withinCount(grant)}`)
	}
	const predicates: OperationNode[] = []
	for (let index = 0; index < paths.length; index++) {
		const path = paths[index]
		if (path === undefined) continue
		if (grant.values.length > 0) {
			const own = throughPath(model.name, path, grant.dimension, valueList(grant.values))
			if (own !== undefined) predicates[predicates.length] = own
		}
		for (let position = 0; position < grant.containers.length; position++) {
			const container = grant.containers[position]
			if (container === undefined || container.values.length === 0) continue
			const above = throughPath(model.name, path, container.dimension, valueList(container.values))
			if (above === undefined) {
				throw new CapabilityError(
					'unenforceable',
					`the Within of ${grant.dimension} reaches through ${container.dimension}, which ${path.table} carries no column for; the layer cannot enforce it`,
				)
			}
			predicates[predicates.length] = above
		}
	}
	addRelationTerms(context, grant, true, predicates, now)
	addMemberTerms(context, grant, predicates, now)
	return predicates.length === 0 ? undefined : conditioned(model, grant.action, anyOf(predicates), now)
}

/** The object a Ref of the model's own dimension names, with every link of its chain. */
export function selfLinks(model: TableModel): readonly Container[] {
	const scope = dimensionScope(model)
	const links: Container[] = [{ dimension: scope.dimension, column: scope.key }]
	for (let index = 0; index < model.chain.length; index++) {
		const link = model.chain[index]
		if (link !== undefined) {
			links[links.length] = link
		}
	}
	return links
}

/** This object, over the whole chain the Ref carries; through the secondary paths `paths` admits, by default its action's. */
export function objectPredicate(context: TableContext, capability: unknown, operation: Operation, paths?: PathRule): OperationNode {
	const scope = dimensionScope(context.model)
	const grant = refGrant(context, capability, scope.dimension, operation)
	return refScope(context, context.model, selfLinks(context.model), grant, new Date(), undefined, paths ?? heldThrough(grant.action))
}

/** Rows of a dimension table within the scope values of its list dimension. */
export function dimensionListPredicate(context: TableContext, capability: unknown, operation: Operation): OperationNode | undefined {
	const scope = dimensionScope(context.model)
	const grant = withinGrant(context, capability, listDimension(scope), operation)
	return withinPredicate(context, scope.container?.column ?? scope.key, grant, operation)
}

/**
 * Rows of a child table that belong to the parent object the Ref names, over the whole chain; with `key`, the one row
 * of them it keys. The key's equality joins the chain's, so the action's condition narrows both.
 */
export function parentPredicate(context: TableContext, grant: RefGrant, key?: string, now: Date = new Date()): OperationNode {
	const row = key === undefined ? undefined : equals(context.model.name, childScope(context).key, key)
	const through = context.through
	if (through !== undefined) {
		const parent = through.context
		const narrowed = viewNarrowed(context.model, grant.relations, grant.action)
		const reached = narrowed.length === 0
			? refScope(parent, parent.model, linksFrom(parent.model, grant), grant, now)
			: splitRefReach(context.model, parent, grant, narrowed, now)
		return viewScope(context.model, through, grant.action, reached, now, row)
	}
	return refScope(context, context.model, context.model.chain, grant, now, row)
}

/**
 * Every row a `Ref` reads of the table: the object it names, the rows below it, or a contained table's. What
 * `ctx.db.target` lists by and `ctx.sql.scope` renders.
 */
export function refRows(context: TableContext, grant: RefGrant, now: Date = new Date()): OperationNode {
	return context.through === undefined
		? refScope(context, context.model, linksFrom(context.model, grant), grant, now)
		: parentPredicate(context, grant, undefined, now)
}

/** The links of `model`'s chain from the dimension the `Ref` names upwards. */
function linksFrom(model: TableModel, grant: RefGrant): readonly Container[] {
	const links = model.scope.mode === 'dimension' ? selfLinks(model) : model.chain
	const reached: Container[] = []
	for (let index = 0; index < links.length; index++) {
		const link = links[index]
		if (link !== undefined && (reached.length > 0 || link.dimension === grant.dimension)) reached[reached.length] = link
	}
	if (reached.length === 0) {
		throw new CapabilityError(
			'out_of_reach',
			`a Ref of ${grant.dimension} does not reach ${model.name}: its containment chain does not hold ${grant.dimension}`,
		)
	}
	return reached
}

/** Of `holds`, the relations a child view's `relationWhen` narrows for `action`: each reads the parent through a part of its own. */
function viewNarrowed(view: TableModel, holds: readonly RelationHold[], action: string): readonly string[] {
	const narrowed: string[] = []
	for (let index = 0; index < holds.length; index++) {
		const relation = holds[index]?.relation ?? ''
		if (relationCondition(view, relation, action) !== undefined && !includes(narrowed, relation)) narrowed[narrowed.length] = relation
	}
	return narrowed
}

/**
 * A Ref's reach of a view's parent, split by the relations the view narrows: the chain with the terms of its other
 * relations, member reveals and paths, and the chain with each narrowed relation's own terms. A part that reaches no
 * parent row adds nothing; none left is unenforceable, never unconditioned.
 */
function splitRefReach(view: TableModel, parent: TableContext, grant: RefGrant, narrowed: readonly string[], now: Date): SplitReach {
	const model = parent.model
	const chain = linksPredicate(model.name, linkValues(model.name, linksFrom(model, grant), grant))
	const paths = heldThrough(grant.action)
	const others = holdsBesides(grant.relations, narrowed)
	const rest: RefGrant = { ...grant, relations: others }
	const restTerms = others.length === 0 && rest.revealing.length === 0 && rest.paths.length === 0 ? [] : gateTerms(parent, model, rest, now, paths)
	const relations: { reached: OperationNode; condition: ConditionModel }[] = []
	for (let index = 0; index < grant.relations.length; index++) {
		const hold = grant.relations[index]
		const condition = hold === undefined || !includes(narrowed, hold.relation) ? undefined : relationCondition(view, hold.relation, grant.action)
		const terms = hold === undefined || condition === undefined
			? []
			: relationTerms(parent.relations, model, hold, grant.principal, grant.action, now, paths)
		if (condition !== undefined && terms.length > 0) relations[relations.length] = { reached: allOf([chain, anyOf(terms)]), condition }
	}
	if (restTerms.length === 0 && relations.length === 0) {
		throw new CapabilityError(
			'unenforceable',
			`the Ref of ${grant.dimension} is held through relations, member reveals or secondary paths, none of which reaches a row of ${model.name} for ${grant.action}`,
		)
	}
	return { rest: restTerms.length === 0 ? undefined : allOf([chain, anyOf(restTerms)]), relations }
}

/**
 * A child view's rows a `Within` reaches: those whose parent row `reach` admits over the parent's context; for `all`,
 * those whose parent row exists. A relation the view narrows (`relationWhen`) reaches the parent through a part of its
 * own, ANDed with the view's condition. The view's own access views list rows beside them. Undefined where nothing is
 * reached: the empty `Within`.
 */
function throughParent(
	context: TableContext,
	through: ViewParent,
	grant: WithinGrant,
	reach: (parent: TableContext, grant: WithinGrant, now: Date) => OperationNode | undefined,
	now: Date = new Date(),
): OperationNode | undefined {
	if (grant.values === 'all') {
		return viewScope(context.model, through, grant.action, 'all', now)
	}
	const own: OperationNode[] = []
	for (let index = 0; index < grant.relations.length; index++) {
		const hold = grant.relations[index]
		const terms = hold === undefined ? [] : accessReach(context.model, hold, grant.principal, grant.action, now)
		for (let position = 0; position < terms.length; position++) {
			const term = terms[position]
			if (term !== undefined) own[own.length] = term
		}
	}
	const narrowed = viewNarrowed(context.model, grant.relations, grant.action)
	if (narrowed.length === 0) {
		const reached = reach(through.context, grant, now)
		return reached === undefined && own.length === 0 ? undefined : viewScope(context.model, through, grant.action, reached, now, undefined, own)
	}
	const rest = reach(through.context, { ...grant, relations: holdsBesides(grant.relations, narrowed) }, now)
	const relations: { reached: OperationNode; condition: ConditionModel }[] = []
	for (let index = 0; index < grant.relations.length; index++) {
		const hold = grant.relations[index]
		const condition = hold === undefined || !includes(narrowed, hold.relation)
			? undefined
			: relationCondition(context.model, hold.relation, grant.action)
		const alone: WithinGrant | undefined = hold === undefined
			? undefined
			: { ...grant, values: [], containers: [], contained: [], revealing: [], relations: [hold] }
		const reached = condition === undefined || alone === undefined ? undefined : reach(through.context, alone, now)
		if (condition !== undefined && reached !== undefined) relations[relations.length] = { reached, condition }
	}
	if (rest === undefined && relations.length === 0 && own.length === 0) {
		return undefined
	}
	return viewScope(context.model, through, grant.action, { rest, relations }, now, undefined, own)
}

export function childListPredicate(context: TableContext, capability: unknown, operation: Operation): OperationNode | undefined {
	const scope = childScope(context)
	const grant = runtimeOf(context.connection).capabilities.resolve(capability)
	if (grant.kind === 'ref') {
		checkGrant(context, grant, scope.parent.dimension, operation)
		return parentPredicate(context, grant)
	}
	if (grant.kind === 'app' || grant.kind === 'row') {
		throw new CapabilityError('wrong_capability', `a list of ${context.model.name} by its parent needs a Ref or a Within, got ${describeGrant(grant)}`)
	}
	checkGrant(context, grant, listDimension(scope.parent), operation)
	if (context.through !== undefined) {
		const column = scope.parent.container?.column ?? scope.parent.key
		return throughParent(context, context.through, grant, (parent, part, now) => withinPredicate(parent, column, part, operation, now))
	}
	return withinPredicate(context, scope.parent.container?.column ?? scope.column, grant, operation)
}

/**
 * Whether a `Within` of `dimension` lists the table: a dimension table its own dimension's, then through its containment
 * chain or a secondary path; a child view through its parent's.
 */
export function reachedBy(context: TableContext, dimension: string): boolean {
	const model = context.through?.context.model ?? context.model
	return nodeColumnOf(model, dimension) !== undefined || secondaryPathsOf(model, dimension).length > 0
}

/** The secondary read paths of `model` that reach `dimension`, a dimension outside its chain: at their node or above it. */
export function secondaryPathsOf(model: TableModel, dimension: string): readonly SecondaryPath[] {
	const paths: SecondaryPath[] = []
	for (let index = 0; index < model.readThrough.length; index++) {
		const path = model.readThrough[index]
		if (path !== undefined && (path.dimension === dimension || linkOf(path.chain, dimension) !== undefined)) {
			paths[paths.length] = path
		}
	}
	return paths
}

/**
 * Rows of a table a `Within` of any dimension of its chain lists, by the table's read action: tasks under a `Within` of
 * `org` through their stamped `org_id`, as under one of `project` through `project_id`; a `Within` of a dimension the
 * table reaches through a secondary path, through that path's column.
 */
export function reachPredicate(context: TableContext, capability: unknown, now: Date = new Date()): OperationNode | undefined {
	const grant = runtimeOf(context.connection).capabilities.resolve(capability)
	const table = context.model.name
	if (grant.kind !== 'within') {
		throw new CapabilityError('wrong_capability', `a list of ${table} needs a Within, got ${describeGrant(grant)}`)
	}
	checkAction(context, 'read', grant.action)
	if (!reachedBy(context, grant.dimension)) {
		throw new CapabilityError(
			'out_of_reach',
			`a Within of ${grant.dimension} does not reach ${table}: neither its containment chain nor a secondary path holds ${grant.dimension}`,
		)
	}
	if (context.through !== undefined) {
		return throughParent(context, context.through, grant, withinReach, now)
	}
	return withinReach(context, grant, now)
}

/** A `Within`'s read of a table it reaches: through the column that places a row in its dimension, or its secondary paths. */
function withinReach(context: TableContext, grant: WithinGrant, now: Date): OperationNode | undefined {
	const column = nodeColumnOf(context.model, grant.dimension)
	if (column !== undefined) {
		return withinPredicate(context, column, grant, 'read', now)
	}
	return secondaryPredicate(context, secondaryPathsOf(context.model, grant.dimension), grant, now)
}

/**
 * A fragment its author marks as an UPDATE or DELETE target: the capability's action is that operation's, and an
 * application table is written by an `app` capability only, a dimension or child table never by one. An UPDATE may
 * instead hold a column's own write action; which columns the statement sets is the author's and the approver's to
 * keep to that action's (`updatableBy`), as the statement is not read for it.
 */
function checkWriteTarget(context: TableContext, grant: CapabilityGrant, use: 'update' | 'delete'): void {
	const model = context.model
	const statement = `${use === 'update' ? 'UPDATE' : 'DELETE'} of ${model.name}`
	if (grant.kind === 'app' && model.scope.mode !== 'app') {
		throw new CapabilityError('table_kind', `an app capability writes application tables only: ${statement} needs a Ref or a Within`)
	}
	if (grant.kind !== 'app' && model.scope.mode === 'app') {
		throw new CapabilityError('table_kind', `a scoped site writes no application table: ${statement} needs the capability of an app endpoint`)
	}
	const actions = model.actions[use]
	const held = grantActions(grant)
	if (admitted(held, actions).length > 0) {
		return
	}
	const columnWrites: string[] = []
	const updates = use === 'update' ? updateActions(model) : []
	for (let index = 0; index < updates.length; index++) {
		const write = updates[index]
		if (write !== undefined && !includes(actions, write)) columnWrites[columnWrites.length] = write
	}
	if (actions.length === 0 && columnWrites.length === 0) {
		throw new CapabilityError('undeclared_operation', `${statement}: its policy declares no ${use} action`)
	}
	if (admitted(held, columnWrites).length === 0) {
		const needs = actions.length === 0 ? [] : [`its ${use} action ${actions.join(' or ')}`]
		if (columnWrites.length > 0) needs[needs.length] = `a column's own write action (${columnWrites.join(', ')})`
		throw new CapabilityError('wrong_action', `${statement} needs ${needs.join(' or ')}; the capability holds ${held.join(', ')}`)
	}
}

/** The actions a grant holds: an `app` grant's (several for an `anyOf` endpoint), or any other grant's one. */
export function grantActions(grant: CapabilityGrant): readonly string[] {
	return grant.kind === 'app' ? grant.actions : [grant.action]
}

/** The actions of `held` that `allowed` lists: those that allow an operation, as any one of them does. */
function admitted(held: readonly string[], allowed: readonly string[]): string[] {
	const found: string[] = []
	for (let index = 0; index < held.length; index++) {
		const action = held[index]
		if (action !== undefined && includes(allowed, action)) {
			found[found.length] = action
		}
	}
	return found
}

/** `readRows` as text, built anew for each statement: the clock its conditions and relations are judged by is the statement's. */
function scopeRows(context: TableContext, capability: unknown): ScopeRows {
	const model = context.model
	return freeze({
		rows: (alias: string, now: Date) => {
			const predicate = readRows(context, capability, now)
			return predicate === undefined
				? NO_ROWS
				: scopeText(runtimeOf(context.connection).database, predicate, alias, keyOf(model), guard(context, 'SelectQueryNode', predicate))
		},
	})
}

/** The first of `actions` the table narrows with a `when`, which no column test of a fragment says. */
function heldCondition(model: TableModel, actions: readonly string[]): string | undefined {
	for (let index = 0; index < actions.length; index++) {
		const action = actions[index]
		if (action !== undefined && hasOwn(model.when, action)) {
			return action
		}
	}
	return undefined
}

/**
 * Every row `capability` reads of the table, as `ctx.db` lists it: through `within`, `target` or `app`, by the kind of the
 * capability. `undefined` is no row, an empty `Within`'s. `ctx.sql.scope` renders this where column tests do not say it.
 */
function readRows(context: TableContext, capability: unknown, now: Date): OperationNode | undefined {
	const grant = runtimeOf(context.connection).capabilities.resolve(capability)
	const model = context.model
	if (grant.kind === 'app') {
		return (model.scope.mode === 'app' ? appListRead(context, capability, now) : appRecordRead(context, capability, 'rows', now)).predicate
	}
	if (model.scope.mode === 'app') {
		return scopedApplicationRead(context, capability, 'all', now)
	}
	if (grant.kind === 'within') {
		return reachPredicate(context, capability, now)
	}
	if (grant.kind !== 'ref') {
		throw new CapabilityError('wrong_capability', `a read of ${model.name} needs a Ref, a Within or an app capability, got ${describeGrant(grant)}`)
	}
	if (!namesAction(model, grant.action)) {
		throw new CapabilityError('wrong_action', `${model.name} does not name the action ${grant.action}: a Ref reads it with an action it names`)
	}
	return refRows(context, grant, now)
}

/** Whether `grant` reaches rows of the table by more than its columns' values: a relation, a member reveal, a path, a parent row. */
function reachesBeyondColumns(context: TableContext, grant: RefGrant | WithinGrant): boolean {
	if (grant.relations.length > 0 || context.through !== undefined) return true
	if (grant.kind === 'ref') return grant.revealing.length > 0 || grant.paths.length > 0
	return nodeColumnOf(context.model, grant.dimension) === undefined && secondaryPathsOf(context.model, grant.dimension).length > 0
}

/**
 * What `ctx.sql.scope` renders: the rows the handles of `capability` match in the table for `use`. Column tests where
 * they say it all: a `Ref` matches its object's column and every link of the chain it carries; a `Within` matches like
 * `ctx.db.within` (its values, each container grant on its own column, or every row for `all`); an `app` capability, and
 * a scoped read of an application table, every row. A read held through a relation, a member reveal, a secondary path, a
 * view's parent or a `when` is `readRows`, the predicate `ctx.db` lists by, on a site that declares `sql: 'read'`. A
 * site that writes is refused one: it never names a table that hands out access (ADR-0073), and `use` is its author's
 * word. Only a `Within`'s member reveals are left out there without a refusal, so it reads fewer rows, never more.
 *
 * A fragment that reads needs an action the handles read the table with: any action it names for a `Ref`, its read
 * action for a `Within`, an action `ctx.db.app` lists it for with an `app` capability, and its read action for a scoped
 * site's read of an application table. A fragment its author marks `use: 'update'` or `'delete'` needs that operation's
 * own action, and an `app` capability writes application tables only.
 */
export function scopeTerms(context: TableContext, capability: unknown, use: ScopeUse, mode: SqlMode): ScopeTerms | ScopeRows {
	const grant = runtimeOf(context.connection).capabilities.resolve(capability)
	const model = context.model
	if (grant.kind === 'row') {
		throw new CapabilityError('wrong_capability', `ctx.sql.scope takes a Ref, a Within or an app capability, got ${describeGrant(grant)}`)
	}
	if (use !== 'read') {
		checkWriteTarget(context, grant, use)
	}
	// An `'any'` read is unconditioned: a `when` keyed by the action narrows only its writes.
	const readsEvery = grant.kind === 'app' && use === 'read' && readsAny(context, grant)
	const conditionedBy = readsEvery ? undefined : heldCondition(model, grantActions(grant))
	const beyond = grant.kind !== 'app' && reachesBeyondColumns(context, grant)
	const revealed = grant.kind === 'within' && grant.revealing.length > 0
	if (use === 'read' && mode === 'read' && (beyond || revealed || conditionedBy !== undefined)) {
		return scopeRows(context, capability)
	}
	if (beyond || conditionedBy !== undefined) {
		throw new CapabilityError(
			'unenforceable',
			`ctx.sql.scope renders a relation, a member reveal, a secondary path, a view's parent or a condition only for a read on a site that declares sql: 'read', and ${
				conditionedBy ?? grantActions(grant).join(', ')
			} reaches ${model.name} through one: use ctx.db`,
		)
	}
	if (grant.kind === 'app') {
		if (use === 'read' && !readsEvery) {
			// The action is held as a global grant, so its scope is every row of a table it reads, as `ctx.db.app` lists it.
			if (model.scope.mode === 'app') appGrant(context, capability, 'read')
			else checkAppReach(context, grant)
		}
		return 'all'
	}
	if (model.scope.mode === 'app') {
		scopedApplicationRead(context, capability)
		return 'all'
	}
	if (grant.kind === 'ref') {
		const reached = linksFrom(model, grant)
		if (use === 'read' && !namesAction(model, grant.action)) {
			throw new CapabilityError('wrong_action', `${model.name} does not name the action ${grant.action}: a Ref reads it with an action it names`)
		}
		const values = linkValues(model.name, reached, grant)
		const tests: ScopeTest[] = []
		for (let index = 0; index < values.length; index++) {
			const entry = values[index]
			if (entry !== undefined) {
				tests[tests.length] = { column: entry.link.column, value: entry.value }
			}
		}
		return [tests]
	}
	const column = nodeColumnOf(model, grant.dimension)
	if (column === undefined) {
		throw new CapabilityError(
			'out_of_reach',
			`a Within of ${grant.dimension} does not reach ${model.name}: its containment chain does not hold ${grant.dimension}`,
		)
	}
	if (use === 'read' && !includes(model.actions.read, grant.action)) {
		throw new CapabilityError(
			'wrong_action',
			`a Within of ${grant.action} does not read ${model.name}: it reads with its read action ${model.actions.read.join(' or ')}`,
		)
	}
	if (grant.values === 'all') {
		return 'all'
	}
	const above = linksAbove(model, grant.dimension)
	const groups: ScopeTest[][] = []
	const count = withinCount(grant)
	if (grant.values.length > 0) {
		groups[groups.length] = [{ column, value: grant.values }]
	}
	for (let index = 0; index < grant.containers.length; index++) {
		const container = grant.containers[index]
		if (container === undefined) {
			continue
		}
		const link = linkOf(above, container.dimension)
		if (link === undefined) {
			throw new CapabilityError(
				'unenforceable',
				`the Within of ${grant.dimension} reaches through ${container.dimension}, which ${model.name} carries no column for above ${grant.dimension}; the layer cannot enforce it`,
			)
		}
		if (container.values.length > 0) {
			groups[groups.length] = [{ column: link.column, value: container.values }]
		}
	}
	const contained = containedTests(model, grant)
	for (let index = 0; index < contained.length; index++) {
		const test = contained[index]
		if (test !== undefined) {
			groups[groups.length] = [{ column: test.column, value: test.values }]
		}
	}
	if (count > MAX_WITHIN_VALUES) {
		throw new CapabilityError('within_size', `a Within carries at most ${MAX_WITHIN_VALUES} scope values; this one carries ${count}`)
	}
	return groups
}

/**
 * A `Ref` of `dimension` whose action updates columns of the table: its update action, or a column's own write action.
 * Which columns it updates follows from the action (`updatableBy`).
 */
export function updatingRef(context: TableContext, capability: unknown, dimension: string): RefGrant {
	const grant = runtimeOf(context.connection).capabilities.resolve(capability)
	const table = context.model.name
	if (grant.kind !== 'ref') {
		throw new CapabilityError('wrong_capability', `update on ${table} needs a Ref of ${dimension}, got ${describeGrant(grant)}`)
	}
	if (grant.dimension !== dimension) {
		throw new CapabilityError('wrong_capability', `update on ${table} needs a ref of ${dimension}, got a ref of ${grant.dimension}`)
	}
	const actions = updateActions(context.model)
	if (actions.length === 0) {
		throw new CapabilityError('undeclared_operation', `${table} allows no update; its policy declares no update action`)
	}
	for (let index = 0; index < actions.length; index++) {
		if (actions[index] === grant.action) {
			return grant
		}
	}
	throw new CapabilityError('wrong_action', `update on ${table} requires ${actions.join(' or ')}; the capability holds ${grant.action}`)
}

/**
 * What an `app` capability reaches of a dimension or child table: its rows (`list`, a scope fragment) with the read
 * action or an action of `appRead`; its counts (`count`, `aggregate`) with those or an action of `appCount`.
 */
export type AppReach = 'rows' | 'counts'

/**
 * The actions of an `app` capability that reach `reach` of a dimension or child table, at least one: its read action and
 * its `appRead`, and for `counts` its `appCount` too. Refuses a capability none of whose actions does.
 */
function recordReach(context: TableContext, grant: AppGrant, reach: AppReach): readonly string[] {
	const model = context.model
	const { appRead, appCount } = model.actions
	const read = model.actions.read.join(' or ')
	const reaching = admitted(grant.actions, model.actions.read)
	const reads = admitted(grant.actions, appRead)
	for (let index = 0; index < reads.length; index++) {
		reaching[reaching.length] = reads[index] ?? ''
	}
	const counts = admitted(grant.actions, appCount)
	if (reach === 'counts') {
		for (let index = 0; index < counts.length; index++) {
			reaching[reaching.length] = counts[index] ?? ''
		}
	}
	if (reaching.length > 0) {
		return reaching
	}
	const held = grant.actions.join(', ')
	if (counts.length > 0) {
		throw new CapabilityError(
			'wrong_action',
			`an app capability of ${held} only counts ${model.name} (its appCount): it reads no row, so list, aggregate and a scope fragment need its read action ${read}${
				appRead.length === 0 ? '' : ` or one of its appRead (${appRead.join(', ')})`
			}`,
		)
	}
	throw new CapabilityError(
		'wrong_action',
		`an app capability of ${held} does not reach ${model.name}: ctx.db.app lists it for its read action ${read}${
			appRead.length === 0 ? '' : ` or one of its appRead (${appRead.join(', ')})`
		} only`,
	)
}

/** The actions of an `app` capability the application table names; refuses a capability none of whose actions it names. */
function namedActions(model: TableModel, grant: AppGrant): readonly string[] {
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
			`an app capability of ${grant.actions.join(', ')} does not reach ${model.name}: ${model.name} does not name the action`,
		)
	}
	return named
}

/**
 * Refuses a table the capability does not reach through `ctx.db.app` (`applicationTables` in `orm.ts`): an application
 * table that names none of its actions (which of them allows an operation is `operationActions`), and the rows of a
 * dimension or child table under another action than its read action or one of its `appRead`.
 */
function checkAppReach(context: TableContext, grant: AppGrant): void {
	const model = context.model
	const mode = model.scope.mode
	if (mode === 'app') {
		namedActions(model, grant)
		return
	}
	if (mode !== 'dimension' && mode !== 'child') {
		throw new CapabilityError(
			'table_kind',
			`an app capability does not reach ${model.name}: ctx.db.app lists application, dimension and child tables only`,
		)
	}
	recordReach(context, grant, 'rows')
}

/** What an `app` capability reads of a table: the rows (`predicate`), and the reach whose columns it answers. */
export interface AppRead {
	readonly predicate: OperationNode
	readonly reach: ReadReach
}

/**
 * Every row of a dimension or child table an `app` capability reads through `ctx.db.app`, for its actions that reach
 * `reach` (`recordReach`): each row within the condition of one of them, and the columns they read alone.
 */
export function appRecordRead(context: TableContext, capability: unknown, reach: AppReach, now: Date = new Date()): AppRead {
	const grant = runtimeOf(context.connection).capabilities.resolve(capability)
	const model = context.model
	if (grant.kind !== 'app') {
		throw new CapabilityError(
			'wrong_capability',
			`a read of ${model.name} through ctx.db.app needs the capability of an app endpoint, got ${describeGrant(grant)}`,
		)
	}
	if (model.scope.mode !== 'dimension' && model.scope.mode !== 'child') {
		throw new CapabilityError('table_kind', `${model.name} is not a dimension or child table`)
	}
	const actions = recordReach(context, grant, reach)
	return { predicate: conditionedAny(model, actions, 'all', now), reach: freeze({ actions, narrowed: true }) }
}

/** `appRecordRead`'s rows. */
export function appRecordPredicate(context: TableContext, capability: unknown, reach: AppReach): OperationNode {
	return appRecordRead(context, capability, reach).predicate
}

/** An `app` capability addresses a row by its key, and writes, only in an application table. */
function checkApplicationTable(context: TableContext, operation: Operation): void {
	if (context.model.scope.mode !== 'app') {
		throw new CapabilityError(
			'table_kind',
			`${operation} of a ${context.model.name} row needs a Ref: an app capability addresses and writes application tables only`,
		)
	}
}

/**
 * The capability of an `app` endpoint for `operation` on `table`, and its actions that are that operation's, at least
 * one. An application table is written with it, and a dimension or child
 * table read with it.
 */
function appGrant(context: TableContext, capability: unknown, operation: Operation): AppOperation {
	const grant = runtimeOf(context.connection).capabilities.resolve(capability)
	const table = context.model.name
	if (grant.kind !== 'app') {
		throw new CapabilityError('wrong_capability', `${operation} on ${table} here needs the capability of an app endpoint, got ${describeGrant(grant)}`)
	}
	if (operation !== 'read') {
		checkApplicationTable(context, operation)
	}
	if (operation === 'read' && readsAny(context, grant)) {
		return { grant, actions: grant.actions, narrowed: false }
	}
	checkAppReach(context, grant)
	return { grant, actions: operationActions(context, operation, grant), narrowed: true }
}

/**
 * An `app` capability and those of its actions that allow one operation: every one it holds for a read of a table read
 * with `'any'`, which no `when` narrows.
 */
interface AppOperation extends ReadReach {
	readonly grant: AppGrant
}

/** The actions of `grant` that allow `operation` on the table, at least one; `checkAction` over a set. */
function operationActions(context: TableContext, operation: Operation, grant: AppGrant): readonly string[] {
	const actions = requiredActions(context, operation)
	const allowing = admitted(grant.actions, actions)
	if (allowing.length === 0) {
		throw new CapabilityError(
			'wrong_action',
			`${operation} on ${context.model.name} requires ${actions.join(' or ')}; the capability holds ${grant.actions.join(', ')}`,
		)
	}
	return allowing
}

/**
 * Whether `grant` reads `context`'s table because it is read with `'any'`: every `app` grant but a public procedure's,
 * which is refused there. The read is unconditioned: a `when` of the grant's action narrows only its writes.
 */
function readsAny(context: TableContext, grant: AppGrant): boolean {
	const model = context.model
	if (model.scope.mode !== 'app' || !model.actions.readAny) {
		return false
	}
	if (grant.public) {
		throw new CapabilityError(
			'wrong_capability',
			`a public procedure does not read ${model.name}: it is read with 'any', which an app endpoint, a job and a webhook hold`,
		)
	}
	return true
}

/**
 * The rows `held`, the read actions of an `app` capability, read of `context`'s table within `branch`: narrowed by their
 * conditions, any one admitting a row, unless the table is read with `'any'`.
 */
function appReadPredicate(context: TableContext, held: AppOperation, branch: OperationNode | 'all', now: Date = new Date()): OperationNode {
	if (context.model.scope.mode === 'app' && context.model.actions.readAny) {
		return branch === 'all' ? ValueNode.createImmediate(true) : branch
	}
	return conditionedAny(context.model, held.actions, branch, now)
}

/**
 * Every row a capability of an `app` endpoint reads in an application table, by the table's read actions it holds or
 * `'any'`, and the reach whose columns it answers.
 */
export function appListRead(context: TableContext, capability: unknown, now: Date = new Date()): AppRead {
	const held = appGrant(context, capability, 'read')
	return { predicate: appReadPredicate(context, held, 'all', now), reach: freeze({ actions: held.actions, narrowed: held.narrowed }) }
}

/** `appListRead`'s rows. */
export function appListPredicate(context: TableContext, capability: unknown): OperationNode {
	return appListRead(context, capability).predicate
}

/**
 * Every row of an application table, for a `Ref` or a `Within` of its read action: what `ctx.db.app` of an `on`, `in`
 * or `over` endpoint reads, read-only, as a reference table is read. The table's read action decides who reads it.
 */
export function scopedApplicationRead(
	context: TableContext,
	capability: unknown,
	branch: OperationNode | 'all' = 'all',
	now: Date = new Date(),
): OperationNode {
	const grant = runtimeOf(context.connection).capabilities.resolve(capability)
	const model = context.model
	if (model.scope.mode !== 'app') {
		throw new CapabilityError('table_kind', `${model.name} is not an application table: a scoped site reads it through its own handles`)
	}
	if (grant.kind === 'app') {
		throw new CapabilityError('wrong_capability', `a read of ${model.name} from a scoped site needs a Ref or a Within, got ${describeGrant(grant)}`)
	}
	if (model.actions.readAny) {
		throw new CapabilityError(
			'wrong_capability',
			`a scoped site does not read ${model.name}: it is read with 'any', which an app endpoint, a job and a webhook hold`,
		)
	}
	const read = requiredActions(context, 'read')
	if (!includes(read, grant.action)) {
		throw new CapabilityError(
			'wrong_action',
			`a scoped site reads ${model.name} with its read action ${read.join(' or ')} only; the capability holds ${grant.action}`,
		)
	}
	return conditioned(model, grant.action, branch, now)
}

/** One row of an application table by its key, for an `app` capability of `operation`'s action. */
export function appRowPredicate(context: TableContext, capability: unknown, key: unknown, operation: Operation): OperationNode {
	checkApplicationTable(context, operation)
	const held = appGrant(context, capability, operation)
	const row = appKeyPredicate(context.model, key)
	return operation === 'read' ? appReadPredicate(context, held, row) : conditionedAny(context.model, held.actions, row, new Date())
}

/**
 * What a claim of a queue table leases through `capability`: an application table's every row for an `app` capability,
 * a dimension or child table's rows a `Within` lists. Either way its action is one of the table's update actions.
 */
export function claimScope(
	context: TableContext,
	capability: unknown,
): { readonly grant: AppGrant | WithinGrant; readonly action: string; readonly scope: OperationNode | undefined } {
	const model = context.model
	const grant = runtimeOf(context.connection).capabilities.resolve(capability)
	if (model.queue === undefined) {
		throw new CapabilityError('undeclared_operation', `${model.name} is not a queue table: its policy declares no queue`)
	}
	if (grant.kind === 'app') {
		const [action, ...more] = grant.actions
		// A claimed row's `row.ref` is finished under one action; only a job claims, and its `ctx.app(action)` holds one.
		if (more.length > 0) {
			throw new CapabilityError('wrong_capability', `a claim of ${model.name} needs a capability of one action, got one of ${grant.actions.join(', ')}`)
		}
		appGrant(context, capability, 'update')
		return { grant, action, scope: conditioned(model, action, 'all', new Date()) }
	}
	if (grant.kind !== 'within') {
		throw new CapabilityError('wrong_capability', `a claim of ${model.name} needs a Within or an app capability, got ${describeGrant(grant)}`)
	}
	if (model.scope.mode === 'app') {
		throw new CapabilityError('table_kind', `${model.name} is an application table: claim it through ctx.db.app`)
	}
	checkAction(context, 'update', grant.action)
	const column = nodeColumnOf(model, grant.dimension)
	if (column === undefined) {
		throw new CapabilityError(
			'out_of_reach',
			`a Within of ${grant.dimension} does not reach ${model.name}: its containment chain does not hold ${grant.dimension}`,
		)
	}
	return { grant, action: grant.action, scope: withinPredicate(context, column, grant, 'update') }
}

/**
 * The one row a claim's `row.ref` names, for an action of `operation`: its key and every containment column it had when
 * it was claimed, so a row moved since is not reached.
 */
export function claimedRowPredicate(context: TableContext, capability: unknown, operation: 'update' | 'delete'): OperationNode {
	const model = context.model
	const grant = runtimeOf(context.connection).capabilities.resolve(capability)
	if (grant.kind !== 'row' || grant.table !== model.name) {
		throw new CapabilityError('wrong_capability', `${operation} of a claimed ${model.name} row needs its row.ref, got ${describeGrant(grant)}`)
	}
	checkAction(context, operation, grant.action)
	const terms: OperationNode[] = [equals(model.name, keyOf(model), grant.id)]
	for (let index = 0; index < model.chain.length; index++) {
		const link = model.chain[index]
		const value = link === undefined ? undefined : grant.chain.get(link.column)
		if (link === undefined || value === undefined) {
			throw new CapabilityError('unenforceable', `the row.ref of ${model.name} carries no ${link?.column ?? 'containment'} value`)
		}
		terms[terms.length] = equals(model.name, link.column, value)
	}
	return conditioned(model, grant.action, allOf(terms), new Date())
}

/** The row of an application table `key` names, as `actions` reach it: within their conditions, any one admitting it. */
export function appKeyScope(model: TableModel, actions: readonly string[], key: unknown): OperationNode {
	return conditionedAny(model, actions, appKeyPredicate(model, key), new Date())
}

/** The row `key` names, as a read by key with `actions` reaches it: unconditioned in a table read with `'any'`. */
export function appGetScope(model: TableModel, actions: readonly string[], key: unknown): OperationNode {
	return model.actions.readAny ? appKeyPredicate(model, key) : appKeyScope(model, actions, key)
}

/** The row of an application table `key` names. */
export function appKeyPredicate(model: TableModel, key: unknown): OperationNode {
	if (typeof key !== 'string' || key.length === 0) {
		throw new QueryRefusedError('row_address', `a ${model.name} row is addressed by its ${keyOf(model)}, a non-empty string`)
	}
	return equals(model.name, keyOf(model), key)
}

/**
 * The actions of an `app` endpoint's capability that update columns of an application table, at least one: its update
 * action, or a column's own write action. Which columns they update follows from them (`updatableByAny`).
 */
export function updatingApp(context: TableContext, capability: unknown): readonly string[] {
	const grant = runtimeOf(context.connection).capabilities.resolve(capability)
	const table = context.model.name
	if (grant.kind !== 'app') {
		throw new CapabilityError('wrong_capability', `update on ${table} needs the capability of an app endpoint, got ${describeGrant(grant)}`)
	}
	checkApplicationTable(context, 'update')
	const actions = updateActions(context.model)
	if (actions.length === 0) {
		throw new CapabilityError('undeclared_operation', `${table} allows no update; its policy declares no update action`)
	}
	const updating = admitted(grant.actions, actions)
	if (updating.length === 0) {
		throw new CapabilityError('wrong_action', `update on ${table} requires ${actions.join(' or ')}; the capability holds ${grant.actions.join(', ')}`)
	}
	return updating
}

/**
 * An `app` capability's update of the application table row `key`: `values`, read against the columns its update
 * actions write, and the row's scope under only those actions that write every given column, any one's condition
 * admitting the row. So several held actions never write one action's columns on rows only another one reaches.
 */
export function appUpdate(
	context: TableContext,
	capability: unknown,
	key: unknown,
	values: unknown,
): { readonly scope: OperationNode; readonly changes: Map<string, Primitive | null> } {
	const model = context.model
	const updating = updatingApp(context, capability)
	const writable = updatableByAny(model, updating)
	const changes = readValues(values, writable, 'update', model)
	// `readValues` took only columns of `writable`, so those of them `changes` sets are every column it sets.
	const columns = namesOf(writable)
	const written: string[] = []
	for (let index = 0; index < columns.length; index++) {
		const name = columns[index] ?? ''
		if (changes.has(name)) {
			written[written.length] = name
		}
	}
	const covering: string[] = []
	for (let index = 0; index < updating.length; index++) {
		const action = updating[index]
		if (action !== undefined && writesEvery(updatableBy(model, action), written)) {
			covering[covering.length] = action
		}
	}
	if (covering.length === 0) {
		throw new CapabilityError(
			'wrong_action',
			`no action of ${updating.join(', ')} updates every column of this update of ${model.name} (${
				written.join(', ')
			}): update the columns of each action apart`,
		)
	}
	return { scope: appKeyScope(model, covering, key), changes }
}

/** Whether `columns` holds each of `written`. */
function writesEvery(columns: NameSet, written: readonly string[]): boolean {
	for (let index = 0; index < written.length; index++) {
		if (!inSet(columns, written[index])) {
			return false
		}
	}
	return true
}

export function childObjectPredicate(context: TableContext, parent: unknown, key: unknown, operation: Operation): OperationNode {
	const scope = childScope(context)
	if (typeof key !== 'string' || key.length === 0) {
		throw new QueryRefusedError('row_address', `a ${context.model.name} row is addressed by its parent Ref and its ${scope.key}`)
	}
	const grant = refGrant(context, parent, scope.parent.dimension, operation)
	return parentPredicate(context, grant, key)
}

export function guard(context: TableContext, root: RootKind, scope: OperationNode | undefined): GuardContext {
	// Every store write reaches its statement through here: a view's rows are its tables', never written (ADR-0072).
	if (context.model.view && root !== 'SelectQueryNode') {
		throw new QueryRefusedError('read_only', `${context.model.name} is a view, which no handler writes`)
	}
	return {
		root,
		table: context.model.name,
		joins: root === 'SelectQueryNode' ? context.joins : {},
		scope,
		subqueries: context.subqueries,
		through: context.through,
	}
}

/**
 * Where a table operation's statements run: a store's own sessions, one transaction per mutation, or the mini-ORM's
 * invocation transaction (`orm.ts`), where every statement of a handler runs in one.
 */
export interface Runner {
	/** The session a read runs in. */
	read(): Promise<Session>
	/** Runs `work` in one transaction. */
	write<T>(work: (transaction: Session) => Promise<T>): Promise<T>
	/** Where file references are made and checked; a store's own runner has none, and its file columns read as ids. */
	readonly files?: FileBinding
}

/**
 * Every mutation of a store runs in its own transaction. In a job attempt that transaction is fenced by the attempt's
 * lease (`fencedTransaction`): an attempt that lost it, or ran out of time, writes nothing.
 */
export function fencedWork<T>(runtime: DataLayerRuntime, work: (transaction: Session) => Promise<T>): Promise<T> {
	const fence = runtime.capabilities.fence()
	const session = sessionOf(runtime)
	return fence === null ? session.transaction(work) : fencedTransaction(session, fence, work)
}

/**
 * The one action a capability holds, which its operation's checks already admitted. An `anyOf` endpoint's `app`
 * capability that holds several is refused: it reads through `ctx.db.app`, which reads with every action it holds.
 */
export function heldAction(context: TableContext, capability: unknown): string {
	const grant = runtimeOf(context.connection).capabilities.resolve(capability)
	if (grant.kind !== 'app') {
		return grant.action
	}
	const [action, ...more] = grant.actions
	if (more.length > 0) {
		throw new CapabilityError(
			'wrong_capability',
			`this read takes a capability of one action, got one of ${grant.actions.join(', ')}: read through ctx.db.app`,
		)
	}
	return action
}

/** The one action a capability holds, or `undefined` for an `anyOf` endpoint's `app` capability that holds several. */
function soleAction(context: TableContext, capability: unknown): string | undefined {
	const actions = grantActions(runtimeOf(context.connection).capabilities.resolve(capability))
	return actions.length === 1 ? actions[0] : undefined
}

function storeRunner(context: TableContext): Runner {
	return {
		read: async () => sessionOf(runtimeOf(context.connection)),
		write: (work) => fencedWork(runtimeOf(context.connection), work),
	}
}

/**
 * Reads insert or update data through its own property descriptors, so no getter runs and no inherited or
 * non-enumerable key slips past. Every key is checked before any value is read; unknown keys are refused, not
 * dropped, so an agent learns about them.
 */
export function readValues(values: unknown, allowed: NameSet, what: 'insert' | 'update', model: TableModel): Map<string, Primitive | null> {
	const table = model.name
	if (typeof values !== 'object' || values === null || isArray(values)) {
		throw new QueryRefusedError('invalid_argument', `${what} takes an object of column values`)
	}
	const prototype: unknown = prototypeOf(values)
	if (prototype !== OBJECT_PROTOTYPE && prototype !== null) {
		throw new QueryRefusedError('invalid_argument', `${what} takes a plain object literal, not an instance of a class`)
	}
	if (ownSymbols(values).length > 0) {
		throw new QueryRefusedError('invalid_argument', `${what} takes column names as keys, not symbols`)
	}
	const keys = ownNames(values)
	const descriptors: PropertyDescriptor[] = []
	for (let index = 0; index < keys.length; index++) {
		const key = keys[index] ?? ''
		const descriptor = ownDescriptor(values, key)
		if (descriptor === undefined || !hasOwn(descriptor, 'value')) {
			throw new QueryRefusedError('invalid_argument', `${table}.${key} is an accessor; ${what} takes plain values`)
		}
		if (!inSet(allowed, key)) {
			const columns = namesOf(allowed).join(', ') || 'none'
			throw new QueryRefusedError('unknown_column', `${key} is not an ${what} column of ${table} (${what} columns: ${columns})`)
		}
		descriptors[index] = descriptor
	}
	const copied = new Map<string, Primitive | null>()
	for (let index = 0; index < keys.length; index++) {
		const key = keys[index] ?? ''
		const value: unknown = descriptors[index]?.value
		if (value === undefined) {
			continue
		}
		if (hasOwn(model.files, key)) {
			copied.set(key, fileValue(model, key, value))
			continue
		}
		if (inSet(model.json, key)) {
			copied.set(key, value === null ? null : jsonText(model, key, value))
			continue
		}
		if (value !== null && !isPrimitive(value)) {
			throw new QueryRefusedError('invalid_argument', `${table}.${key} takes a plain value (string, number, bigint, boolean, Date or null)`)
		}
		copied.set(key, typeof value === 'string' ? temporalText(model, key, value) : value)
	}
	return copied
}

/** A JSON column's bound text: its declared schema's output, or the value itself where none is declared. */
function jsonText(model: TableModel, column: string, value: unknown): string | null {
	const schema = ownEntry(model.jsonSchemas, column)
	const where = `${model.name}.${column}`
	return schema === undefined ? jsonInput(value, where) : schemaInput(schema, value, where)
}

/** A day's or a timestamp's text, checked before it is bound; any other column's text as it is. */
function temporalText(model: TableModel, column: string, value: string): string {
	if (inSet(model.dates, column)) {
		return dayInput(value, `${model.name}.${column}`)
	}
	return inSet(model.timestamps, column) ? timestampInput(value, `${model.name}.${column}`) : value
}

function stampInsert(
	context: TableContext,
	grant: { readonly principal: string },
	values: Map<string, Primitive | null>,
	key: string,
	keyValue: string,
): void {
	values.set(key, keyValue)
	if (context.model.version !== undefined) {
		values.set(context.model.version, 1)
	}
	if (context.model.createdBy !== undefined) {
		values.set(context.model.createdBy, grant.principal)
	}
}

export function versionArgument(context: TableContext, options: readonly unknown[]): OperationNode | undefined {
	const version = context.model.version
	if (version === undefined) {
		return undefined
	}
	const first = options[0]
	const expected: unknown = typeof first === 'object' && first !== null ? Reflect.get(first, 'expectVersion') : undefined
	if (typeof expected !== 'number' || !isSafeInteger(expected)) {
		throw new QueryRefusedError('version_required', `${context.model.name} has a version column; update and remove take { expectVersion: number }`)
	}
	return BinaryOperationNode.create(column(context.model.name, version), OperatorNode.create('='), ValueNode.create(expected))
}

async function selectRows<S>(
	context: TableContext,
	scope: OperationNode | undefined,
	state: SelectState,
	action: string | undefined,
	visible: readonly string[] = context.model.visible,
): Promise<S[]> {
	const run = storeRunner(context)
	const now = new Date()
	const joins: JoinState[] = []
	for (let index = 0; index < state.joins.length; index++) {
		const join = state.joins[index]
		if (join === undefined) continue
		if (action === undefined) {
			throw new CapabilityError('wrong_capability', `joining ${join.join.shape.table} takes a capability of one action, whose condition narrows it`)
		}
		if (!includes(join.join.readActions, action)) {
			throw new CapabilityError(
				'wrong_action',
				`joining ${join.join.shape.table} requires ${join.join.readActions.join(' or ')}; the capability holds ${action}`,
			)
		}
		joins[joins.length] = heldJoin(context, join, action, now)
	}
	if (scope === undefined) {
		return []
	}
	const dialect = dialectOf(context)
	const node = selectNode(boundState(context, { ...state, joins }), visible, scope, undefined, context.model.dates, dialect)
	const rows = await (await run.read()).run<S>(node, guard(context, 'SelectQueryNode', scope))
	return answerRows(dialect, context.model.name, joinedColumns(context, state), rows)
}

/**
 * `join` narrowed by the child's condition of `action`, as a read of the child narrows its rows. The guard admits no
 * subquery in an ON, so a condition that reads other rows (a path, `some`, `none`) refuses the join.
 */
function heldJoin(context: TableContext, join: JoinState, action: string, now: Date): JoinState {
	const child = ownEntry(context.children, join.join.shape.table)
	if (child === undefined) {
		throw new QueryRefusedError('unknown_table', `${join.join.shape.table} is not a joinable child of ${context.model.name}`)
	}
	const condition = ownEntry(child.when, action)
	if (condition === undefined) {
		return join
	}
	let reads = false
	conditionReach(condition, () => {
		reads = true
	})
	if (reads) {
		throw new CapabilityError(
			'unenforceable',
			`joining ${child.name} cannot hold its condition of ${action}, which reads other rows; read ${child.name} through its own handle`,
		)
	}
	return { ...join, condition: conditionNode(child.name, condition, now) }
}

/** The column sets of a select's rows: the table's own, and each joined child's under its `<child>.<column>` alias. */
function joinedColumns(context: TableContext, state: SelectState): RowColumns {
	const own = rowColumnsOf(context.model)
	if (state.joins.length === 0) {
		return own
	}
	const joined = (pick: (columns: RowColumns) => NameSet): NameSet => {
		const names: string[] = []
		const owned = namesOf(pick(own))
		for (let index = 0; index < owned.length; index++) {
			names[names.length] = owned[index] ?? ''
		}
		for (let index = 0; index < state.joins.length; index++) {
			const table = state.joins[index]?.join.shape.table ?? ''
			const child = ownEntry(context.children, table)
			const columns = child === undefined ? [] : namesOf(pick(rowColumnsOf(child)))
			for (let position = 0; position < columns.length; position++) {
				names[names.length] = `${table}.${columns[position]}`
			}
		}
		return nameSet(names)
	}
	const jsonSchemas: Record<string, JsonSchema> = {}
	const owned = ownKeys(own.jsonSchemas)
	for (let index = 0; index < owned.length; index++) {
		const column = owned[index] ?? ''
		const schema = ownEntry(own.jsonSchemas, column)
		if (schema !== undefined) setOwn(jsonSchemas, column, schema)
	}
	for (let index = 0; index < state.joins.length; index++) {
		const table = state.joins[index]?.join.shape.table ?? ''
		const schemas = ownEntry(context.children, table)?.jsonSchemas ?? {}
		const columns = ownKeys(schemas)
		for (let position = 0; position < columns.length; position++) {
			const column = columns[position] ?? ''
			const schema = ownEntry(schemas, column)
			if (schema !== undefined) setOwn(jsonSchemas, `${table}.${column}`, schema)
		}
	}
	return {
		days: joined((columns) => columns.days),
		timestamps: joined((columns) => columns.timestamps),
		booleans: joined((columns) => columns.booleans),
		json: joined((columns) => columns.json),
		jsonSchemas: freeze(jsonSchemas),
	}
}

/**
 * One row by its scope predicate, with `visible` columns (the table's read action's, unless a capability reads its own).
 * `reach` is what read it: each file column then answers a reference that reads the file only under a read action.
 */
export async function selectOne<O>(
	context: TableContext,
	run: Runner,
	scope: OperationNode,
	visible = context.model.visible,
	reach?: ReadReach,
): Promise<O> {
	const start = startSelect(context.shape)
	const state = finishSelect(start, start)
	const dialect = dialectOf(context)
	const node = selectNode(state, visible, scope, undefined, context.model.dates, dialect)
	const session = await run.read()
	const rows = await session.run<O>(node, guard(context, 'SelectQueryNode', scope))
	const [row] = answerRows(dialect, context.model.name, rowColumnsOf(context.model), rows)
	if (row === undefined) {
		throw new NotFoundError(`${context.model.name} not found`)
	}
	if (reach !== undefined) {
		await answerFiles(context.model, run.files, session, [row], reach)
	}
	return row
}

/** The file references an insert wrote, in its transaction: stamped with the scope of the row's own values. */
async function referenceInserted(
	context: TableContext,
	run: Runner,
	transaction: Session,
	values: ReadonlyMap<string, Primitive | null>,
): Promise<void> {
	const model = context.model
	await referenceFiles(model, run.files, transaction, values, async () => {
		const scope = rowScope(model, values)
		if (scope === undefined) {
			throw new QueryRefusedError('unexpected_row', `an insert into ${model.name} carries no value of its top-level scope`)
		}
		return scope
	})
}

/** The file references an update wrote, in its transaction: stamped with the scope the updated row lies in. */
async function referenceUpdated(
	context: TableContext,
	run: Runner,
	transaction: Session,
	changes: ReadonlyMap<string, Primitive | null>,
	row: unknown,
): Promise<void> {
	const model = context.model
	await referenceFiles(model, run.files, transaction, changes, async () => {
		const key = keyOf(model)
		const value: unknown = typeof row === 'object' && row !== null ? ownDescriptor(row, key)?.value : undefined
		if (typeof value !== 'string') {
			throw new QueryRefusedError('unexpected_row', `an update of ${model.name} answered no ${key}`)
		}
		return storedRowScope(model, transaction, key, value)
	})
}

export function answer(context: TableContext): ReturningNode {
	return acknowledgement(context.model.name, keyOf(context.model), context.model.version)
}

/** Throws inside the mutation's transaction, so a table whose version is not an INTEGER keeps nothing written. */
function checkVersion(context: TableContext, row: unknown): void {
	const version = context.model.version
	if (version === undefined) {
		return
	}
	const value: unknown = typeof row === 'object' && row !== null ? Reflect.get(row, 'version') : undefined
	if (typeof value !== 'number' || !isSafeInteger(value)) {
		throw new PolicyError(
			`${context.model.name}.${version} came back as ${typeof value}; a version column must be INTEGER (int4), which Postgres returns as a number`,
		)
	}
}

export function keyOf(model: TableModel): string {
	if (model.scope.mode !== 'dimension' && model.scope.mode !== 'child' && model.scope.mode !== 'app') {
		throw new CapabilityError('undeclared_operation', `${model.name} is not written by handlers`)
	}
	return model.scope.key
}

/**
 * Locks the destination row `for share` and checks that it still lies where the Ref's chain says. Without it, a
 * Ref minted before its object moved would insert into, or move rows into, the object's new container.
 */
async function lockDestination(transaction: Session, context: TableContext, grant: RefGrant, paths?: PathRule): Promise<void> {
	if (!(await destinationHeld(transaction, context, grant, paths))) {
		throw context.destination === undefined
			? new NotFoundError(`no row holds ${grant.action} for the Ref's principal at ${grant.dimension} ${grant.id} any more; obtain a fresh Ref`)
			: new NotFoundError(`${context.destination.name} ${grant.id} is not where its Ref says; obtain a fresh Ref`)
	}
}

/** Whether the destination still lies where `grant`'s chain says and still holds it, locked `for share` (`lockDestination`). */
async function destinationHeld(transaction: Session, context: TableContext, grant: RefGrant, paths?: PathRule): Promise<boolean> {
	const owner = context.destination
	if (owner === undefined) {
		// No table owns the destination, so a Ref held through relations or member reveals is checked on the rows that hold it.
		return grant.relations.length === 0 && grant.revealing.length === 0 ? true : await holdingRowLocked(transaction, context, grant)
	}
	const chain = linksPredicate(owner.name, linkValues(owner.name, selfLinks(owner), grant))
	// A Ref held through a relation or a member reveal inserts only while a row of it still holds the destination.
	const gate = relationGate(context, owner, grant, new Date(), paths ?? heldThrough(grant.action))
	const scope = gate === undefined ? chain : allOf([chain, gate])
	const node = lockNode(owner.name, keyOf(owner), scope)
	const rows = await transaction.run(node, {
		root: 'SelectQueryNode',
		table: owner.name,
		joins: {},
		scope,
		lock: 'share',
		subqueries: context.subqueries,
	})
	return rows.length > 0
}

/** An insert, in a transaction that first locks its destination and judges its writer's bounds and its condition. */
export async function insertRow<O>(
	context: TableContext,
	run: Runner,
	given: ReadonlyMap<string, Primitive | null>,
	prepared: Pick<PreparedInsert, 'destination' | 'writer' | 'judged' | 'narrowed'> | undefined,
): Promise<O> {
	const values = boundValues(context, given)
	return run.write(async (transaction) => {
		if (prepared?.destination !== undefined) {
			await lockDestination(transaction, context, prepared.destination)
		}
		const before = await narrowedHolds(transaction, context, prepared)
		if (prepared !== undefined) {
			await checkPrincipalAssign(transaction, context, prepared.writer, given)
			await checkRevealAssign(transaction, context, prepared.writer, given)
			await checkMemberRevealAssign(transaction, context, prepared.writer, given)
			await checkPathWriters(transaction, context, prepared.writer, given)
		}
		const [row] = await transaction.run<O>(insertNode(context.model.name, values, answer(context)), guard(context, 'InsertQueryNode', undefined))
		if (row === undefined) {
			throw new QueryRefusedError('unexpected_row', `the insert into ${context.model.name} returned no row`)
		}
		checkVersion(context, row)
		await referenceInserted(context, run, transaction, values)
		await judgeInserted(transaction, context, prepared?.judged, values.get(keyOf(context.model)))
		await judgeNarrowed(transaction, context, prepared, before, values.get(keyOf(context.model)))
		return row
	})
}

/**
 * `insert(values, { onConflict: { columns, do } })`: on a conflict of `columns` (a unique index of the table), `nothing`
 * writes nothing and `update` sets the columns the table's update action writes, from `updates`.
 */
export interface OnConflict {
	readonly columns: readonly string[]
	readonly mode: 'nothing' | 'update'
	/** The values given for the table's update columns: what `update` sets on the conflicting row. */
	readonly updates: ReadonlyMap<string, Primitive | null>
	/** The capability's update actions, one of whose conditions the conflicting row must satisfy to be updated. */
	readonly actions: readonly string[]
}

const CONFLICT_FIELDS = nameSet(['columns', 'do'])

/**
 * The `onConflict` of an insert's options, read through own data properties; `undefined` without options. `'update'`
 * also needs one of the capability's `actions` to be one of the table's update actions.
 */
export function onConflictOf(
	context: TableContext,
	options: unknown,
	actions: readonly string[],
	given: ReadonlyMap<string, Primitive | null>,
): OnConflict | undefined {
	if (options === undefined) {
		return undefined
	}
	const model = context.model
	const read = plainOptions(options, nameSet(['onConflict']), 'insert')
	const input = ownEntry(read, 'onConflict')
	if (input === undefined) {
		return undefined
	}
	const conflict = plainOptions(input, CONFLICT_FIELDS, 'onConflict')
	const columns = parseList(ownEntry(conflict, 'columns'), (name) => {
		if (!inSet(model.columns, name)) {
			throw new QueryRefusedError('on_conflict', `onConflict names ${String(name)}, which is not a column of ${model.name}`)
		}
		if (inSet(model.json, name)) {
			// jsonb compares by value and SQLite's text by spelling: the two dialects would disagree about a conflict.
			throw new QueryRefusedError('on_conflict', `onConflict names ${name}, a JSON column of ${model.name}, which the data layer never compares`)
		}
		return name
	})
	if (columns === undefined || columns.length === 0) {
		throw new QueryRefusedError('on_conflict', 'onConflict.columns takes a plain array of the columns of a unique index')
	}
	const mode = ownEntry(conflict, 'do')
	if (mode !== 'nothing' && mode !== 'update') {
		throw new QueryRefusedError('on_conflict', "onConflict.do takes 'nothing' or 'update'")
	}
	const updates = new Map<string, Primitive | null>()
	const updating = admitted(actions, model.actions.update)
	if (mode === 'update') {
		if (updating.length === 0) {
			throw new CapabilityError(
				'wrong_action',
				`an insert of ${model.name} that updates on a conflict also needs its update action ${
					model.actions.update.join(' or ') || '(none)'
				}; the capability holds ${actions.join(', ')}`,
			)
		}
		const columns = namesOf(model.update)
		for (let index = 0; index < columns.length; index++) {
			const name = columns[index] ?? ''
			const value = given.get(name)
			if (value !== undefined) {
				updates.set(name, value)
			}
		}
	}
	return freeze({ columns: freeze(columns), mode, updates, actions: freeze(updating) })
}

/** A plain object's own data properties, each one of `allowed`; the options of an insert or its `onConflict`. */
function plainOptions(value: unknown, allowed: NameSet, what: string): Readonly<Record<string, unknown>> {
	if (typeof value !== 'object' || value === null || isArray(value)) {
		throw new QueryRefusedError('invalid_argument', `${what} takes { ${namesOf(allowed).join(', ')} }`)
	}
	const prototype: unknown = prototypeOf(value)
	if ((prototype !== OBJECT_PROTOTYPE && prototype !== null) || ownSymbols(value).length > 0) {
		throw new QueryRefusedError('invalid_argument', `${what} takes a plain object literal`)
	}
	const copy: Record<string, unknown> = {}
	const keys = ownNames(value)
	for (let index = 0; index < keys.length; index++) {
		const key = keys[index] ?? ''
		const descriptor = ownDescriptor(value, key)
		if (!inSet(allowed, key)) {
			throw new QueryRefusedError('invalid_argument', `${key} is not an option of ${what} (options: ${namesOf(allowed).join(', ')})`)
		}
		if (descriptor === undefined || !hasOwn(descriptor, 'value')) {
			throw new QueryRefusedError('invalid_argument', `${what}.${key} is an accessor; ${what} takes plain values`)
		}
		setOwn(copy, key, descriptor.value)
	}
	return copy
}

/**
 * The rows an insert's conflict may update: those in the containment the insert stamped (its chain, or a top-level
 * object's own key) that its `Ref` holds as an update's does (`relationGate`), or every row of an application table. A
 * conflicting row outside it is never written.
 */
function insertedScope(context: TableContext, values: ReadonlyMap<string, Primitive | null>, grant: RefGrant | undefined, now: Date): OperationNode {
	const model = context.model
	const columns: string[] = []
	for (let index = 0; index < model.chain.length; index++) {
		columns[columns.length] = model.chain[index]?.column ?? ''
	}
	if (model.scope.mode === 'dimension' && model.scope.container === undefined) {
		columns[columns.length] = model.scope.key
	}
	const terms: OperationNode[] = []
	for (let index = 0; index < columns.length; index++) {
		const name = columns[index] ?? ''
		const value = values.get(name)
		if (value === undefined || value === null) {
			throw new QueryRefusedError('on_conflict', `the insert into ${model.name} carries no ${name}`)
		}
		terms[terms.length] = equals(model.name, name, value)
	}
	const gate = grant === undefined ? undefined : relationGate(context, model, grant, now)
	if (gate !== undefined) terms[terms.length] = gate
	return terms.length === 0 ? everything() : allOf(terms)
}

/**
 * `insert … on conflict (columns) do nothing`, and for `update` the conflicting row's update in the same transaction,
 * within the insert's own containment, what holds its `Ref` and the action's condition, all judged on the stored row. A row deleted between the two is
 * inserted on the second try; a conflicting row the capability does not reach is a 409. Answers `{ id, version?, inserted: true }`, `{ id, version?, inserted:
 * false }` after an update, and `{ inserted: false }` when `nothing` wrote nothing.
 */
async function insertOnConflict(
	context: TableContext,
	run: Runner,
	transaction: Session,
	given: ReadonlyMap<string, Primitive | null>,
	conflict: OnConflict,
	grant: RefGrant | undefined,
): Promise<Readonly<Record<string, unknown>>> {
	const model = context.model
	const values = boundValues(context, given)
	const updates = boundValues(context, conflict.updates)
	const matches: OperationNode[] = []
	for (let index = 0; index < conflict.columns.length; index++) {
		const name = conflict.columns[index] ?? ''
		const value = values.get(name)
		if (value === undefined || value === null) {
			throw new QueryRefusedError('on_conflict', `onConflict names ${name}, which this insert into ${model.name} leaves empty`)
		}
		matches[matches.length] = equals(model.name, name, value)
	}
	for (let attempt = 0; attempt < 2; attempt++) {
		const node = insertNode(model.name, values, answer(context), conflict.columns)
		const [row] = await transaction.run<Readonly<Record<string, unknown>>>(node, {
			...guard(context, 'InsertQueryNode', undefined),
			onConflict: 'nothing',
		})
		if (row !== undefined) {
			checkVersion(context, row)
			await referenceInserted(context, run, transaction, values)
			return { ...row, inserted: true }
		}
		if (conflict.mode === 'nothing') {
			return { inserted: false }
		}
		const now = new Date()
		const scope = conditionedAny(model, conflict.actions, insertedScope(context, values, grant, now), now)
		const where = scopedWhere(allOf(matches), scope)
		const unchanged = updates.size === 0
		const update = unchanged
			? acknowledgementNode(model.name, keyOf(model), model.version, where)
			: updateNode(model.name, updates, model.version, where, answer(context))
		const [updated] = await transaction.run<Readonly<Record<string, unknown>>>(
			update,
			guard(context, unchanged ? 'SelectQueryNode' : 'UpdateQueryNode', scope),
		)
		if (updated !== undefined) {
			checkVersion(context, updated)
			await referenceUpdated(context, run, transaction, updates, updated)
			return { ...updated, inserted: false }
		}
	}
	throw new ConflictError(`${model.name} holds a row with these ${conflict.columns.join(', ')} that this insert does not reach`)
}

/**
 * The rows a write addresses: the scope predicate, and the caller's conditions beside it (an unscoped row's key, whose
 * scope predicate is `true`).
 */
export interface Addressed {
	readonly scope: OperationNode
	readonly conditions?: OperationNode
}

function addressed(scope: OperationNode): Addressed {
	return { scope }
}

function conditionsWith(target: Addressed, expectedVersion: OperationNode | undefined): OperationNode | undefined {
	if (target.conditions === undefined) {
		return expectedVersion
	}
	return expectedVersion === undefined ? target.conditions : allOf([target.conditions, expectedVersion])
}

/** A zero-row write under `expectVersion`: 409 when the row is still there, 404 when it is gone. */
async function missingOrChanged(
	context: TableContext,
	transaction: Session,
	target: Addressed,
	expectedVersion: OperationNode | undefined,
): Promise<never> {
	const table = context.model.name
	if (expectedVersion !== undefined) {
		const node = existsNode(table, keyOf(context.model), target.scope, target.conditions)
		const existing = await transaction.run(node, guard(context, 'SelectQueryNode', target.scope))
		if (existing.length > 0) {
			throw new ConflictError(`${table} was changed by someone else; read it again and retry`)
		}
	}
	throw new NotFoundError(`${table} not found`)
}

/**
 * Zero changed rows → one follow-up read in the same transaction → 404 when the object is gone, else 409. An update
 * that sets no column writes nothing, not even the version: it reads the acknowledgement under the same conditions.
 */
export async function updateRow<O>(
	context: TableContext,
	run: Runner,
	target: Addressed,
	given: ReadonlyMap<string, Primitive | null>,
	expectedVersion: OperationNode | undefined,
	moved?: MovedRow,
): Promise<O> {
	const { name: table, version } = context.model
	const changes = boundValues(context, given)
	const where = scopedWhere(conditionsWith(target, expectedVersion), target.scope)
	const unchanged = changes.size === 0
	const node = unchanged
		? acknowledgementNode(table, keyOf(context.model), version, where)
		: updateNode(table, changes, version, where, answer(context))
	return run.write(async (transaction) => {
		// A move follows containment, so a path never holds its destination.
		if (moved !== undefined) {
			await lockDestination(transaction, context, moved.destination, noPath)
		}
		const before = moved === undefined ? undefined : await narrowedHolds(transaction, context, moved, noPath)
		const [row] = await transaction.run<O>(node, guard(context, unchanged ? 'SelectQueryNode' : 'UpdateQueryNode', target.scope))
		if (row !== undefined) {
			checkVersion(context, row)
			await referenceUpdated(context, run, transaction, changes, row)
			if (moved !== undefined) {
				await judgeInserted(transaction, context, moved.judged, rowKey(context, row))
				await judgeNarrowed(transaction, context, moved, before, rowKey(context, row))
			}
			return row
		}
		return missingOrChanged(context, transaction, target, expectedVersion)
	})
}

/**
 * A move's destination, locked before the write, and the destination's insert conditions, which judge the moved row
 * after it as an insert into the destination judges its row: the insert action's (`judgeInserted`), and each one
 * `relationWhen` puts on a relation the destination `Ref` holds through (`judgeNarrowed`).
 */
export interface MovedRow {
	readonly destination: RefGrant
	readonly judged: JudgedInsert | undefined
	readonly narrowed: readonly NarrowedInsert[]
}

/** The key `row`, a write's acknowledgement, answers; `undefined` when it answers none as text. */
function rowKey(context: TableContext, row: unknown): string | undefined {
	const value: unknown = typeof row === 'object' && row !== null ? ownDescriptor(row, keyOf(context.model))?.value : undefined
	return typeof value === 'string' ? value : undefined
}

/** Like `updateRow`: under `expectVersion`, a row that changed is 409 and a missing one 404. */
export async function removeRow(context: TableContext, run: Runner, target: Addressed, expectedVersion?: OperationNode): Promise<void> {
	const node = deleteNode(context.model.name, scopedWhere(conditionsWith(target, expectedVersion), target.scope), keyOf(context.model))
	await run.write(async (transaction) => {
		const rows = await transaction.run(node, guard(context, 'DeleteQueryNode', target.scope))
		if (rows.length === 0) {
			await missingOrChanged(context, transaction, target, expectedVersion)
		}
	})
}

type Columns<Row> = keyof Row & string
type NumericColumn<Row> = { [K in Columns<Row>]: Exclude<Row[K], null> extends number | bigint | string ? K : never }[Columns<Row>]

export interface AggregateSpec<Row> {
	readonly groupBy?: readonly ComparableColumn<Row>[]
	readonly count?: boolean
	readonly sum?: readonly NumericColumn<Row>[]
	readonly min?: readonly ComparableColumn<Row>[]
	readonly max?: readonly ComparableColumn<Row>[]
	readonly where?: (q: ScopedSelect<Row, Row, NoColumns>) => ScopedSelect<Row, unknown, NoColumns>
}

type Listed<S, K extends 'groupBy' | 'sum' | 'min' | 'max'> = S extends { readonly [P in K]: readonly (infer C extends string)[] } ? C : never
type Flat<T> = { [K in keyof T]: T[K] }

/**
 * `count` is a string because Postgres returns a bigint. A sum is a string for integer and numeric columns and a
 * number for floating-point ones; the column type alone cannot tell them apart.
 */
export type AggregateRow<Row, S> = Flat<
	& Pick<Row, Listed<S, 'groupBy'> & keyof Row>
	& (S extends { readonly count: true } ? { readonly count: string } : NoColumns)
	& { readonly [K in Listed<S, 'sum'> as `sum_${K}`]: string | number | null }
	& { readonly [K in Listed<S, 'min'> & keyof Row as `min_${K}`]: Row[K] | null }
	& { readonly [K in Listed<S, 'max'> & keyof Row as `max_${K}`]: Row[K] | null }
>

/** The aggregate spec as it arrives at runtime, where the types may have been defeated. */
interface AggregateInput {
	readonly groupBy?: unknown
	readonly count?: unknown
	readonly sum?: unknown
	readonly min?: unknown
	readonly max?: unknown
}

function aggregateColumns(table: string, shape: TableShape, spec: AggregateInput): AggregateColumns {
	const list = (field: string, value: unknown): string[] => {
		if (value === undefined) {
			return []
		}
		const names = parseList(value, (name) => {
			if (!inSet(shape.visible, name)) {
				throw new QueryRefusedError('unknown_column', `${String(name)} is not a column of ${table} (columns: ${namesOf(shape.visible).join(', ')})`)
			}
			return comparableColumnOf(shape, name, 'aggregates')
		})
		if (names === undefined) {
			throw new QueryRefusedError('invalid_argument', `aggregate ${field} takes a plain array of column names`)
		}
		return names
	}
	const count = spec.count === true
	const columns = { groupBy: list('groupBy', spec.groupBy), count, sum: list('sum', spec.sum), min: list('min', spec.min), max: list('max', spec.max) }
	if (!count && columns.sum.length === 0 && columns.min.length === 0 && columns.max.length === 0) {
		throw new QueryRefusedError('invalid_argument', 'aggregate needs count, sum, min or max')
	}
	return columns
}

function aggregateFilter<Row>(shape: TableShape, where: AggregateSpec<Row>['where']): SelectState | undefined {
	if (where === undefined) {
		return undefined
	}
	if (typeof where !== 'function') {
		throw new QueryRefusedError('invalid_argument', 'aggregate where takes a callback')
	}
	const start = startSelect<Row, NoColumns>(shape)
	const state = finishFilter(where(start), start)
	if (state.columns !== undefined || state.orderBy.length > 0 || state.limit !== undefined || state.offset !== undefined || state.joins.length > 0) {
		throw new QueryRefusedError('invalid_argument', 'aggregate where takes where conditions only')
	}
	return state
}

export async function aggregateRows<Row, O>(
	context: TableContext,
	run: Runner,
	scope: OperationNode | undefined,
	shape: TableShape,
	spec: AggregateSpec<Row>,
): Promise<O[]> {
	if (typeof spec !== 'object' || spec === null) {
		throw new QueryRefusedError('invalid_argument', 'aggregate takes { groupBy, count, sum, min, max, where }')
	}
	const columns = aggregateColumns(context.model.name, shape, spec)
	const filter = aggregateFilter(shape, spec.where)
	// An `in` with an empty list answers what an empty `Within` does, and sends no statement.
	if (scope === undefined || filter?.matchesNone === true) {
		return []
	}
	const dialect = dialectOf(context)
	const conditions = boundConditions(context, context.model, filter?.conditions ?? [])
	const node = aggregateNode(context.model.name, columns, conditions, scope, context.model.dates)
	const rows = await (await run.read()).run<O>(node, guard(context, 'SelectQueryNode', scope))
	const own = rowColumnsOf(context.model)
	const answered = answerRows(dialect, context.model.name, {
		days: aggregated(own.days, columns),
		timestamps: aggregated(own.timestamps, columns),
		booleans: aggregated(own.booleans, columns),
		json: nameSet([]),
		jsonSchemas: freeze({}),
	}, rows)
	return dialect === 'postgres' ? answered : sqliteAggregates(context.model.name, columns, answered)
}

/** The columns of `set` among an aggregate's: a grouped one by its name, and its `min_` and `max_`. */
function aggregated(set: NameSet, columns: AggregateColumns): NameSet {
	const names: string[] = []
	const add = (prefix: string, list: readonly string[]) => {
		for (let index = 0; index < list.length; index++) {
			const name = list[index] ?? ''
			if (inSet(set, name)) {
				names[names.length] = `${prefix}${name}`
			}
		}
	}
	add('', columns.groupBy)
	add('min_', columns.min)
	add('max_', columns.max)
	return nameSet(names)
}

/**
 * An aggregate's numbers as Postgres's driver answers them: `count` as bigint text, and an integral `sum` as text too
 * (Postgres sums an integer as bigint or numeric). SQLite answers both as numbers, and a whole sum of a REAL column is
 * text here where Postgres's float8 sum is a number; `AggregateRow` types a sum as either.
 */
function sqliteAggregates<O>(table: string, columns: AggregateColumns, rows: O[]): O[] {
	const integral = (where: string, value: unknown): unknown => {
		if (typeof value !== 'number' || !Number.isInteger(value)) {
			return value
		}
		if (!isSafeInteger(value)) {
			throw new QueryRefusedError('unexpected_row', `${where} came back as an integer past the safe range, which a number cannot hold exactly`)
		}
		return String(value)
	}
	for (let index = 0; index < rows.length; index++) {
		const row = rows[index]
		if (typeof row !== 'object' || row === null) {
			continue
		}
		if (columns.count) {
			defineValue(row, 'count', integral(`${table}.count`, ownDescriptor(row, 'count')?.value))
		}
		for (let position = 0; position < columns.sum.length; position++) {
			const name = `sum_${columns.sum[position] ?? ''}`
			defineValue(row, name, integral(`${table}.${name}`, ownDescriptor(row, name)?.value))
		}
	}
	return rows
}

/** An insert's row, stamped from its capability, the destination it locks, and what it does on a conflict. */
export interface PreparedInsert {
	readonly row: Map<string, Primitive | null>
	/** The principal the insert acts for: the bound of a reveal through a secondary path is judged against it. */
	readonly writer: string
	/** The `Ref` the insert was given, which an update on a conflict is held through; none in an application table. */
	readonly grant: RefGrant | undefined
	readonly destination: RefGrant | undefined
	readonly conflict: OnConflict | undefined
	/** The insert action's condition when it follows a path: judged in the insert's transaction, on the rows it names. */
	readonly judged: JudgedInsert | undefined
	/** The destination's relations whose `relationWhen` for the insert follows a path: judged on the written row. */
	readonly narrowed: readonly NarrowedInsert[]
}

export interface JudgedInsert {
	readonly action: string
	readonly condition: ConditionModel
}

/** A relation the destination `Ref` holds through, which the inserted table narrows for the insert by a condition with a path. */
export interface NarrowedInsert {
	readonly relation: string
	readonly condition: ConditionModel
}

/**
 * A dimension table's insert over a capability nobody type-checked: into a container (a new UUIDv7 key, the chain from
 * the container's `Ref`), or for a top-level table the object the `Ref` names.
 */
export function prepareDimensionInsert(context: TableContext, target: unknown, values: unknown, options?: unknown): PreparedInsert {
	const scope = dimensionScope(context.model)
	const grant = refGrant(context, target, listDimension(scope), 'insert')
	const row = readValues(values, context.model.insert, 'insert', context.model)
	const conflict = onConflictOf(context, options, [grant.action], row)
	if (scope.container === undefined) {
		// The object does not exist yet; this only refuses a chain the table has no column for.
		linkValues(context.model.name, [{ dimension: scope.dimension, column: scope.key }], grant)
		stampInsert(context, grant, row, scope.key, grant.id)
		const judged = checkInserted(context, [grant.action], grant.principal, row)
		// No destination to check again after the write, so a condition with a path holds nothing here.
		narrowedDestination(context, grant, row, false)
		return { row, writer: grant.principal, grant, destination: undefined, conflict, judged, narrowed: [] }
	}
	stampInsert(context, grant, row, scope.key, uuidv7())
	stampChain(row, linkValues(context.model.name, context.model.chain, grant))
	const judged = checkInserted(context, [grant.action], grant.principal, row)
	const held = narrowedDestination(context, grant, row, true)
	return { row, writer: grant.principal, grant, destination: held.destination, conflict, judged, narrowed: held.narrowed }
}

/** An application table's insert, for an `app` capability of its insert action: a new key, no containment. */
export function prepareApplicationInsert(context: TableContext, capability: unknown, values: unknown, options?: unknown): PreparedInsert {
	const { grant, actions } = appGrant(context, capability, 'insert')
	// Every insert action writes the table's one insert list, so each held one writes all of `values`: only their conditions differ.
	const row = readValues(values, context.model.insert, 'insert', context.model)
	// Only an insert action that also updates may update on a conflict: never one action's insert with another's update.
	const declared = onConflictOf(context, options, actions, row)
	stampInsert(context, grant, row, keyOf(context.model), uuidv7())
	const conflict = declared?.mode === 'update' ? upsertingActions(context.model, declared, row) : declared
	const judged = checkInserted(context, conflict?.mode === 'update' ? conflict.actions : actions, grant.principal, row)
	return { row, writer: grant.principal, grant: undefined, destination: undefined, conflict, judged, narrowed: [] }
}

/**
 * An upsert under several actions that each insert and update: only those whose own condition admits the inserted row
 * may update the conflicting one, so the update runs under an action whose insert alone was allowed. A condition that
 * follows a path is judged only in the transaction, after the update chose its actions, so several such are refused.
 */
function upsertingActions(model: TableModel, conflict: OnConflict, row: ReadonlyMap<string, Primitive | null>): OnConflict {
	if (conflict.actions.length < 2) {
		return conflict
	}
	const now = new Date()
	const admitting: string[] = []
	for (let index = 0; index < conflict.actions.length; index++) {
		const action = conflict.actions[index] ?? ''
		const condition = ownEntry(model.when, action)
		if (condition !== undefined && readPaths(condition).length > 0) {
			throw new CapabilityError(
				'unenforceable',
				`an insert into ${model.name} that updates on a conflict under ${
					conflict.actions.join(', ')
				} would pair a condition that follows a path with another action's: upsert from an endpoint of one of them`,
			)
		}
		if (condition === undefined || rowSatisfies(condition, row, now)) {
			admitting[admitting.length] = action
		}
	}
	// None admits the row: keep them all, and the insert's own check refuses it.
	return admitting.length === 0
		? conflict
		: freeze({ columns: conflict.columns, mode: conflict.mode, updates: conflict.updates, actions: freeze(admitting) })
}

/** A child table's insert under the parent its `Ref` names, whose chain is checked against the database. */
export function prepareChildInsert(context: TableContext, parent: unknown, values: unknown, options?: unknown): PreparedInsert {
	const scope = childScope(context)
	const grant = refGrant(context, parent, scope.parent.dimension, 'insert')
	const row = readValues(values, context.model.insert, 'insert', context.model)
	const conflict = onConflictOf(context, options, [grant.action], row)
	stampInsert(context, grant, row, scope.key, uuidv7())
	stampChain(row, linkValues(context.model.name, context.model.chain, grant))
	const judged = checkInserted(context, [grant.action], grant.principal, row)
	const held = narrowedDestination(context, grant, row, true)
	return { row, writer: grant.principal, grant, destination: held.destination, conflict, judged, narrowed: held.narrowed }
}

const DAY_MS = 86_400_000

/**
 * An inserted row as its insert action's condition judges it, on its final values, and, for a relation source, within
 * its delegation bound: a row naming the inserting principal only with `assign.self`, an expiry at most `maxDays`
 * ahead. Its node is the inserting Ref's, stamped above, so a row confers only where its writer acts. A condition
 * that follows a path is answered for the transaction to judge.
 */
function checkInserted(
	context: TableContext,
	actions: readonly string[],
	principal: string,
	row: ReadonlyMap<string, Primitive | null>,
): JudgedInsert | undefined {
	const model = context.model
	const now = new Date()
	const judged = insertCondition(model, actions, row, now)
	for (let index = 0; index < model.confers.length; index++) {
		const source = model.confers[index]
		if (source === undefined) {
			continue
		}
		const assign = source.assign
		if (assign === undefined) {
			throw new CapabilityError('undeclared_operation', `${model.name} confers ${source.relation} and states no assign, so no handler inserts a row`)
		}
		// A principal through a path is resolved in the insert's transaction (`checkPrincipalAssign`).
		if (!assign.self && source.principalPath === undefined && row.get(source.principal) === principal) {
			throw new ConflictError(`a row of ${model.name} names its writer in ${source.relation}, which assign.self does not allow`)
		}
		if (assign.maxDays !== undefined && source.expires !== undefined) {
			const value = row.get(source.expires)
			const until = value instanceof Date ? value.getTime() : typeof value === 'string' ? Date.parse(value) : Number.NaN
			if (Number.isNaN(until) || until > now.getTime() + assign.maxDays * DAY_MS) {
				throw new ConflictError(
					`a row of ${model.name} confers ${source.relation} until ${source.expires}, at most ${assign.maxDays} days ahead`,
				)
			}
		}
	}
	return judged
}

/**
 * The insert actions' condition on the row, as one role holding `actions` is narrowed: a row any of them admits passes,
 * and one without a condition admits every row. A pathless condition is judged here; one that follows a path is
 * answered for the transaction to judge, which holds one such condition only, so several are refused.
 */
function insertCondition(
	model: TableModel,
	actions: readonly string[],
	row: ReadonlyMap<string, Primitive | null>,
	now: Date,
): JudgedInsert | undefined {
	const pathed: JudgedInsert[] = []
	for (let index = 0; index < actions.length; index++) {
		const action = actions[index]
		if (action === undefined) continue
		const condition = ownEntry(model.when, action)
		if (condition === undefined) {
			return undefined
		}
		if (readPaths(condition).length > 0) {
			pathed[pathed.length] = { action, condition }
		} else if (rowSatisfies(condition, row, now)) {
			return undefined
		}
	}
	const [only, ...more] = pathed
	if (only === undefined) {
		throw new ConflictError(`the row is outside what ${actions.join(' or ')} inserts into ${model.name}`)
	}
	if (more.length > 0) {
		throw new CapabilityError(
			'unenforceable',
			`an insert into ${model.name} under ${
				actions.join(', ')
			} would be judged by several conditions that follow paths: insert from an endpoint of one of them`,
		)
	}
	return only
}

/**
 * The destination `Ref` an insert locks, without the relations the inserted table's `relationWhen` narrows for the insert
 * and the written row fails: a pathless condition judged here, on the row's final values; one with a path answered for
 * the transaction to judge (`judgeNarrowed`), or, without a destination to check again (`defer` false), held to fail. A Ref held by nothing else then is refused (409): the relation's membership
 * is never judged on the written row, so the row never counts towards its own insert.
 */
function narrowedDestination(
	context: TableContext,
	grant: RefGrant,
	row: ReadonlyMap<string, Primitive | null>,
	defer: boolean,
): { readonly destination: RefGrant; readonly narrowed: readonly NarrowedInsert[] } {
	const now = new Date()
	const kept: RelationHold[] = []
	const narrowed: NarrowedInsert[] = []
	for (let index = 0; index < grant.relations.length; index++) {
		const hold = grant.relations[index]
		if (hold === undefined) continue
		const relation = hold.relation
		const condition = relationCondition(context.model, relation, grant.action)
		const pathed = condition !== undefined && readPaths(condition).length > 0
		if (condition !== undefined && pathed && defer && !judgesRelation(narrowed, relation)) {
			narrowed[narrowed.length] = { relation, condition }
		}
		if (condition === undefined || (pathed ? defer : rowSatisfies(condition, row, now))) {
			kept[kept.length] = hold
		}
	}
	if (kept.length === grant.relations.length) {
		return { destination: grant, narrowed }
	}
	if (kept.length === 0 && grant.revealing.length === 0 && grant.paths.length === 0) {
		throw new ConflictError(`the row is outside what ${grant.action} inserts into ${context.model.name} through its relations`)
	}
	return { destination: { ...grant, relations: kept }, narrowed }
}

/** Whether `narrowed` already judges `relation`: two holds of one relation are judged once. */
function judgesRelation(narrowed: readonly NarrowedInsert[], relation: string): boolean {
	for (let index = 0; index < narrowed.length; index++) {
		if (narrowed[index]?.relation === relation) return true
	}
	return false
}

/**
 * What held an insert's destination before the write, apart from the relations narrowed by a path: the rest of the
 * `Ref`, and, with several such relations, each of them alone. Decided before the row exists, so it never counts it.
 */
interface NarrowedHolds {
	readonly rest: boolean
	readonly alone: readonly string[]
}

/** `NarrowedHolds` of a prepared insert, locked `for share` in its transaction before the write; `undefined` with nothing narrowed. */
async function narrowedHolds(
	transaction: Session,
	context: TableContext,
	prepared: Pick<PreparedInsert, 'destination' | 'narrowed'> | undefined,
	paths?: PathRule,
): Promise<NarrowedHolds | undefined> {
	const destination = prepared?.destination
	if (prepared === undefined || destination === undefined || prepared.narrowed.length === 0) {
		return undefined
	}
	const relations: string[] = []
	for (let index = 0; index < prepared.narrowed.length; index++) {
		const entry = prepared.narrowed[index]
		if (entry !== undefined) relations[relations.length] = entry.relation
	}
	const rest = await heldBy(transaction, context, { ...destination, relations: holdsBesides(destination.relations, relations) }, paths)
	const alone: string[] = []
	// One narrowed relation that passes leaves the destination as `lockDestination` found it; only with several may it be another's.
	for (let index = 0; relations.length > 1 && index < relations.length; index++) {
		const relation = relations[index] ?? ''
		const holds: RelationHold[] = []
		for (let position = 0; position < destination.relations.length; position++) {
			const hold = destination.relations[position]
			if (hold !== undefined && hold.relation === relation) holds[holds.length] = hold
		}
		if (await heldBy(transaction, context, { ...destination, relations: holds, revealing: [], paths: [] }, paths)) alone[alone.length] = relation
	}
	return { rest, alone }
}

/** Whether `grant` holds the destination: with no part left, never. */
async function heldBy(transaction: Session, context: TableContext, grant: RefGrant, paths?: PathRule): Promise<boolean> {
	if (grant.relations.length === 0 && grant.revealing.length === 0 && grant.paths.length === 0) {
		return false
	}
	return await destinationHeld(transaction, context, grant, paths)
}

/**
 * The destination's relations whose condition for the insert follows a path, judged on the row just written as
 * `judgeInserted` judges `when`. When the row fails one, the insert stands only on what held the destination before the
 * write without it (`before`): the rest of the `Ref`, or a narrowed relation the row meets that held it alone. Otherwise
 * the transaction fails with a 409.
 */
async function judgeNarrowed(
	transaction: Session,
	context: TableContext,
	prepared: Pick<PreparedInsert, 'destination' | 'narrowed'> | undefined,
	before: NarrowedHolds | undefined,
	key: Primitive | null | undefined,
): Promise<void> {
	const destination = prepared?.destination
	if (prepared === undefined || destination === undefined || before === undefined) {
		return
	}
	let failed = false
	let held = before.rest
	for (let index = 0; index < prepared.narrowed.length; index++) {
		const entry = prepared.narrowed[index]
		if (entry === undefined) continue
		if (!(await rowMeets(transaction, context, destination.action, entry.condition, key))) {
			failed = true
		} else if (includes(before.alone, entry.relation)) {
			held = true
		}
	}
	if (failed && !held) {
		transaction.fail()
		throw new ConflictError(`the row is outside what ${destination.action} inserts into ${context.model.name} through its relations`)
	}
}

/**
 * An insert's condition that follows a path, judged on the row just written, in its transaction. The database has then
 * held the row's foreign keys, so a path reads only the rows they name in the row's tenant. Every row each read path
 * reaches is locked `FOR SHARE` first (a `some`'s rows: every row naming the row it reached), so none changes or goes
 * before the commit; then the condition is judged as a read of the row judges it. A refused row fails the transaction,
 * so it commits nothing even when the handler catches the refusal.
 */
async function judgeInserted(
	transaction: Session,
	context: TableContext,
	judged: JudgedInsert | undefined,
	key: Primitive | null | undefined,
): Promise<void> {
	if (judged === undefined) {
		return
	}
	if (!(await rowMeets(transaction, context, judged.action, judged.condition, key))) {
		transaction.fail()
		throw new ConflictError(`the row is outside what ${judged.action} inserts into ${context.model.name}`)
	}
}

/**
 * Whether the row just written meets `condition`, in the insert's transaction: every row each of its paths reaches is
 * locked `FOR SHARE` first, then the condition is judged as a read of the row judges it.
 */
async function rowMeets(
	transaction: Session,
	context: TableContext,
	action: string,
	condition: ConditionModel,
	key: Primitive | null | undefined,
): Promise<boolean> {
	const model = context.model
	if (key === undefined || key === null) {
		throw new QueryRefusedError('unexpected_row', `an insert into ${model.name} judged by ${action} has no key`)
	}
	const paths = readPaths(condition)
	for (let index = 0; index < paths.length; index++) {
		const steps = paths[index] ?? []
		// The rows a path reaches, step by step from the inserted row; each statement admits the columns it walks.
		let reached = subquery(model.name, steps[0]?.from ?? '', equals(model.name, keyOf(model), key))
		const walked: Record<string, string[]> = { [model.name]: [steps[0]?.from ?? ''] }
		for (let position = 0; position < steps.length; position++) {
			const step = steps[position]
			if (step === undefined) continue
			const scope = BinaryOperationNode.create(column(step.table, step.to), OperatorNode.create('in'), reached)
			await transaction.run(lockNode(step.table, step.to, scope), {
				root: 'SelectQueryNode',
				table: step.table,
				joins: {},
				scope,
				lock: 'share',
				subqueries: withColumns(context.subqueries, walked),
			})
			const next = steps[position + 1]
			if (next !== undefined) {
				reached = subquery(step.table, next.from, scope)
				walked[step.table] = [...(walked[step.table] ?? []), next.from]
			}
		}
	}
	const scope = AndNode.create(equals(model.name, keyOf(model), key), ParensNode.create(conditionNode(model.name, condition, new Date())))
	const rows = await transaction.run(locateNode(model.name, [keyOf(model)], scope), {
		root: 'SelectQueryNode',
		table: model.name,
		joins: {},
		scope,
		subqueries: context.subqueries,
	})
	return rows.length > 0
}

/** `admitted` with `more` added: the columns one statement the layer builds may select in its subqueries. */
function withColumns(
	admitted: Readonly<Record<string, readonly string[]>>,
	more: Readonly<Record<string, readonly string[]>>,
): Readonly<Record<string, readonly string[]>> {
	const merged: Record<string, readonly string[]> = { ...admitted }
	const tables = ownKeys(more)
	for (let index = 0; index < tables.length; index++) {
		const table = tables[index] ?? ''
		setOwn(merged, table, [...(ownEntry(admitted, table) ?? []), ...(ownEntry(more, table) ?? [])])
	}
	return merged
}

/** Writes each chain column the destination `Ref` settles into an insert's row. */
function stampChain(row: Map<string, Primitive | null>, values: readonly LinkValue[]): void {
	for (let index = 0; index < values.length; index++) {
		const entry = values[index]
		if (entry !== undefined) {
			row.set(entry.link.column, entry.value)
		}
	}
}

/** A prepared insert, with its conflict handling when the caller named one. */
export function insertPrepared(context: TableContext, run: Runner, prepared: PreparedInsert): Promise<Readonly<Record<string, unknown>>> {
	const conflict = prepared.conflict
	if (conflict === undefined) {
		return insertRow(context, run, prepared.row, prepared)
	}
	return run.write(async (transaction) => {
		if (prepared.destination !== undefined) {
			await lockDestination(transaction, context, prepared.destination)
		}
		const before = await narrowedHolds(transaction, context, prepared)
		await checkPrincipalAssign(transaction, context, prepared.writer, prepared.row)
		await checkRevealAssign(transaction, context, prepared.writer, prepared.row)
		await checkMemberRevealAssign(transaction, context, prepared.writer, prepared.row)
		await checkPathWriters(transaction, context, prepared.writer, prepared.row)
		const written = await insertOnConflict(context, run, transaction, prepared.row, conflict, prepared.grant)
		// A conflict writes no new row: `nothing` reads none, and `update` is judged on the stored row.
		if (written['inserted'] === true) {
			await judgeInserted(transaction, context, prepared.judged, prepared.row.get(keyOf(context.model)))
			await judgeNarrowed(transaction, context, prepared, before, prepared.row.get(keyOf(context.model)))
		}
		return written
	})
}

/**
 * A source row whose principal its path's table holds, under `assign.self`: without it, the insert is refused while the
 * row its column names there names the writer. That row is locked `FOR SHARE` first, so it keeps its principal and
 * stays until the commit. One lock and one guarded select per such source, in the insert's transaction.
 */
async function checkPrincipalAssign(
	transaction: Session,
	context: TableContext,
	writer: string,
	row: ReadonlyMap<string, Primitive | null>,
): Promise<void> {
	const model = context.model
	for (let index = 0; index < model.confers.length; index++) {
		const source = model.confers[index]
		const path = source?.principalPath
		const value = source === undefined ? undefined : row.get(source.principal)
		if (source === undefined || path === undefined || source.assign === undefined || source.assign.self || value === undefined || value === null) {
			continue
		}
		const keyed = equals(path.table, path.key, value)
		await transaction.run(lockNode(path.table, path.key, keyed), { root: 'SelectQueryNode', table: path.table, joins: {}, scope: keyed, lock: 'share' })
		const named = allOf([keyed, equals(path.table, path.column, writer)])
		const rows = await transaction.run(locateNode(path.table, [path.key], named), {
			root: 'SelectQueryNode',
			table: path.table,
			joins: {},
			scope: named,
		})
		if (rows.length > 0) {
			throw new ConflictError(
				`a row of ${model.name} names its writer in ${source.relation} through ${source.principal}, which assign.self does not allow`,
			)
		}
	}
}

/**
 * An inserted row whose `readThrough` column a reveal matches through, under the reveal's `assign`: without `self`, the
 * insert is refused while its writer holds the reveal's relation at the node the column names, or at the ancestor of it
 * the relation is at. One guarded select per such reveal, in the insert's transaction.
 */
async function checkRevealAssign(
	transaction: Session,
	context: TableContext,
	writer: string,
	row: ReadonlyMap<string, Primitive | null>,
): Promise<void> {
	const model = context.model
	const now = new Date()
	for (let index = 0; index < model.reveals.length; index++) {
		const reveal = model.reveals[index]
		const path = reveal?.path
		const value = path === undefined ? undefined : row.get(path.column)
		if (reveal === undefined || path === undefined || reveal.assign === undefined || reveal.assign.self || typeof value !== 'string') continue
		const source = relationSource(context.relations, reveal.relation)
		const tests: OperationNode[] = []
		const rest: OperationNode[] = [...activeRow(source, now)]
		if (source.dimension === path.dimension) {
			tests[tests.length] = equals(source.table, source.node, value)
		} else {
			const link = linkOf(path.chain, source.dimension)
			if (link === undefined) continue
			const above = subquery(path.table, link.column, equals(path.table, path.key, value))
			rest.unshift(BinaryOperationNode.create(column(source.table, source.node), OperatorNode.create('in'), above))
		}
		// The principal test comes last: an equality, or a path's membership after the node's equality.
		tests[tests.length] = namesPrincipal(source, writer)
		const address = allOf(tests)
		const scope = rest.length === 0 ? address : AndNode.create(address, ParensNode.create(allOf(rest)))
		const rows = await transaction.run(locateNode(source.table, [source.node], scope), {
			root: 'SelectQueryNode',
			table: source.table,
			joins: {},
			scope,
			subqueries: context.subqueries,
		})
		if (rows.length > 0) {
			throw new ConflictError(
				`a row of ${model.name} names in ${path.column} a node where its writer holds ${reveal.relation}, which the reveal's assign.self does not allow`,
			)
		}
	}
}

/**
 * An inserted row whose path column a member reveal matches through, under the reveal's `assign`: without `self`, the
 * insert is refused while its writer holds a grant the reveal counts (one of its actions, at the node itself) at the
 * node the column names. The grants are the request's own; the database compares them with the node's key, so every
 * spelling of a key it reads as one (a `uuid`) is that node. Work with no request caller has none to judge, and is
 * refused.
 */
async function checkMemberRevealAssign(
	transaction: Session,
	context: TableContext,
	writer: string,
	row: ReadonlyMap<string, Primitive | null>,
): Promise<void> {
	const model = context.model
	const authority = runtimeOf(context.connection).capabilities
	for (let index = 0; index < model.memberReveals.length; index++) {
		const reveal = model.memberReveals[index]
		const path = reveal?.path
		const value = path === undefined ? undefined : row.get(path.column)
		if (reveal === undefined || path === undefined || reveal.assign === undefined || reveal.assign.self || value === undefined || value === null) {
			continue
		}
		for (let position = 0; position < reveal.actions.length; position++) {
			const action = reveal.actions[position] ?? ''
			const standing = authority.standing?.(path.dimension, action)
			if (standing === undefined || standing.principal !== writer) {
				throw new ConflictError(
					`a row of ${model.name} names in ${path.column} a ${path.dimension} its member reveal reveals to, and its writer's grants cannot be judged under assign without self: work with no request caller`,
				)
			}
			if (standing.values === 'all' || standing.values.length === 0) continue
			const scope = AndNode.create(equals(path.table, path.key, value), inList(path.table, path.key, standing.values))
			const rows = await transaction.run(locateNode(path.table, [path.key], scope), {
				root: 'SelectQueryNode',
				table: path.table,
				joins: {},
				scope,
			})
			if (rows.length > 0) {
				throw new ConflictError(
					`a row of ${model.name} names in ${path.column} a ${path.dimension} where its writer holds a grant the member reveal counts, which the reveal's assign.self does not allow`,
				)
			}
		}
	}
}

/**
 * An inserted row's path column that hands out actions (`writeThrough`): its writer must hold every one of them at the
 * node the column names, as a grant there or above it, a relation row naming it there (of a relation no `relationWhen`
 * narrows for the action), or a revealing row. The node's
 * row is locked `FOR SHARE` first, so it stays where it lies until the commit, and so is each row the writer holds it
 * through; IAM grants are the request's own. Judged before the insert, so the inserted row never counts. A writer
 * outside the bound, or work with no caller, is a 409 and nothing is written.
 */
async function checkPathWriters(
	transaction: Session,
	context: TableContext,
	writer: string,
	row: ReadonlyMap<string, Primitive | null>,
): Promise<void> {
	const model = context.model
	const authority = runtimeOf(context.connection).capabilities
	for (let index = 0; index < context.writers.length; index++) {
		const bound = context.writers[index]
		const value = bound === undefined ? undefined : row.get(bound.path.column)
		if (bound === undefined || value === undefined || value === null) continue
		const { path, owner } = bound
		const refused = (action: string) =>
			new ConflictError(
				`a row of ${model.name} names in ${path.column} a ${path.dimension} where its writer does not hold ${action}, which the path hands out (writeThrough)`,
			)
		const keyed = equals(owner.name, keyOf(owner), value)
		const locked = await transaction.run(lockNode(owner.name, keyOf(owner), keyed), {
			root: 'SelectQueryNode',
			table: owner.name,
			joins: {},
			scope: keyed,
			lock: 'share',
		})
		const chain = locked.length === 0 ? null : await chainOf(owner, transaction, String(value))
		for (let position = 0; position < bound.actions.length; position++) {
			const action = bound.actions[position] ?? ''
			const standing = authority.standing?.(path.dimension, action)
			if (chain === null || standing === undefined || standing.principal !== writer) throw refused(action)
			if (holdsByGrant(standing, String(value), chain)) continue
			const holding: RefGrant = {
				kind: 'ref',
				dimension: path.dimension,
				action,
				principal: writer,
				id: String(value),
				chain,
				relations: unnarrowed(context.relations, standing.relations, action),
				revealing: standing.revealing,
				paths: [],
			}
			if (!(await holdingRowLocked(transaction, context, holding))) throw refused(action)
		}
	}
}

/**
 * Of `relations`, those no table's `relationWhen` narrows for `action`: a relation that holds the action on some rows only
 * does not bound a writer who hands it out at a node.
 */
function unnarrowed(relations: RelationSources, held: readonly RelationHold[], action: string): readonly RelationHold[] {
	const kept: RelationHold[] = []
	for (let index = 0; index < held.length; index++) {
		const hold = held[index]
		if (hold !== undefined && !includes(knownRelation(relations, hold.relation).narrowed, action)) kept[kept.length] = hold
	}
	return kept
}

/** Whether `standing`'s grants hold its action at `node`: everywhere, there, or at a container `chain` places it in. */
function holdsByGrant(standing: WithinGrant, node: string, chain: ReadonlyMap<string, string>): boolean {
	if (standing.values === 'all' || includes(standing.values, node)) {
		return true
	}
	for (let index = 0; index < standing.containers.length; index++) {
		const container = standing.containers[index]
		const at = container === undefined ? undefined : chain.get(container.dimension)
		if (container !== undefined && at !== undefined && includes(container.values, at)) return true
	}
	return false
}

/** `DimensionTable.insert` over a capability nobody type-checked; the table probe of `@fabrika/db/testing` calls it too. */
export function insertIntoDimension<O>(context: TableContext, run: Runner, target: unknown, values: unknown): Promise<O> {
	const prepared = prepareDimensionInsert(context, target, values)
	return insertRow(context, run, prepared.row, prepared)
}

/** An application table's insert, for an `app` capability of its insert action. */
export function insertIntoApplication<O>(context: TableContext, run: Runner, capability: unknown, values: unknown): Promise<O> {
	const prepared = prepareApplicationInsert(context, capability, values)
	return insertRow(context, run, prepared.row, prepared)
}

/** `ChildTable.insert` over a capability nobody type-checked. */
export function insertIntoChild<O>(context: TableContext, run: Runner, parent: unknown, values: unknown): Promise<O> {
	const prepared = prepareChildInsert(context, parent, values)
	return insertRow(context, run, prepared.row, prepared)
}

type ReadAction<P, T> = ActionOf<P, T, 'read'>
type Row<DB, P, T> = PolicyRow<DB, P, T>
type Joinable<DB, P, T> = JoinableChildren<DB, P, T>
type ParentDimension<P, T> = DimensionOf<P, ParentOf<P, T>>

/** The table handle of a dimension table: every entry point takes a `Ref` or a `Within`. */
export class DimensionTable<DB, P, T extends string> {
	readonly #context: TableContext
	readonly #types: { readonly db?: DB; readonly policies?: P; readonly table?: T } = {}

	constructor(context: TableContext) {
		this.#context = context
		Object.freeze(this)
	}

	async select<S>(
		within: Within<ListDimensionOf<P, T>, ReadAction<P, T>>,
		build: (q: ScopedSelect<Row<DB, P, T>, Row<DB, P, T>, Joinable<DB, P, T>>) => ScopedSelect<Row<DB, P, T>, S, Joinable<DB, P, T>>,
	): Promise<S[]> {
		const context = this.#context
		const scope = dimensionListPredicate(context, within, 'read')
		const start = startSelect<Row<DB, P, T>, Joinable<DB, P, T>>(context.shape)
		const state = finishSelect(build(start), start)
		return selectRows<S>(context, scope, state, heldAction(context, within))
	}

	async get(ref: Ref<DimensionOf<P, T>, ReadAction<P, T>>): Promise<Row<DB, P, T>> {
		return selectOne(this.#context, storeRunner(this.#context), objectPredicate(this.#context, ref, 'read'))
	}

	/**
	 * Into a container (the key is a new UUIDv7, the chain comes from the container's Ref and is checked against
	 * the database), or for a top-level table the object the `Ref` names. Answers an acknowledgement, not the row.
	 */
	async insert(target: Ref<ListDimensionOf<P, T>, ActionOf<P, T, 'insert'>>, values: InsertValues<DB, P, T>): Promise<Acknowledgement<P, T>> {
		return insertIntoDimension(this.#context, storeRunner(this.#context), target, values)
	}

	async update(
		ref: Ref<DimensionOf<P, T>, ActionOf<P, T, 'update'>>,
		values: UpdateValues<DB, P, T>,
		...options: VersionArguments<P, T>
	): Promise<Acknowledgement<P, T>> {
		const context = this.#context
		const scope = objectPredicate(context, ref, 'update')
		const changes = readValues(values, context.model.update, 'update', context.model)
		return updateRow(context, storeRunner(context), addressed(scope), changes, versionArgument(context, options))
	}

	async remove(ref: Ref<DimensionOf<P, T>, ActionOf<P, T, 'delete'>>): Promise<void> {
		const context = this.#context
		await removeRow(context, storeRunner(context), addressed(objectPredicate(context, ref, 'delete')))
	}

	/**
	 * Moves the object to another container: the delete action at the source, the insert action at the target,
	 * whose chain is checked against the database. Every chain column changes; children that copy them follow
	 * through `ON UPDATE CASCADE` on their composite foreign key. The moved row is judged by the insert action's
	 * condition and by the `relationWhen` of each relation the target holds through, as an insert into the target is.
	 * Answers the acknowledgement and the new chain.
	 */
	async move(
		ref: Ref<DimensionOf<P, T>, ActionOf<P, T, 'delete'>>,
		to: Ref<ContainerOf<P, T>, ActionOf<P, T, 'insert'>>,
	): Promise<MoveAcknowledgement<P, T>> {
		const context = this.#context
		const container = dimensionScope(context.model).container
		if (container === undefined) {
			throw new CapabilityError('table_kind', `${context.model.name} has no container to move between`)
		}
		if (delegates(context.model)) {
			throw new CapabilityError(
				'table_kind',
				`${context.model.name} hands out access, so a row is never moved: insert a new one`,
			)
		}
		// A move rewrites containment, which a grant at a node a path names gives no standing in: both Refs follow containment.
		const target = refGrant(context, to, container.dimension, 'insert')
		if (refGrant(context, ref, dimensionScope(context.model).dimension, 'delete').paths.length > 0 || target.paths.length > 0) {
			throw new CapabilityError(
				'unenforceable',
				`a Ref held through a secondary path never moves a row of ${context.model.name}: a move follows containment`,
			)
		}
		const scope = objectPredicate(context, ref, 'delete', noPath)
		const values = linkValues(context.model.name, context.model.chain, target)
		const changes = new Map<string, Primitive | null>()
		stampChain(changes, values)
		const chain: Record<string, string> = {}
		for (let index = 0; index < values.length; index++) {
			const entry = values[index]
			if (entry !== undefined) {
				setOwn(chain, entry.link.dimension, entry.value)
			}
		}
		const condition = ownEntry(context.model.when, target.action)
		const narrowed: NarrowedInsert[] = []
		for (let index = 0; index < target.relations.length; index++) {
			const relation = target.relations[index]?.relation ?? ''
			const narrowing = relationCondition(context.model, relation, target.action)
			if (narrowing !== undefined && !judgesRelation(narrowed, relation)) narrowed[narrowed.length] = { relation, condition: narrowing }
		}
		const judged = condition === undefined ? undefined : { action: target.action, condition }
		const moved: MovedRow = { destination: target, judged, narrowed }
		const acknowledged = await updateRow<Acknowledgement<P, T>>(context, storeRunner(context), addressed(scope), changes, undefined, moved)
		return { ...acknowledged, chain }
	}

	async aggregate<const S extends AggregateSpec<Row<DB, P, T>>>(
		within: Within<ListDimensionOf<P, T>, ReadAction<P, T>>,
		spec: S,
	): Promise<AggregateRow<Row<DB, P, T>, S>[]> {
		return aggregateRows(this.#context, storeRunner(this.#context), dimensionListPredicate(this.#context, within, 'read'), this.#context.shape, spec)
	}
}
Object.freeze(DimensionTable.prototype)

/** The scope a child list is reached through: one parent object, or the parent's list dimension. */
export type ChildListScope<P, T> =
	| Ref<ParentDimension<P, T>, ReadAction<P, T>>
	| Within<ListDimensionOf<P, ParentOf<P, T>>, ReadAction<P, T>>

/** The table handle of a child table: one row is addressed by its parent's `Ref` and its own key. */
export class ChildTable<DB, P, T extends string> {
	readonly #context: TableContext
	readonly #types: { readonly db?: DB; readonly policies?: P; readonly table?: T } = {}

	constructor(context: TableContext) {
		this.#context = context
		Object.freeze(this)
	}

	async select<S>(
		scope: ChildListScope<P, T>,
		build: (q: ScopedSelect<Row<DB, P, T>, Row<DB, P, T>, NoColumns>) => ScopedSelect<Row<DB, P, T>, S, NoColumns>,
	): Promise<S[]> {
		const context = this.#context
		const predicate = childListPredicate(context, scope, 'read')
		const start = startSelect<Row<DB, P, T>, NoColumns>(context.shape)
		const state = finishSelect(build(start), start)
		return selectRows<S>(context, predicate, state, heldAction(context, scope))
	}

	async get(parent: Ref<ParentDimension<P, T>, ReadAction<P, T>>, key: string): Promise<Row<DB, P, T>> {
		return selectOne(this.#context, storeRunner(this.#context), childObjectPredicate(this.#context, parent, key, 'read'))
	}

	/** Under the parent the Ref names, whose chain is checked against the database. Answers an acknowledgement. */
	async insert(parent: Ref<ParentDimension<P, T>, ActionOf<P, T, 'insert'>>, values: InsertValues<DB, P, T>): Promise<Acknowledgement<P, T>> {
		return insertIntoChild(this.#context, storeRunner(this.#context), parent, values)
	}

	async update(
		parent: Ref<ParentDimension<P, T>, ActionOf<P, T, 'update'>>,
		key: string,
		values: UpdateValues<DB, P, T>,
		...options: VersionArguments<P, T>
	): Promise<Acknowledgement<P, T>> {
		const context = this.#context
		const scope = childObjectPredicate(context, parent, key, 'update')
		const changes = readValues(values, context.model.update, 'update', context.model)
		return updateRow(context, storeRunner(context), addressed(scope), changes, versionArgument(context, options))
	}

	async remove(parent: Ref<ParentDimension<P, T>, ActionOf<P, T, 'delete'>>, key: string): Promise<void> {
		const context = this.#context
		await removeRow(context, storeRunner(context), addressed(childObjectPredicate(context, parent, key, 'delete')))
	}

	async aggregate<const S extends AggregateSpec<Row<DB, P, T>>>(scope: ChildListScope<P, T>, spec: S): Promise<AggregateRow<Row<DB, P, T>, S>[]> {
		return aggregateRows(this.#context, storeRunner(this.#context), childListPredicate(this.#context, scope, 'read'), this.#context.shape, spec)
	}
}
Object.freeze(ChildTable.prototype)

/**
 * The runner of `@fabrika/db/testing`'s probe: a store's own, with a file binding of its own, and `held`, which turns
 * each stored file's id in a file column of `values` into a reference the probe holds. The probe writes the file the
 * isolation fixture seeded as a handler writes a reference it read; an id of no stored file stays an id, and is refused.
 */
function probeRunner(context: TableContext): { readonly run: Runner; readonly held: (values: unknown) => Promise<unknown> } {
	const holder = {}
	const run: Runner = { ...storeRunner(context), files: { holder, request: 'probe', graceMs: 1, scans: () => false } }
	const held = async (values: unknown): Promise<unknown> => {
		const columns = ownKeys(context.model.files)
		if (columns.length === 0 || typeof values !== 'object' || values === null) {
			return values
		}
		const ids = columns.flatMap((column) => {
			const value: unknown = ownDescriptor(values, column)?.value
			return typeof value === 'string' ? [value] : []
		})
		const metadata = ids.length === 0 ? new Map() : await storedFilesMetadata(await run.read(), ids)
		const copy = { ...values }
		for (const column of columns) {
			const value: unknown = ownDescriptor(values, column)?.value
			const meta = typeof value === 'string' ? metadata.get(value) : undefined
			if (meta !== undefined) {
				defineValue(copy, column, fileReference(meta, holder, true))
			}
		}
		return copy
	}
	return { run, held }
}

/**
 * One table's operations without the store types, for `@fabrika/db/testing` only: the policy isolation kit addresses
 * a table by name. Every runtime check of a store applies; a child row is addressed by its parent's capability and
 * `key`, a dimension row by its capability alone.
 */
export interface TableProbe {
	readonly mode: 'dimension' | 'child' | 'app'
	get(capability: unknown, key?: string): Promise<Readonly<Record<string, unknown>>>
	select(capability: unknown): Promise<readonly Readonly<Record<string, unknown>>[]>
	/** `aggregate(capability, { count: true })`; zero rows when the capability reaches none. */
	count(capability: unknown): Promise<string>
	/** `aggregate(capability, { groupBy: columns, count: true })`: the values of `columns` in each group, and its count. */
	group(capability: unknown, columns: readonly string[]): Promise<readonly Readonly<Record<string, unknown>>[]>
	insert(capability: unknown, values: unknown): Promise<unknown>
	update(capability: unknown, key: string | undefined, values: unknown, expectVersion?: number): Promise<unknown>
	remove(capability: unknown, key?: string): Promise<void>
}

function probeOf(context: TableContext): TableProbe {
	const child = context.model.scope.mode === 'child'
	const object = (capability: unknown, key: string | undefined, operation: Operation): OperationNode => {
		if (child) {
			return childObjectPredicate(context, capability, key, operation)
		}
		if (key !== undefined) {
			throw new QueryRefusedError('row_address', `a ${context.model.name} row is addressed by its Ref alone`)
		}
		return objectPredicate(context, capability, operation)
	}
	const app = (capability: unknown): boolean => runtimeOf(context.connection).capabilities.resolve(capability).kind === 'app'
	// An `app` capability reads every row through ctx.db.app: its rows with appRead, its counts with appCount too.
	const list = (capability: unknown, reach: AppReach): OperationNode | undefined => {
		if (app(capability)) {
			return appRecordPredicate(context, capability, reach)
		}
		return child ? childListPredicate(context, capability, 'read') : dimensionListPredicate(context, capability, 'read')
	}
	// A capability reads the columns of its own action, as ctx.db does; an `app` one those its reaching actions read alone.
	const visible = (capability: unknown): readonly string[] =>
		app(capability)
			? visibleThrough(context.model, appRecordRead(context, capability, 'rows').reach)
			: visibleFor(context.model, heldAction(context, capability))
	const { run, held } = probeRunner(context)
	return freeze({
		mode: child ? 'child' : 'dimension',
		get: async (capability: unknown, key?: string) => selectOne<Readonly<Record<string, unknown>>>(context, run, object(capability, key, 'read')),
		select: async (capability: unknown) => {
			const start = startSelect<Readonly<Record<string, unknown>>, NoColumns>(context.shape)
			return selectRows<Readonly<Record<string, unknown>>>(
				context,
				list(capability, 'rows'),
				finishSelect(start, start),
				soleAction(context, capability),
				visible(capability),
			)
		},
		group: async (capability: unknown, columns: readonly string[]) =>
			aggregateRows<Readonly<Record<string, Primitive | null>>, Readonly<Record<string, unknown>>>(
				context,
				run,
				list(capability, 'rows'),
				actionShape(context.model, visible(capability)),
				{ groupBy: columns, count: true },
			),
		count: async (capability: unknown) => {
			const [row] = await aggregateRows<Readonly<Record<string, unknown>>, Readonly<Record<string, unknown>>>(
				context,
				run,
				list(capability, 'counts'),
				context.shape,
				{ count: true },
			)
			const count = row === undefined ? '0' : ownEntry(row, 'count')
			return typeof count === 'string' ? count : '0'
		},
		insert: async (capability: unknown, values: unknown) =>
			child
				? insertIntoChild(context, run, capability, await held(values))
				: insertIntoDimension(context, run, capability, await held(values)),
		update: async (capability: unknown, key: string | undefined, values: unknown, expectVersion?: number) => {
			const scope = object(capability, key, 'update')
			const changes = readValues(await held(values), context.model.update, 'update', context.model)
			return updateRow(context, run, addressed(scope), changes, versionArgument(context, expectVersion === undefined ? [] : [{ expectVersion }]))
		},
		remove: async (capability: unknown, key?: string) => removeRow(context, run, addressed(object(capability, key, 'delete'))),
	})
}

/**
 * The probe of an application table: every operation takes an `app` capability and, but for an insert, a key; a read
 * also takes a scoped site's `Ref` or `Within` of the table's read action.
 */
function appProbeOf(context: TableContext): TableProbe {
	const { run, held } = probeRunner(context)
	// A scoped site reads an application table too: the probe answers both, as ctx.db.app does.
	const scoped = (capability: unknown): boolean => runtimeOf(context.connection).capabilities.resolve(capability).kind !== 'app'
	const every = (capability: unknown): OperationNode =>
		scoped(capability) ? scopedApplicationRead(context, capability) : appListPredicate(context, capability)
	const count = async (capability: unknown): Promise<string> => {
		const [row] = await aggregateRows<Readonly<Record<string, unknown>>, Readonly<Record<string, unknown>>>(
			context,
			run,
			every(capability),
			context.shape,
			{ count: true },
		)
		const value = row === undefined ? '0' : ownEntry(row, 'count')
		return typeof value === 'string' ? value : '0'
	}
	return freeze({
		mode: 'app',
		get: async (capability: unknown, key?: string) => {
			if (scoped(capability)) {
				return selectOne<Readonly<Record<string, unknown>>>(context, run, scopedApplicationRead(context, capability, appKeyPredicate(context.model, key)))
			}
			return selectOne<Readonly<Record<string, unknown>>>(context, run, appRowPredicate(context, capability, key, 'read'))
		},
		select: async (capability: unknown) => {
			const start = startSelect<Readonly<Record<string, unknown>>, NoColumns>(context.shape)
			return selectRows<Readonly<Record<string, unknown>>>(
				context,
				every(capability),
				finishSelect(start, start),
				soleAction(context, capability),
			)
		},
		count,
		group: async (capability: unknown, columns: readonly string[]) =>
			aggregateRows<Readonly<Record<string, Primitive | null>>, Readonly<Record<string, unknown>>>(context, run, every(capability), context.shape, {
				groupBy: columns,
				count: true,
			}),
		insert: async (capability: unknown, values: unknown) => insertIntoApplication(context, run, capability, await held(values)),
		update: async (capability: unknown, key: string | undefined, values: unknown, expectVersion?: number) => {
			const scope = appRowPredicate(context, capability, key, 'update')
			const changes = readValues(await held(values), context.model.update, 'update', context.model)
			return updateRow(context, run, addressed(scope), changes, versionArgument(context, expectVersion === undefined ? [] : [{ expectVersion }]))
		},
		remove: async (capability: unknown, key?: string) => removeRow(context, run, addressed(appRowPredicate(context, capability, key, 'delete'))),
	})
}

function destinationOf(models: TableModels, model: TableModel, parent: TableModel | undefined): TableModel | undefined {
	if (model.scope.mode === 'child') {
		return parent
	}
	const container = model.scope.mode === 'dimension' ? model.scope.container : undefined
	if (container === undefined) {
		return undefined
	}
	const names = ownKeys(models)
	for (let index = 0; index < names.length; index++) {
		const candidate = modelOf(models, names[index] ?? '')
		if (candidate?.scope.mode === 'dimension' && candidate.scope.dimension === container.dimension) {
			return candidate
		}
	}
	return undefined
}

/** What a select or an aggregate of a capability that reads `visible` may name: those columns, and no join. */
export function actionShape(model: TableModel, visible: readonly string[]): TableShape {
	return freeze({ table: model.name, visible: nameSet(visible), joinable: freeze({}), dates: model.dates, json: model.json })
}

function shapeOf(model: TableModel, joinable: Readonly<Record<string, JoinShape>>): TableShape {
	return freeze({ table: model.name, visible: nameSet(model.visible), joinable, dates: model.dates, json: model.json })
}

function joinShapes(models: TableModels, parent: TableModel): Readonly<Record<string, JoinShape>> {
	const joinable: Record<string, JoinShape> = {}
	if (parent.scope.mode !== 'dimension') {
		return freeze(joinable)
	}
	const names = ownKeys(models)
	for (let index = 0; index < names.length; index++) {
		const model = modelOf(models, names[index] ?? '')
		if (model?.scope.mode === 'child' && model.scope.parent === parent.name) {
			const on: ForeignKeyPair[] = [{ childColumn: model.scope.column, parentColumn: parent.scope.key }]
			for (let position = 0; position < model.scope.inherit.length; position++) {
				const name = model.scope.inherit[position] ?? ''
				on[on.length] = { childColumn: name, parentColumn: name }
			}
			setOwn(joinable, model.name, freeze({ shape: shapeOf(model, freeze({})), readActions: model.actions.read, on: freeze(on) }))
		}
	}
	return freeze(joinable)
}

/** What `serve(contract, { database })` takes: the policies as data. `boot` binds only an object `scoped` created. */
export interface DataLayer {
	/** Every table's policy as data, for the contract compiler. */
	readonly tables: TablePolicies
}

declare const layerTypes: unique symbol

/**
 * What `scoped` returns: the policies, typed by the tables they came from. It has no connection, no locator and no
 * handle of its own; `boot` binds it through `@fabrika/db/framework`, which only `@fabrika/app` imports, and a
 * handler reaches data through `ctx.db`. The brand is type-only: no value has the property.
 */
export interface ScopedDatabase<DB, P> extends DataLayer {
	readonly [layerTypes]?: { readonly db: DB; readonly policies: P }
}

/**
 * Binds the table policies to the data layer. An application calls it once, in `src/app.ts`, and passes the result to
 * `serve(contract, { database })`. Nothing reaches the database until `boot` binds that one object; another `scoped`
 * result never gets a connection.
 */
export function scoped<DB, P>(tables: Tables<DB, P>): ScopedDatabase<DB, P> {
	const models = tableModels(tables)
	const connection: Connection = { runtime: undefined }
	const layer = layerReach(models)
	const { relations, members, subqueries } = layer

	// A context depends on the layer's tables alone, and `ctx.db` asks for every table's on each request: build each once.
	const contexts: Record<string, TableContext> = {}
	function tableContextOf(model: TableModel): TableContext {
		const known = ownEntry(contexts, model.name)
		if (known !== undefined) {
			return known
		}
		const context = contextOf(model)
		setOwn(contexts, model.name, context)
		return context
	}

	function contextFor(table: string, mode: 'dimension' | 'child' | 'app'): TableContext {
		const model = typeof table === 'string' ? modelOf(models, table) : undefined
		if (model === undefined || model.scope.mode !== mode) {
			throw new QueryRefusedError('unknown_table', `${String(table)} is not a ${mode} table`)
		}
		return tableContextOf(model)
	}

	function contextOf(model: TableModel): TableContext {
		const parent = model.scope.mode === 'child' ? modelOf(models, model.scope.parent) : undefined
		const through = model.view && model.scope.mode === 'child' && parent?.scope.mode === 'dimension'
			? freeze({
				column: model.scope.column,
				table: parent.name,
				key: parent.scope.key,
				access: viewAccessLinks(model, model.scope.key),
				context: contextOf(freeze({ ...parent, when: freeze({}), relationWhen: freeze({}) })),
			})
			: undefined
		const joinable = joinShapes(models, model)
		const joins: Record<string, readonly ForeignKeyPair[]> = {}
		const children = ownKeys(joinable)
		for (let index = 0; index < children.length; index++) {
			const child = children[index] ?? ''
			const join = ownEntry(joinable, child)
			if (join !== undefined) {
				setOwn(joins, child, join.on)
			}
		}
		const childModels: Record<string, TableModel> = {}
		for (let index = 0; index < children.length; index++) {
			const child = modelOf(models, children[index] ?? '')
			if (child !== undefined) {
				setOwn(childModels, child.name, child)
			}
		}
		const shape = shapeOf(model, joinable)
		const writers: PathBound[] = []
		const declared = pathWriters(models, model)
		for (let index = 0; index < declared.length; index++) {
			const writer = declared[index]
			const owner = writer === undefined ? undefined : modelOf(models, writer.path.table)
			if (writer !== undefined && owner !== undefined) writers[writers.length] = freeze({ ...writer, owner })
		}
		return freeze({
			model,
			parent,
			destination: destinationOf(models, model, parent),
			shape,
			joins: freeze(joins),
			children: freeze(childModels),
			connection,
			relations,
			members,
			subqueries,
			through,
			writers: freeze(writers),
		})
	}

	const database: ScopedDatabase<DB, P> = Object.freeze({ tables: tablePolicies(tables) })
	register(database, {
		tableContext: contextFor,
		probe(table: string): TableProbe {
			const mode = modelOf(models, table)?.scope.mode
			if (mode === 'app') {
				return appProbeOf(contextFor(table, mode))
			}
			if (mode !== 'dimension' && mode !== 'child') {
				throw new QueryRefusedError('unknown_table', `${String(table)} is not a dimension, child or application table; no store reaches it`)
			}
			return probeOf(contextFor(table, mode))
		},
		bind(runtime: DataLayerRuntime): ProvisionalBinding {
			if (connection.runtime !== undefined) {
				throw new CapabilityError('layer_unbound', 'the data layer is already connected; only the framework connects it, once, at boot')
			}
			const bound: DataLayerRuntime = freeze({
				database: runtime.database,
				capabilities: runtime.capabilities,
				readOnly: runtime.readOnly,
				projectWakes: runtime.projectWakes,
			})
			connection.runtime = bound
			return freeze({
				locate: async (dimension: string, id: string, using?: Session) => locateObject(models, bound, dimension, id, using),
				relates: async (relation: string, node: string, principal: string) =>
					relationHolds(models, relations, subqueries, bound, relation, node, principal),
				reveals: async (relation: string, dimension: string, node: string, principal: string, action: string) =>
					revealHolds(relations, subqueries, bound, relation, dimension, node, principal, action),
				holdsThrough: async (
					dimension: string,
					id: string,
					action: string,
					principal: string,
					relations: readonly RelationHold[],
					paths: readonly ContainerGrant[],
				) => heldThroughPaths(models, layer, bound, dimension, id, action, principal, relations, paths),
				revealsToMembers: async (revealing: string, values: readonly string[], dimension: string, node: string, action: string) =>
					membersRevealed(members, subqueries, bound, revealing, values, dimension, node, action),
				release() {
					if (connection.runtime === bound) {
						connection.runtime = undefined
					}
				},
			})
		},
		framework: freeze({
			webhooks: webhookTables(() => runtimeOf(connection)),
			jobs: jobLeases(() => runtimeOf(connection), leaseProjection(() => runtimeOf(connection))),
			wakes: jobWakes(() => runtimeOf(connection)),
			admissions: admissions(() => runtimeOf(connection)),
			files: storedFiles(() => runtimeOf(connection)),
			receipts: requestReceipts(),
			push: pushSubscriptions(),
			notifications: notifications(),
			signOuts: signOutRequests(),
			live: liveChanges(),
			members: memberStates(),
		}),
		data: dataAccess({
			models,
			relations,
			contextOf(table: string): TableContext {
				const model = modelOf(models, table)
				if (model === undefined) {
					throw new QueryRefusedError('unknown_table', `${String(table)} is not a table of src/db/tables.ts`)
				}
				return tableContextOf(model)
			},
			runtime: () => runtimeOf(connection),
			newSession: (runtime) => sessionOf(runtime),
			newInvocation: (runtime, readOnly) => new InvocationTransaction(runtime.database, readOnly || runtime.readOnly?.() === true),
			fenced: (runtime, work) => fencedWork(runtime, work),
		}),
	})
	return database
}

/**
 * Every relation of the layer by name, and the tables a scope predicate's subqueries read (a relation's source by its
 * node column, a condition path's target by its key), which the guard admits and nothing else.
 */
export function layerReach(
	models: TableModels,
): { readonly relations: RelationSources; readonly members: MemberReveals; readonly subqueries: Readonly<Record<string, readonly string[]>> } {
	const relations: Record<string, LayerRelation | AccessRelation> = {}
	const members: Record<string, MemberRevealModel[]> = {}
	const selected: Record<string, string[]> = {}
	const select = (table: string, column: string): void => {
		const columns = ownEntry(selected, table) ?? []
		if (!includes(columns, column)) columns[columns.length] = column
		setOwn(selected, table, columns)
	}
	const names = ownKeys(models)
	const reveals: Record<string, RevealModel[]> = {}
	const narrowed: Record<string, string[]> = {}
	for (let index = 0; index < names.length; index++) {
		const model = modelOf(models, names[index] ?? '')
		const conditioned = model === undefined ? [] : ownKeys(model.relationWhen)
		for (let position = 0; model !== undefined && position < conditioned.length; position++) {
			const relation = conditioned[position] ?? ''
			const conditions = ownEntry(model.relationWhen, relation) ?? {}
			const actions = ownKeys(conditions)
			const listed = ownEntry(narrowed, relation) ?? []
			for (let next = 0; next < actions.length; next++) {
				const action = actions[next] ?? ''
				if (!includes(listed, action)) listed[listed.length] = action
				const condition = ownEntry(conditions, action)
				if (condition !== undefined) addReach(condition, select)
			}
			setOwn(narrowed, relation, listed)
		}
		for (let position = 0; model !== undefined && position < model.reveals.length; position++) {
			const reveal = model.reveals[position]
			if (reveal === undefined) continue
			const listed = ownEntry(reveals, reveal.relation) ?? []
			listed[listed.length] = reveal
			setOwn(reveals, reveal.relation, listed)
			select(reveal.table, reveal.column)
			if (reveal.when !== undefined) addReach(reveal.when, select)
		}
		for (let position = 0; model !== undefined && position < model.memberReveals.length; position++) {
			const reveal = model.memberReveals[position]
			if (reveal === undefined) continue
			const listed = ownEntry(members, reveal.source) ?? []
			listed[listed.length] = reveal
			setOwn(members, reveal.source, listed)
			select(reveal.table, reveal.column)
			if (reveal.when !== undefined) addReach(reveal.when, select)
		}
	}
	for (let index = 0; index < names.length; index++) {
		const model = modelOf(models, names[index] ?? '')
		if (model === undefined) continue
		for (let position = 0; position < model.confers.length; position++) {
			const source = model.confers[position]
			if (source === undefined) continue
			const revealed = ownEntry(reveals, source.relation) ?? []
			const placed: Record<string, Readonly<Record<string, string>>> = {}
			setOwn(placed, model.name, placementOf(model))
			for (let next = 0; next < revealed.length; next++) {
				const table = revealed[next]?.table ?? ''
				const at = modelOf(models, table)
				if (at !== undefined) setOwn(placed, table, placementOf(at))
			}
			setOwn(
				relations,
				source.relation,
				freeze({
					...source,
					kind: 'source',
					reveals: freeze(revealed),
					narrowed: freeze(ownEntry(narrowed, source.relation) ?? []),
					placed: freeze(placed),
				}),
			)
			select(source.table, source.node)
			if (source.principalPath !== undefined) select(source.principalPath.table, source.principalPath.key)
			if (source.when !== undefined) addReach(source.when, select)
		}
		for (let position = 0; position < model.access.length; position++) {
			const access = model.access[position]
			if (access === undefined) continue
			select(access.view, access.row)
		}
		for (let position = 0; position < model.readThrough.length; position++) {
			const path = model.readThrough[position]
			if (path === undefined) continue
			select(path.table, path.key)
			if (path.via !== undefined) select(path.via.table, path.via.key)
			for (let link = 0; link < path.chain.length; link++) select(path.table, path.chain[link]?.column ?? path.key)
		}
		const actions = ownKeys(model.when)
		for (let position = 0; position < actions.length; position++) {
			const condition = ownEntry(model.when, actions[position] ?? '')
			if (condition !== undefined) addReach(condition, select)
		}
	}
	// A relation no table confers is served by the access views alone; a table that confers it adds them to its source.
	for (let index = 0; index < names.length; index++) {
		const model = modelOf(models, names[index] ?? '')
		for (let position = 0; model !== undefined && position < model.access.length; position++) {
			const access = model.access[position]
			if (access === undefined || ownEntry(relations, access.relation) !== undefined) continue
			const relation = access.relation
			setOwn(
				relations,
				relation,
				freeze({ kind: 'access', relation, dimension: access.dimension, narrowed: freeze(ownEntry(narrowed, relation) ?? []) }),
			)
		}
	}
	const subqueries: Record<string, readonly string[]> = {}
	const tablesRead = ownKeys(selected)
	for (let index = 0; index < tablesRead.length; index++) {
		const table = tablesRead[index] ?? ''
		setOwn(subqueries, table, freeze(ownEntry(selected, table) ?? []))
	}
	const revealing: Record<string, readonly MemberRevealModel[]> = {}
	const sources = ownKeys(members)
	for (let index = 0; index < sources.length; index++) {
		const source = sources[index] ?? ''
		setOwn(revealing, source, freeze(ownEntry(members, source) ?? []))
	}
	return { relations: freeze(relations), members: freeze(revealing), subqueries: freeze(subqueries) }
}

/** `model`'s column for each dimension a row of it lies at: its key at its own dimension, then each link of its chain. */
function placementOf(model: TableModel): Readonly<Record<string, string>> {
	const placed: Record<string, string> = {}
	if (model.scope.mode === 'dimension') setOwn(placed, model.scope.dimension, model.scope.key)
	for (let index = 0; index < model.chain.length; index++) {
		const link = model.chain[index]
		if (link !== undefined && ownEntry(placed, link.dimension) === undefined) setOwn(placed, link.dimension, link.column)
	}
	return freeze(placed)
}

function addReach(condition: Parameters<typeof conditionReach>[0], select: (table: string, column: string) => void): void {
	conditionReach(condition, select)
}

/** The context of `table` in the layer `scoped` created, for the framework's own store builders below. */
function storeContext(database: DataLayer, table: string, mode: 'dimension' | 'child'): TableContext {
	const side = frameworkSideOf(database)
	if (side === undefined) {
		throw new TypeError('not a data layer scoped(tables) created')
	}
	return side.tableContext(table, mode)
}

/**
 * A store over one dimension table of the layer: the framework's own tests and kits build them, never an application,
 * whose handlers reach data through `ctx.db`. Exported from `@fabrika/db/testing` only.
 */
export function defineStore<DB, P, const T extends DimensionTableName<P>, S>(
	database: ScopedDatabase<DB, P>,
	table: T,
	build: (t: DimensionTable<DB, P, T>) => S,
): S {
	return build(new DimensionTable(storeContext(database, table, 'dimension')))
}

/** A store over one child table of the layer, as `defineStore`; exported from `@fabrika/db/testing` only. */
export function defineChildStore<DB, P, const T extends ChildTableName<P>, S>(
	database: ScopedDatabase<DB, P>,
	table: T,
	build: (t: ChildTable<DB, P, T>) => S,
): S {
	return build(new ChildTable(storeContext(database, table, 'child')))
}

/** The table that owns `dimension`: the one dimension table scoped by it (`defineTables` refuses a second). */
export function ownerOf(models: TableModels, dimension: string): TableModel | undefined {
	const names = ownKeys(models)
	for (let index = 0; index < names.length; index++) {
		const model = modelOf(models, names[index] ?? '')
		if (model?.scope.mode === 'dimension' && model.scope.dimension === dimension) {
			return model
		}
	}
	return undefined
}

/**
 * Whether an access view of `relation` lists `node` for `principal`: a guarded select of the row of the table that owns
 * the relation's dimension, by its key, under the access term. Only a principal-bound view answers; one bound to a
 * member node lists nothing for a hold anywhere, which is all `relates` asks about.
 */
async function accessHolds(
	models: TableModels,
	subqueries: Readonly<Record<string, readonly string[]>>,
	runtime: DataLayerRuntime,
	relation: string,
	dimension: string,
	node: string,
	principal: string,
): Promise<boolean> {
	const names = ownKeys(models)
	for (let index = 0; index < names.length; index++) {
		const model = modelOf(models, names[index] ?? '')
		if (model === undefined || model.scope.mode !== 'dimension' || model.scope.dimension !== dimension) continue
		const terms = relationTerms(
			{ [relation]: freeze({ kind: 'access', relation, dimension, narrowed: freeze([]) }) },
			model,
			{ relation, inside: null },
			principal,
			'',
			new Date(),
			noPath,
		)
		if (terms.length === 0) continue
		const scope = AndNode.create(equals(model.name, keyOf(model), node), anyOf(terms))
		const context: GuardContext = { root: 'SelectQueryNode', table: model.name, joins: {}, scope, subqueries }
		const rows = await sessionOf(runtime).run<Readonly<Record<string, unknown>>>(locateNode(model.name, [keyOf(model)], scope), context)
		if (rows.length > 0) return true
	}
	return false
}

/** The table that owns `dimension`, which the locator reads; a dimension no table owns is located by nothing. */
function locatedOwner(models: TableModels, dimension: unknown): TableModel {
	const owner = typeof dimension === 'string' ? ownerOf(models, dimension) : undefined
	if (owner === undefined) {
		throw new QueryRefusedError('unknown_table', `no table owns the dimension ${String(dimension)}, so nothing locates it`)
	}
	return owner
}

/** One guarded select of a source row naming `principal` at `node` that confers `relation` now. */
async function relationHolds(
	models: TableModels,
	relations: RelationSources,
	subqueries: Readonly<Record<string, readonly string[]>>,
	runtime: DataLayerRuntime,
	relation: string,
	node: string,
	principal: string,
): Promise<boolean> {
	if (typeof node !== 'string' || node.length === 0 || typeof principal !== 'string' || principal.length === 0) {
		throw new QueryRefusedError('row_address', `a ${relation} row is addressed by its node and its principal, non-empty strings`)
	}
	const known = knownRelation(relations, relation)
	if (known.kind === 'access') {
		return accessHolds(models, subqueries, runtime, relation, known.dimension, node, principal)
	}
	const source = relationSource(relations, relation)
	const address = allOf([equals(source.table, source.node, node), namesPrincipal(source, principal)])
	const active = activeRow(source, new Date())
	const scope = active.length === 0 ? address : AndNode.create(address, ParensNode.create(allOf(active)))
	const context: GuardContext = { root: 'SelectQueryNode', table: source.table, joins: {}, scope, subqueries }
	const rows = await sessionOf(runtime).run<Readonly<Record<string, unknown>>>(locateNode(source.table, [source.node], scope), context)
	// A relation with a source table may also name access views: the same term answers through them.
	return rows.length > 0 || accessHolds(models, subqueries, runtime, relation, source.dimension, node, principal)
}

/**
 * Locks the first row that holds `grant`'s action for its principal at its object or a container on its chain, if any:
 * a source row naming it there, a row the relation reaches that reveals that node, or a row at a node the Ref's
 * revealing grants name that reveals it to its members.
 */
async function holdingRowLocked(transaction: Session, context: TableContext, grant: RefGrant): Promise<boolean> {
	const now = new Date()
	const nodeOf = (dimension: string) => (dimension === grant.dimension ? grant.id : grant.chain.get(dimension))
	const candidates: { table: string; column: string; scope: OperationNode }[] = []
	for (let index = 0; index < grant.revealing.length; index++) {
		const revealing = grant.revealing[index]
		const reveals = revealing === undefined ? [] : ownEntry(context.members, revealing.dimension) ?? []
		for (let position = 0; revealing !== undefined && position < reveals.length; position++) {
			const reveal = reveals[position]
			const held = reveal !== undefined && includes(reveal.actions, grant.action)
				&& (reveal.path === undefined || includes(reveal.path.writes, grant.action))
			const revealed = reveal === undefined || !held ? undefined : nodeOf(reveal.dimension)
			if (reveal === undefined || revealed === undefined || revealing.values.length === 0) continue
			candidates[candidates.length] = { table: reveal.table, column: reveal.key, scope: memberAddress(reveal, revealing.values, revealed, now) }
		}
	}
	for (let index = 0; index < grant.relations.length; index++) {
		const hold = grant.relations[index]
		// An access view's base rows are not the data layer's to lock (ADR-0076): such a hold holds no destination here.
		if (hold === undefined || knownRelation(context.relations, hold.relation).kind === 'access') continue
		const source = relationSource(context.relations, hold.relation)
		const node = nodeOf(source.dimension)
		const sourceInside = insideRow(source, source.table, hold)
		if (node !== undefined && sourceInside !== null) {
			const parts = [equals(source.table, source.node, node), namesPrincipal(source, grant.principal)]
			if (sourceInside !== undefined) parts[parts.length] = sourceInside
			const address = allOf(parts)
			const active = activeRow(source, now)
			candidates[candidates.length] = {
				table: source.table,
				column: source.node,
				scope: active.length === 0 ? address : AndNode.create(address, ParensNode.create(allOf(active))),
			}
		}
		for (let position = 0; position < source.reveals.length; position++) {
			const reveal = source.reveals[position]
			const held = reveal !== undefined && includes(reveal.actions, grant.action)
				&& (reveal.path === undefined || includes(reveal.path.writes, grant.action))
			const revealed = reveal === undefined || !held ? undefined : nodeOf(reveal.dimension)
			const revealInside = reveal === undefined ? null : insideRow(source, reveal.table, hold)
			if (reveal !== undefined && revealed !== undefined && revealInside !== null) {
				const address = revealAddress(source, reveal, revealed, grant.principal, now)
				candidates[candidates.length] = {
					table: reveal.table,
					column: reveal.column,
					scope: revealInside === undefined ? address : allOf([address, revealInside]),
				}
			}
		}
	}
	for (let position = 0; position < candidates.length; position++) {
		const candidate = candidates[position]
		if (candidate === undefined) continue
		const rows = await transaction.run(lockNode(candidate.table, candidate.column, candidate.scope), {
			root: 'SelectQueryNode',
			table: candidate.table,
			joins: {},
			scope: candidate.scope,
			lock: 'share',
			subqueries: context.subqueries,
		})
		if (rows.length > 0) return true
	}
	return false
}

/**
 * What a row of `table` (the relation's source or a reveal's table) must meet to hold under `hold`: nothing
 * (`undefined`) for a hold anywhere, its column for the hold's dimension among the hold's values for one inside a node,
 * and null when it has no such column, so it is not inside and holds nothing.
 */
function insideRow(source: LayerRelation, table: string, hold: RelationHold): OperationNode | undefined | null {
	if (hold.inside === null) {
		return undefined
	}
	const placed = ownEntry(source.placed, table)
	const column = placed === undefined ? undefined : ownEntry(placed, hold.inside.dimension)
	return column === undefined || hold.inside.values.length === 0 ? null : isIn(table, column, valueList(hold.inside.values))
}

/** `R.<ancestor> = $node and (R.<key> in (values) and <when>)`: a row at a node `values` name that reveals `node` now. */
function memberAddress(reveal: MemberRevealModel, values: readonly string[], node: string, now: Date): OperationNode {
	const named = inList(reveal.table, reveal.key, values)
	const held = reveal.when === undefined ? named : allOf([named, conditionNode(reveal.table, reveal.when, now)])
	return AndNode.create(equals(reveal.table, reveal.column, node), ParensNode.create(held))
}

/** `R.<ancestor> = $node and (R.<ancestor> in (<revealed nodes>))`: a row of the reveal's table revealing `node` now. */
function revealAddress(source: LayerRelation, reveal: RevealModel, node: string, principal: string, now: Date): OperationNode {
	const revealed = BinaryOperationNode.create(
		column(reveal.table, reveal.column),
		OperatorNode.create('in'),
		revealedNodes(source, reveal, principal, now),
	)
	return AndNode.create(equals(reveal.table, reveal.column, node), ParensNode.create(revealed))
}

/** One guarded select of a row that `relation` reaches for `principal` and that reveals `node` of `dimension` now. */
async function revealHolds(
	relations: RelationSources,
	subqueries: Readonly<Record<string, readonly string[]>>,
	runtime: DataLayerRuntime,
	relation: string,
	dimension: string,
	node: string,
	principal: string,
	action: string,
): Promise<boolean> {
	if (typeof node !== 'string' || node.length === 0 || typeof principal !== 'string' || principal.length === 0) {
		throw new QueryRefusedError('row_address', `a node ${relation} reveals is addressed by its node and its principal, non-empty strings`)
	}
	const source = relationSource(relations, relation)
	for (let index = 0; index < source.reveals.length; index++) {
		const reveal = source.reveals[index]
		// A reveal matched through a secondary path holds a Ref's action only where the path holds it (`writeThrough`).
		if (reveal === undefined || reveal.dimension !== dimension || !includes(reveal.actions, action)) continue
		if (reveal.path !== undefined && !includes(reveal.path.writes, action)) continue
		const address = revealAddress(source, reveal, node, principal, new Date())
		const context: GuardContext = { root: 'SelectQueryNode', table: reveal.table, joins: {}, scope: address, subqueries }
		const rows = await sessionOf(runtime).run<Readonly<Record<string, unknown>>>(locateNode(reveal.table, [reveal.column], address), context)
		if (rows.length > 0) return true
	}
	return false
}

/**
 * Of `values`, nodes of `revealing` at which the caller holds `action`, the ones whose row reveals `node` of `dimension`
 * for it now: one guarded select per member reveal of `revealing` to `dimension` that lists `action`.
 */
async function membersRevealed(
	members: MemberReveals,
	subqueries: Readonly<Record<string, readonly string[]>>,
	runtime: DataLayerRuntime,
	revealing: string,
	values: readonly string[],
	dimension: string,
	node: string,
	action: string,
): Promise<readonly string[]> {
	if (typeof node !== 'string' || node.length === 0 || !isArray(values) || values.length > MAX_WITHIN_VALUES) {
		throw new QueryRefusedError('row_address', `a node ${revealing} reveals is addressed by its node and at most ${MAX_WITHIN_VALUES} grants`)
	}
	for (let index = 0; index < values.length; index++) {
		if (typeof values[index] !== 'string' || values[index] === '') {
			throw new QueryRefusedError('row_address', `a grant at ${revealing} names its node, a non-empty string`)
		}
	}
	const reveals = ownEntry(members, revealing) ?? []
	const found: string[] = []
	for (let index = 0; values.length > 0 && index < reveals.length; index++) {
		const reveal = reveals[index]
		if (reveal === undefined || reveal.dimension !== dimension || !includes(reveal.actions, action)) continue
		if (reveal.path !== undefined && !includes(reveal.path.writes, action)) continue
		const scope = memberAddress(reveal, values, node, new Date())
		const context: GuardContext = { root: 'SelectQueryNode', table: reveal.table, joins: {}, scope, subqueries }
		// Grouped, not limited: through a path many rows name one grant's node, and every grant matched is carried.
		const rows = await sessionOf(runtime).run<Readonly<Record<string, unknown>>>(valuesNode(reveal.table, reveal.key, scope), context)
		for (let position = 0; position < rows.length; position++) {
			const key = ownEntry(rows[position] ?? {}, reveal.key)
			if (typeof key === 'string' && !includes(found, key)) found[found.length] = key
		}
	}
	return freeze(found)
}

/**
 * Of `relations` and `paths`, the caller's relations and grants of `action` that reach the object `id` of `dimension`
 * through a relation row, a reveal or a secondary path that holds the action for a `Ref` (`writeThrough`): one guarded
 * select per candidate. What `on` and `in` mint a `Ref` held through a path with, and through a relation held inside a
 * node: the statement compares the object's column for the node's dimension with the held values, and the relation
 * comes back held inside the node that column stores, so every spelling the database equates is one node.
 */
async function heldThroughPaths(
	models: TableModels,
	layer: ReturnType<typeof layerReach>,
	runtime: DataLayerRuntime,
	dimension: string,
	id: string,
	action: string,
	principal: string,
	relations: readonly RelationHold[],
	paths: readonly ContainerGrant[],
): Promise<{ readonly relations: readonly RelationHold[]; readonly paths: readonly ContainerGrant[] }> {
	const owner = locatedOwner(models, dimension)
	if (typeof id !== 'string' || id.length === 0 || typeof principal !== 'string' || principal.length === 0 || typeof action !== 'string') {
		throw new QueryRefusedError('row_address', `a ${dimension} held through a path is addressed by its key, the principal and the action`)
	}
	let count = 0
	const grantOf = (grant: unknown, what: string): ContainerGrant => {
		const at: unknown = typeof grant === 'object' && grant !== null ? ownDescriptor(grant, 'dimension')?.value : undefined
		const values = typeof grant === 'object' && grant !== null
			? parseList(ownDescriptor(grant, 'values')?.value, (value) => {
				if (typeof value !== 'string' || value === '') throw new QueryRefusedError('row_address', 'a grant names its node, a non-empty string')
				return value
			})
			: undefined
		if (typeof at !== 'string' || values === undefined) {
			throw new QueryRefusedError('row_address', `${what} names its dimension and its nodes`)
		}
		count += values.length
		return freeze({ dimension: at, values: freeze(values) })
	}
	const named = parseList(relations, (hold): RelationHold => {
		const relation: unknown = typeof hold === 'object' && hold !== null ? ownDescriptor(hold, 'relation')?.value : undefined
		const inside: unknown = typeof hold === 'object' && hold !== null ? ownDescriptor(hold, 'inside')?.value : undefined
		if (typeof relation !== 'string') throw new QueryRefusedError('row_address', 'a relation is named by its name')
		return freeze({ relation, inside: inside === null ? null : grantOf(inside, 'a relation held inside a node') })
	})
	const grants = parseList(paths, (grant): ContainerGrant => grantOf(grant, 'a grant of a path'))
	if (named === undefined || grants === undefined) {
		throw new QueryRefusedError('row_address', 'the candidates of a path are plain arrays')
	}
	if (count > MAX_WITHIN_VALUES) {
		throw new QueryRefusedError('row_address', `the grants of a path carry at most ${MAX_WITHIN_VALUES} nodes`)
	}
	const now = new Date()
	const session = sessionOf(runtime)
	const reached = async (
		terms: readonly OperationNode[],
		column: string,
		inside?: readonly string[],
	): Promise<Readonly<Record<string, unknown>> | undefined> => {
		if (terms.length === 0) return undefined
		const found = AndNode.create(equals(owner.name, keyOf(owner), id), anyOf(terms))
		// A member-bound access term is not narrowed to the node (ADR-0076): the object's own column is, as the database compares it.
		const scope = inside === undefined ? found : AndNode.create(found, ParensNode.create(isIn(owner.name, column, valueList(inside))))
		const context: GuardContext = { root: 'SelectQueryNode', table: owner.name, joins: {}, scope, subqueries: layer.subqueries }
		const columns = column === keyOf(owner) ? [column] : [keyOf(owner), column]
		const [row] = await session.run<Readonly<Record<string, unknown>>>(locateNode(owner.name, columns, scope), context)
		return row
	}
	const held: RelationHold[] = []
	for (let index = 0; index < named.length; index++) {
		const hold = named[index]
		if (hold === undefined) continue
		const column = hold.inside === null ? keyOf(owner) : nodeColumnOf(owner, hold.inside.dimension)
		const row = column === undefined
			? undefined
			: await reached(relationTerms(layer.relations, owner, hold, principal, action, now, heldThrough(action)), column, hold.inside?.values)
		if (row === undefined || column === undefined) continue
		if (hold.inside === null) {
			held[held.length] = hold
			continue
		}
		const node = ownEntry(row, column)
		if (typeof node !== 'string') {
			throw new PolicyError(`${owner.name}.${column} came back as ${typeof node}; a containment column holds its scope value as text`)
		}
		held[held.length] = freeze({ relation: hold.relation, inside: freeze({ dimension: hold.inside.dimension, values: freeze([node]) }) })
	}
	const through: ContainerGrant[] = []
	for (let index = 0; index < grants.length; index++) {
		const grant = grants[index]
		if (grant !== undefined && (await reached(pathTerms(owner, [grant], heldThrough(action)), keyOf(owner))) !== undefined) {
			through[through.length] = grant
		}
	}
	return freeze({ relations: freeze(held), paths: freeze(through) })
}

/** One guarded select by key of the containment columns the policy declares; the generated locator of the dimension. */
async function locateObject(
	models: TableModels,
	runtime: DataLayerRuntime,
	dimension: string,
	id: string,
	using: Session | undefined,
): Promise<ReadonlyMap<string, string> | null> {
	const owner = locatedOwner(models, dimension)
	if (typeof id !== 'string' || id.length === 0) {
		throw new QueryRefusedError('row_address', `a ${dimension} is located by its ${keyOf(owner)}, a non-empty string`)
	}
	return chainOf(owner, using ?? sessionOf(runtime), id)
}

/** The containers of `owner`'s row keyed `id`, by dimension, read in `session`; `null` for no such row. */
async function chainOf(owner: TableModel, session: Session, id: string): Promise<ReadonlyMap<string, string> | null> {
	const key = keyOf(owner)
	const scope = equals(owner.name, key, id)
	const columns: string[] = [key]
	for (let index = 0; index < owner.chain.length; index++) {
		columns[columns.length] = owner.chain[index]?.column ?? ''
	}
	const context: GuardContext = { root: 'SelectQueryNode', table: owner.name, joins: {}, scope }
	const [row] = await session.run<Readonly<Record<string, unknown>>>(locateNode(owner.name, columns, scope), context)
	if (row === undefined) {
		return null
	}
	const chain = new Map<string, string>()
	for (let index = 0; index < owner.chain.length; index++) {
		const link = owner.chain[index]
		const value = link === undefined ? undefined : ownEntry(row, link.column)
		if (link === undefined || typeof value !== 'string') {
			throw new PolicyError(`${owner.name}.${link?.column ?? ''} came back as ${typeof value}; a containment column holds its scope value as text`)
		}
		chain.set(link.dimension, value)
	}
	return chain
}
