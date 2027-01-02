// Which objects `scoped` created, and the framework side of each. Module-private state: the only readers are
// `store.ts`, which registers and builds the framework's stores, `framework.ts`, which `@fabrika/app` alone imports, and `testing.ts`, which only test
// files may import.

import type { Admissions } from './admissions'
import type { ContainerGrant, RelationHold } from './capability'
import type { Session } from './database'
import type { WebhookTables } from './framework-tables'
import type { JobLeases } from './job-leases'
import type { JobWakes } from './job-wakes'
import type { LiveChanges } from './live-changes'
import type { MemberStates } from './member-changes'
import type { Notifications } from './notifications'
import type { DataAccess } from './orm'
import type { PushSubscriptions } from './push-subscriptions'
import type { RequestReceipts } from './request-receipts'
import type { SignOutRequests } from './sign-out-requests'
import type { DataLayerRuntime, TableContext, TableProbe } from './store'
import type { StoredFiles } from './stored-files'

/**
 * Answers what the framework's access check reads from the database: an object's containers, by dimension. `using` is
 * the session to read in (a job's transaction, which sees the object it just wrote); a statement of its own otherwise.
 */
export type Locator = (dimension: string, id: string, using?: Session) => Promise<ReadonlyMap<string, string> | null>

/** Whether an active row of `relation`'s source names `principal` at `node`: what a Ref held through it is minted on. */
export type RelationCheck = (relation: string, node: string, principal: string) => Promise<boolean>

/**
 * Whether a row `relation` reaches for `principal` reveals `node` of `dimension` now: what a Ref held through a reveal
 * is minted on.
 */
export type RevealCheck = (relation: string, dimension: string, node: string, principal: string, action: string) => Promise<boolean>

/**
 * Of `relations` and `paths`, the caller's relations and grants of `action` that reach the object `id` of `dimension`
 * through a secondary path that holds the action for a Ref (`writeThrough`), or through a relation row or reveal: what a
 * Ref held through a path is minted on, and carries.
 */
export type PathCheck = (
	dimension: string,
	id: string,
	action: string,
	principal: string,
	relations: readonly RelationHold[],
	paths: readonly ContainerGrant[],
) => Promise<{ readonly relations: readonly RelationHold[]; readonly paths: readonly ContainerGrant[] }>

/**
 * Of `values`, the caller's grants of `action` at nodes of `revealing`, those whose row reveals `node` of `dimension` to
 * its members now: what a Ref held through member reveals is minted on, and carries.
 */
export type MemberRevealCheck = (
	revealing: string,
	values: readonly string[],
	dimension: string,
	node: string,
	action: string,
) => Promise<readonly string[]>

/** What the framework writes itself: its own `fabrika_*` tables. Usable once bound. */
export interface FrameworkTables {
	readonly webhooks: WebhookTables
	readonly jobs: JobLeases
	/** A job's durable pending work (`fabrika_wakes`), which follows its lease, and the scheduler's next wake over both. */
	readonly wakes: JobWakes
	/** A procedure's admission buckets, the challenge tokens it accepted and its byte budget. */
	readonly admissions: Admissions
	/** Every stored file (`fabrika_files`): staged before its object, claimed at its first reference, swept unreferenced. */
	readonly files: StoredFiles
	/** The answers of keyed mutations, read and written in the invocation's transaction (ADR-0078). */
	readonly receipts: RequestReceipts
	/** The browsers' Web Push subscriptions (ADR-0088), read and written in the invocation's transaction. */
	readonly push: PushSubscriptions
	/** The notifications written for people (ADR-0088 §6), which the inbox answers. */
	readonly notifications: Notifications
	/** The requests to end a person's sessions (ADR-0104 §6), kept until IAM decided each. */
	readonly signOuts: SignOutRequests
	/** What transactions wrote down of their changes for the open pages, until it is told (ADR-0106). */
	readonly live: LiveChanges
	/** Whose access changed, for the job that declares `memberChanges` (ADR-0111), and how far the reading of it got. */
	readonly members: MemberStates
}

/** A connection of the layer and its locator. Only its holder can `release` it, which lets the layer be bound again. */
export interface ProvisionalBinding {
	readonly locate: Locator
	readonly relates: RelationCheck
	readonly reveals: RevealCheck
	readonly holdsThrough: PathCheck
	readonly revealsToMembers: MemberRevealCheck
	release(): void
}

export interface FrameworkSide {
	/** Connects the layer once and answers its binding; a call while one is connected throws. */
	bind(runtime: DataLayerRuntime): ProvisionalBinding
	readonly framework: FrameworkTables
	/** The untyped handle over one table that `@fabrika/db/testing` hands the policy isolation kit. */
	probe(table: string): TableProbe
	/** One table's context, for the framework's own store builders (`defineStore`, `@fabrika/db/testing`). */
	tableContext(table: string, mode: 'dimension' | 'child'): TableContext
	/** The mini-ORM: invocation transactions and the handles of `ctx.db`; usable once bound. */
	readonly data: DataAccess
}

// Captured when the module loads, before application code: a later patch to WeakMap does not change the registry.
const registry = new WeakMap<object, FrameworkSide>()
const weakGet: (this: WeakMap<object, FrameworkSide>, key: object) => FrameworkSide | undefined = WeakMap.prototype.get
const weakSet: (this: WeakMap<object, FrameworkSide>, key: object, value: FrameworkSide) => WeakMap<object, FrameworkSide> = WeakMap.prototype.set
const apply = Reflect.apply

export function register(database: object, side: FrameworkSide): void {
	apply(weakSet, registry, [database, side])
}

/** The framework side of an object `scoped` created; undefined for anything else, a structural copy included. */
export function frameworkSideOf(value: unknown): FrameworkSide | undefined {
	return typeof value === 'object' && value !== null ? apply(weakGet, registry, [value]) : undefined
}
