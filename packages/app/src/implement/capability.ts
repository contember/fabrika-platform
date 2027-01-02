// `Ref` and `Within`: the capabilities the framework mints after an access check. A handler receives them in `ctx`;
// it can neither construct one nor use one outside the request that obtained it. `@fabrika/db` checks the kind, the
// dimension and the action of every capability it is handed, and asks the runtime's authority whether it is authentic.
// Each `boot` makes its own issuer: its stores accept only what its own dispatcher and job runner minted, so a mint
// that application code makes, or a second runtime it boots, reaches none of them.

import {
	type AppCapability as AppCapabilityType,
	type AppGrant,
	type CapabilityAuthority,
	type CapabilityGrant,
	type ContainerGrant,
	describeGrant,
	type LeaseFence,
	MAX_WITHIN_VALUES,
	type Ref as RefCapability,
	type RefGrant,
	type RelationHold,
	type RowGrant,
	type RowRef as RowRefCapability,
	type Within as WithinCapability,
	type WithinGrant,
} from '@fabrika/db/capability'
import { AsyncLocalStorage } from 'node:async_hooks'

/** Why a capability or a handle was refused, as a closed catalog with the fixed text a log may print. */
export const CAPABILITY_REFUSALS = {
	not_minted: 'a value the framework did not mint was used as a capability; pass the ctx.target or ctx.within of this request',
	ended: 'a capability or handle was used after its request, invocation or attempt ended',
	foreign_work: 'a capability or handle was used from other work than the request it belongs to',
	wrong_target: "an IAM request was not passed this request's ctx.target",
	undeclared_action: "the job's declaration or its token does not carry the action",
	undeclared_dimension: 'the job named a dimension the contract does not declare',
	undeclared_kick: 'the site kicked a job it does not declare in kicks',
	undeclared_binding: 'the site named a webhook it does not declare in binds',
	undeclared_signs: 'the site signed a token of a purpose it does not declare in signs, or for longer than the purpose allows',
	undeclared_egress: 'the site called an origin it does not declare in egress',
	refused_live:
		'ctx.live was handed something it does not take: close no person, something beside a connection of theirs or too many people; until no time; nodes no dimension or no ids; visible no list of people, or in a contract without rooms and online',
	undeclared_notify: 'the site notified a person, and the contract declares no notifications',
	refused_notification: 'ctx.notify was handed a person, a title, a body, a path or what the notification is about that the inbox does not store',
	refused_egress:
		"the site's public egress refused the host: an IP address, a local or internal name, a non-default port, credentials in the URL, a host of this installation, or a name that resolves to a private address",
	refused_transport:
		"the site passed fetch a runtime's own transport field (tls, proxy or unix), which the egress guard never sends; a client certificate is declared beside egress",
	oversized_egress: "a response to the site's public egress was larger than it reads",
	encoded_egress: "a response to the site's public egress came compressed, which it neither asks for nor decodes",
	wrong_binding: 'a webhook binding was handed a capability of another kind or dimension than the webhook is bound to',
	conditional_binding:
		'a webhook binding was handed a Ref held through a relation, a member reveal or a secondary path, which a binding would outlive',
	missing_id: 'the job named an object without an id',
	wrong_capability: 'an operation was handed a capability of another dimension or action than it needs',
	relation_only: 'a capability of an action held through a relation only was minted without a relation, outside a job',
} as const

export type CapabilityRefusal = keyof typeof CAPABILITY_REFUSALS

/** A capability that is forged, from a request that has ended, or from another request than the current one. */
export class CapabilityRefusedError extends Error {
	override readonly name = 'CapabilityRefusedError'
	/** What a log may say; the message is for the author's own run (`revealHandlerErrors`). */
	readonly reason: CapabilityRefusal

	constructor(reason: CapabilityRefusal, message: string) {
		super(message)
		this.reason = reason
	}
}

/** A `Within` that would carry more scope values than one statement may bind; the caller is refused, not truncated. */
export class CapabilityLimitError extends Error {
	override readonly name = 'CapabilityLimitError'
}

/** The caller's grants of `action` in `dimension`, as a `Within` of it would carry them; no values when it holds none. */
export type Standing = (dimension: string, action: string) => WithinGrant

/**
 * One request's lifetime, or one job attempt's. A capability minted in it is usable only while it runs, and only
 * inside it; a job attempt's writes also need its lease (`fence`).
 */
export class RequestFrame {
	readonly id: string
	readonly fence: LeaseFence | null
	/** An export's request: the data layer runs its every statement `READ ONLY` and refuses every write. */
	readonly readOnly: boolean
	/** The endpoint the request is served by; `ctx.connect` checks it against each import's `usedBy`. */
	readonly endpoint: string | null
	/** What the request's caller holds of an action in a dimension; none for work without a caller (a job, a webhook). */
	readonly standing: Standing | null
	/** Whether it asked IAM about people, whose changes no trigger of the application's tells. */
	readOutside = false
	#ended = false

	constructor(
		id: string,
		options: {
			readonly fence?: LeaseFence | null
			readonly readOnly?: boolean
			readonly endpoint?: string | null
			readonly standing?: Standing | null
		} = {},
	) {
		this.id = id
		this.fence = options.fence ?? null
		this.readOnly = options.readOnly ?? false
		this.endpoint = options.endpoint ?? null
		this.standing = options.standing ?? null
	}

	get ended(): boolean {
		return this.#ended
	}

	end(): void {
		this.#ended = true
	}
}

const currentRequest = new AsyncLocalStorage<RequestFrame>()

/** Run `work` as the request `frame`: every capability check inside it compares against this frame. */
export function runInRequest<T>(frame: RequestFrame, work: () => Promise<T>): Promise<T> {
	return currentRequest.run(frame, work)
}

/** Whether `frame` is the request running now. */
export function isActiveRequest(frame: RequestFrame): boolean {
	return currentRequest.getStore() === frame
}

/** The request running now read something that is not in the application's database. */
export function noteOutsideRead(): void {
	const frame = currentRequest.getStore()
	if (frame !== undefined) frame.readOutside = true
}

/** Whether a job attempt runs now: the frame holds a lease (`fence`). The Cloudflare job object routes its statements by it. */
export function runsJobAttempt(): boolean {
	return (currentRequest.getStore()?.fence ?? null) !== null
}

/** Whether the request running now may only read; `@fabrika/db` asks it before every statement. */
export function requestIsReadOnly(): boolean {
	return currentRequest.getStore()?.readOnly === true
}

/** The module-private token that makes a `Ref` or a `Within` constructible by the framework only. */
const MINT: unique symbol = Symbol('fabrika.capability.mint')

// Captured when the module loads, before application code: a later patch to Map, Object or Reflect does not change
// how a chain is copied.
const CapturedMap = Map
const mapSet = Map.prototype.set
const mapForEach: (this: ReadonlyMap<string, string>, callback: (value: string, key: string) => void) => void = Map.prototype.forEach
const apply = Reflect.apply
const freeze = Object.freeze

type Chain = readonly (readonly [dimension: string, value: string])[]

function chainOf(map: ReadonlyMap<string, string>): Chain {
	const links: (readonly [string, string])[] = []
	apply(mapForEach, map, [
		(value: string, key: string) => {
			links[links.length] = freeze([key, value])
		},
	])
	return freeze(links)
}

/** A fresh Map of the chain: whoever holds it may change it, and the next resolution is a new copy again. */
function mapOf(chain: Chain): Map<string, string> {
	const map = new CapturedMap<string, string>()
	for (let index = 0; index < chain.length; index++) {
		const link = chain[index]
		if (link !== undefined) {
			apply(mapSet, map, [link[0], link[1]])
		}
	}
	return map
}

function copyOf(values: readonly string[]): readonly string[] {
	const copy: string[] = []
	for (let index = 0; index < values.length; index++) {
		copy[index] = values[index] ?? ''
	}
	return freeze(copy)
}

/** A frozen copy of the container grants, by index: a later patch to Array methods does not change what was minted. */
function containerGrantsOf(containers: readonly ContainerGrant[]): readonly ContainerGrant[] {
	const copy: ContainerGrant[] = []
	for (let index = 0; index < containers.length; index++) {
		const container = containers[index]
		if (container !== undefined) {
			copy[copy.length] = freeze({ dimension: container.dimension, values: copyOf(container.values) })
		}
	}
	return freeze(copy)
}

/** A frozen copy of the relation holds, by index, each node list copied: what was minted stays what was checked. */
function relationHoldsOf(holds: readonly RelationHold[]): readonly RelationHold[] {
	const copy: RelationHold[] = []
	for (let index = 0; index < holds.length; index++) {
		const hold = holds[index]
		if (hold !== undefined) {
			const inside = hold.inside === null ? null : freeze({ dimension: hold.inside.dimension, values: copyOf(hold.inside.values) })
			copy[copy.length] = freeze({ relation: hold.relation, inside })
		}
	}
	return freeze(copy)
}

/** The nodes the relation holds carry, counted against `MAX_WITHIN_VALUES` beside the grants. */
function insideCount(holds: readonly RelationHold[]): number {
	let count = 0
	for (let index = 0; index < holds.length; index++) {
		count += holds[index]?.inside?.values.length ?? 0
	}
	return count
}

interface RefFacts {
	readonly dimension: string
	readonly action: string
	readonly principal: string
	readonly id: string
	readonly chain: Chain
	/** The relations through which the caller holds the action on the object; empty for an IAM grant. */
	readonly relations: readonly RelationHold[]
	/** The caller's grants at nodes whose rows reveal the object to their members; empty for an IAM grant. */
	readonly revealing: readonly ContainerGrant[]
	/** The caller's grants at nodes a path of the object's table names, which hold the action through it; empty for an IAM grant. */
	readonly paths: readonly ContainerGrant[]
}

interface Bound {
	readonly grant: CapabilityGrant
	readonly frame: RequestFrame
	/** The issuer that minted it; only that issuer's authority accepts it. */
	readonly issuer: object
}

let readRef: (value: unknown) => Bound | undefined = () => undefined
let readWithin: (value: unknown) => Bound | undefined = () => undefined
let readApp: (value: unknown) => Bound | undefined = () => undefined
let readRow: (value: unknown) => Bound | undefined = () => undefined

/** One authorized object for one action, in one request. `chain` holds the containers the object lies in. */
export class Ref<D extends string, A extends string> implements RefCapability<D, A> {
	declare readonly '~capability': { readonly kind: 'ref'; readonly dimension: D; readonly action: A }
	readonly #dimension: D
	readonly #action: A
	readonly #facts: RefFacts
	readonly #frame: RequestFrame
	readonly #issuer: object

	constructor(
		token: typeof MINT,
		issuer: object,
		frame: RequestFrame,
		dimension: D,
		action: A,
		principal: string,
		id: string,
		chain: ReadonlyMap<string, string>,
		relations: readonly RelationHold[],
		revealing: readonly ContainerGrant[],
		paths: readonly ContainerGrant[],
	) {
		if (token !== MINT) {
			throw new CapabilityRefusedError('not_minted', 'a Ref is minted by the framework only; declare the access form in fabrika.contract.ts')
		}
		const revealed = containerGrantsOf(revealing)
		const through = containerGrantsOf(paths)
		const held = relationHoldsOf(relations)
		let count = insideCount(held)
		for (const grant of [...revealed, ...through]) {
			count += grant.values.length
		}
		if (count > MAX_WITHIN_VALUES) {
			throw new CapabilityLimitError(
				`the caller holds '${action}' on this ${dimension} through ${count} revealing or path grants; a Ref carries at most ${MAX_WITHIN_VALUES}`,
			)
		}
		this.#dimension = dimension
		this.#action = action
		this.#facts = freeze({ dimension, action, principal, id, chain: chainOf(chain), relations: held, revealing: revealed, paths: through })
		this.#frame = frame
		this.#issuer = issuer
	}

	get dimension(): D {
		return this.#dimension
	}

	get action(): A {
		return this.#action
	}

	/** The object's id: the value of its dimension. */
	get value(): string {
		return this.#facts.id
	}

	/** The containers of the object, by dimension (`workspace → w1` for a note); a copy. */
	get chain(): ReadonlyMap<string, string> {
		return mapOf(this.#facts.chain)
	}

	static {
		readRef = (value) => {
			if (typeof value !== 'object' || value === null || !(#facts in value)) {
				return undefined
			}
			const facts = value.#facts
			const grant: RefGrant = freeze({
				kind: 'ref',
				dimension: facts.dimension,
				action: facts.action,
				principal: facts.principal,
				id: facts.id,
				chain: mapOf(facts.chain),
				relations: facts.relations,
				revealing: facts.revealing,
				paths: facts.paths,
			})
			return { grant, frame: value.#frame, issuer: value.#issuer }
		}
	}
}

/**
 * The values of one dimension in which the caller holds one action, in one request; `all` for a global grant. The
 * containers whose grants also authorise it stay separate, so the data layer matches them against each row's chain.
 */
export class Within<D extends string, A extends string> implements WithinCapability<D, A> {
	declare readonly '~capability': { readonly kind: 'within'; readonly dimension: D; readonly action: A }
	readonly #dimension: D
	readonly #action: A
	readonly #grant: WithinGrant
	readonly #frame: RequestFrame
	readonly #issuer: object

	constructor(
		token: typeof MINT,
		issuer: object,
		frame: RequestFrame,
		dimension: D,
		action: A,
		principal: string,
		values: readonly string[] | 'all',
		containers: readonly ContainerGrant[],
		contained: readonly ContainerGrant[],
		relations: readonly RelationHold[],
		revealing: readonly ContainerGrant[],
	) {
		if (token !== MINT) {
			throw new CapabilityRefusedError('not_minted', 'a Within is minted by the framework only; declare the access form in fabrika.contract.ts')
		}
		const held = values === 'all' ? freeze([]) : containerGrantsOf(containers)
		const inside = values === 'all' ? freeze([]) : containerGrantsOf(contained)
		const revealed = values === 'all' ? freeze([]) : containerGrantsOf(revealing)
		const holds = values === 'all' ? freeze([]) : relationHoldsOf(relations)
		let count = values === 'all' ? 0 : values.length + insideCount(holds)
		for (const group of [held, inside, revealed]) {
			for (let index = 0; index < group.length; index++) {
				count += group[index]?.values.length ?? 0
			}
		}
		if (count > MAX_WITHIN_VALUES) {
			throw new CapabilityLimitError(
				`the caller holds '${action}' in ${count} scope values for a ${dimension} list; a Within carries at most ${MAX_WITHIN_VALUES}`,
			)
		}
		this.#dimension = dimension
		this.#action = action
		this.#grant = freeze({
			kind: 'within',
			dimension,
			action,
			principal,
			values: values === 'all' ? 'all' : copyOf(values),
			containers: held,
			contained: inside,
			relations: holds,
			revealing: revealed,
		})
		this.#frame = frame
		this.#issuer = issuer
	}

	get dimension(): D {
		return this.#dimension
	}

	get action(): A {
		return this.#action
	}

	/** The values of this dimension itself. */
	get values(): readonly string[] | 'all' {
		return this.#grant.values
	}

	/** The containers in which the caller also holds the action: `organization → [o1]` for a workspace list. */
	get containers(): readonly ContainerGrant[] {
		return this.#grant.containers
	}

	/** The dimensions inside this one in which the caller holds the action: `note → [n1]` for a workspace list. */
	get contained(): readonly ContainerGrant[] {
		return this.#grant.contained
	}

	static {
		readWithin = (value) =>
			typeof value === 'object' && value !== null && #grant in value ? { grant: value.#grant, frame: value.#frame, issuer: value.#issuer } : undefined
	}
}

/**
 * Actions held as a global grant, in one request: what an `app` endpoint's `ctx.db.app` is built from. The proxy
 * admitted the request only for a caller who holds one of them without a scope. An `app` endpoint's holds its one
 * action; an `anyOf` endpoint's the listed actions the caller holds, which reach what any of them reaches.
 */
export class AppCapability<A extends string> implements AppCapabilityType<A> {
	declare readonly '~capability': { readonly kind: 'app'; readonly action: A }
	readonly #actions: readonly [A, ...A[]]
	readonly #grant: AppGrant
	readonly #frame: RequestFrame
	readonly #issuer: object

	constructor(token: typeof MINT, issuer: object, frame: RequestFrame, actions: readonly [A, ...A[]], principal: string, isPublic: boolean) {
		if (token !== MINT) {
			throw new CapabilityRefusedError('not_minted', 'an app capability is minted by the framework only; declare access: { action, app: true }')
		}
		this.#actions = freeze([...actions])
		this.#grant = freeze({ kind: 'app', actions: this.#actions, principal, public: isPublic })
		this.#frame = frame
		this.#issuer = issuer
	}

	/** The one action held. An `anyOf` endpoint's capability of several has none to name: read `actions`, or `ctx.holds`. */
	get action(): A {
		const [action, ...more] = this.#actions
		if (more.length > 0) {
			throw new CapabilityRefusedError(
				'wrong_capability',
				`this app capability holds several actions (${
					this.#actions.join(', ')
				}), so it has no one action: read ctx.app.actions, or ask ctx.holds('<action>')`,
			)
		}
		return action
	}

	/** Every action held, sorted for an `anyOf` endpoint: one for any other. */
	get actions(): readonly [A, ...A[]] {
		return this.#actions
	}

	static {
		readApp = (value) =>
			typeof value === 'object' && value !== null && #grant in value ? { grant: value.#grant, frame: value.#frame, issuer: value.#issuer } : undefined
	}
}

interface RowFacts {
	readonly table: string
	readonly action: string
	readonly principal: string
	readonly id: string
	readonly chain: Chain
}

/**
 * One row a claim leased, for one action, in one job attempt: `row.ref`, which `tx.db.on(row.ref)` finishes the row
 * through. `chain` holds the row's containment columns as it was claimed.
 */
export class RowRef<T extends string, A extends string> implements RowRefCapability<T, A> {
	declare readonly '~capability': { readonly kind: 'row'; readonly table: T; readonly action: A }
	readonly #facts: RowFacts
	readonly #frame: RequestFrame
	readonly #issuer: object

	constructor(token: typeof MINT, issuer: object, frame: RequestFrame, grant: Omit<RowGrant, 'kind'>) {
		if (token !== MINT) {
			throw new CapabilityRefusedError('not_minted', 'a row capability is minted by the framework only: claim the row')
		}
		this.#facts = freeze({ table: grant.table, action: grant.action, principal: grant.principal, id: grant.id, chain: chainOf(grant.chain) })
		this.#frame = frame
		this.#issuer = issuer
	}

	get table(): string {
		return this.#facts.table
	}

	get action(): string {
		return this.#facts.action
	}

	/** The row's key. */
	get value(): string {
		return this.#facts.id
	}

	static {
		readRow = (value) => {
			if (typeof value !== 'object' || value === null || !(#facts in value)) {
				return undefined
			}
			const facts = value.#facts
			const grant: RowGrant = freeze({
				kind: 'row',
				table: facts.table,
				action: facts.action,
				principal: facts.principal,
				id: facts.id,
				chain: mapOf(facts.chain),
			})
			return { grant, frame: value.#frame, issuer: value.#issuer }
		}
	}
}

// Application code could otherwise redefine a getter that the framework or a handler reads.
freeze(Ref.prototype)
freeze(Within.prototype)
freeze(AppCapability.prototype)
freeze(RowRef.prototype)

/** Makes the capabilities one authority accepts; a runtime's is held by the `boot` call that made it alone. */
export interface CapabilityMint {
	ref<D extends string, A extends string>(
		frame: RequestFrame,
		dimension: D,
		action: A,
		principal: string,
		id: string,
		chain: ReadonlyMap<string, string>,
		relations?: readonly RelationHold[],
		revealing?: readonly ContainerGrant[],
		paths?: readonly ContainerGrant[],
	): Ref<D, A>
	within<D extends string, A extends string>(
		frame: RequestFrame,
		dimension: D,
		action: A,
		principal: string,
		values: readonly string[] | 'all',
		containers?: readonly ContainerGrant[],
		contained?: readonly ContainerGrant[],
		relations?: readonly RelationHold[],
		revealing?: readonly ContainerGrant[],
	): Within<D, A>
	app<A extends string>(frame: RequestFrame, action: A, principal: string): AppCapability<A>
	/** An `anyOf` endpoint's capability: the listed actions the caller holds as global grants, at least one. */
	anyOf<A extends string>(frame: RequestFrame, actions: readonly [A, ...A[]], principal: string): AppCapability<A>
	/** A public procedure's workload action: an `app` capability that never reads a table read with `'any'`. */
	publicApp<A extends string>(frame: RequestFrame, action: A, principal: string): AppCapability<A>
}

/** A mint and the one authority that accepts what it mints. */
export interface CapabilityIssuer {
	readonly mint: CapabilityMint
	readonly authority: CapabilityAuthority
}

/**
 * A new issuer: its authority refuses every capability another issuer minted. Every `boot` makes one and binds its
 * data layer and its deps to the authority; a test that needs a capability no access check gave makes another, whose
 * capabilities reach only stores bound to that issuer's authority.
 *
 * `relationActions` are the contract's actions held through a relation only (ADR-0103). A capability of one reaches rows
 * through a relation and nothing else: never every row, never a scope value or a container the caller holds a grant in.
 * A job attempt's alone does, since it runs without a person a row could name. `authorize` keeps such an entry out of
 * every caller, so a refusal here is a defect of the framework, not the caller's.
 */
export function createCapabilityIssuer(relationActions: readonly string[] = []): CapabilityIssuer {
	const issuer = freeze({})
	const relationOnly = copyOf(relationActions)
	/** Refuses a mint of `action` in work other than a job's unless `throughRelation`. */
	const guard = (frame: RequestFrame, action: string, throughRelation: boolean): void => {
		if (throughRelation || frame.fence !== null) return
		for (let index = 0; index < relationOnly.length; index++) {
			if (relationOnly[index] === action) {
				throw new CapabilityRefusedError('relation_only', `'${action}' is held through a relation only, and this capability of it names none`)
			}
		}
	}
	const mint: CapabilityMint = freeze({
		ref<D extends string, A extends string>(
			frame: RequestFrame,
			dimension: D,
			action: A,
			principal: string,
			id: string,
			chain: ReadonlyMap<string, string>,
			relations: readonly RelationHold[] = [],
			revealing: readonly ContainerGrant[] = [],
			paths: readonly ContainerGrant[] = [],
		): Ref<D, A> {
			guard(frame, action, relations.length > 0 && revealing.length === 0 && paths.length === 0)
			return new Ref(MINT, issuer, frame, dimension, action, principal, id, chain, relations, revealing, paths)
		},
		within<D extends string, A extends string>(
			frame: RequestFrame,
			dimension: D,
			action: A,
			principal: string,
			values: readonly string[] | 'all',
			containers: readonly ContainerGrant[] = [],
			contained: readonly ContainerGrant[] = [],
			relations: readonly RelationHold[] = [],
			revealing: readonly ContainerGrant[] = [],
		): Within<D, A> {
			guard(
				frame,
				action,
				values !== 'all' && values.length === 0 && containers.length === 0 && contained.length === 0 && revealing.length === 0,
			)
			return new Within(MINT, issuer, frame, dimension, action, principal, values, containers, contained, relations, revealing)
		},
		app<A extends string>(frame: RequestFrame, action: A, principal: string): AppCapability<A> {
			guard(frame, action, false)
			return new AppCapability(MINT, issuer, frame, [action], principal, false)
		},
		anyOf<A extends string>(frame: RequestFrame, actions: readonly [A, ...A[]], principal: string): AppCapability<A> {
			for (const action of actions) guard(frame, action, false)
			return new AppCapability(MINT, issuer, frame, actions, principal, false)
		},
		publicApp<A extends string>(frame: RequestFrame, action: A, principal: string): AppCapability<A> {
			guard(frame, action, false)
			return new AppCapability(MINT, issuer, frame, [action], principal, true)
		},
	})
	const authority: CapabilityAuthority = freeze({
		resolve(capability: unknown): CapabilityGrant {
			const bound = readRef(capability) ?? readWithin(capability) ?? readApp(capability) ?? readRow(capability)
			if (bound === undefined || bound.issuer !== issuer) {
				throw new CapabilityRefusedError('not_minted', 'not a capability the framework minted: pass the ctx.target or ctx.within of this request')
			}
			const { grant, frame } = bound
			const what = `${describeGrant(grant)} for '${grant.kind === 'app' ? grant.actions.join("', '") : grant.action}'`
			if (frame.ended) {
				throw new CapabilityRefusedError(
					'ended',
					`the capability (${what}) belongs to request ${frame.id}, which has ended; never keep a capability past its request`,
				)
			}
			if (currentRequest.getStore() !== frame) {
				throw new CapabilityRefusedError(
					'foreign_work',
					`the capability (${what}) belongs to request ${frame.id}, not to the one running now; never share a capability`,
				)
			}
			return grant
		},

		row(grant: Omit<RowGrant, 'kind'>): RowRef<string, string> {
			const frame = currentRequest.getStore()
			if (frame === undefined || frame.ended) {
				throw new CapabilityRefusedError('ended', 'a claimed row is minted only inside the job attempt that claims it')
			}
			return new RowRef(MINT, issuer, frame, grant)
		},

		fence(): LeaseFence | null {
			return currentRequest.getStore()?.fence ?? null
		},

		standing(dimension: string, action: string): WithinGrant | undefined {
			const frame = currentRequest.getStore()
			return frame === undefined || frame.ended ? undefined : frame.standing?.(dimension, action)
		},
	})
	return freeze({ mint, authority })
}
