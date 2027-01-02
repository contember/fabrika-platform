import type { Locale } from './locale'
import type { MailTemplates } from './mail'
import type { DimensionValue, DimensionValueSource } from './scope-values'

export type PrincipalType = 'user' | 'service'

/**
 * Whether a person belongs to the organization (ADR-0051). An `external` principal holds only grants of a role its
 * application declares `external`; a service is always `internal`.
 */
export type PrincipalAffiliation = 'internal' | 'external'

/**
 * The principal kind of a workload credential (ADR-0022 "Principal kinds"): a contract job, a webhook, a public
 * procedure (named by its endpoint id), or the connector of a consuming application. IAM stores a workload principal as
 * a `service` row and mints its key with this kind, so a workload key is never a `machine` caller.
 */
export type WorkloadKind = 'job' | 'webhook' | 'public' | 'app'

export const WORKLOAD_KINDS = ['job', 'webhook', 'public', 'app'] as const satisfies readonly WorkloadKind[]

/** The principal kind a token carries in `ptype`: a stored principal type, or a workload kind. */
export type TokenPrincipalType = PrincipalType | WorkloadKind

export function isWorkloadKind(value: unknown): value is WorkloadKind {
	return value === 'job' || value === 'webhook' || value === 'public' || value === 'app'
}

/**
 * Where a resolved permission entry came from. Used for debuggability in the admin UI
 * ("why does this user have this permission?"); `can()`/`scopedTo()` ignore it.
 *  - 'grant'             — explicit `grants` row
 *  - 'bootstrap'         — IAM_BOOTSTRAP_ADMINS env match (resolution-time only)
 *  - `group:${groupRef}` — IdP group → role mapping (the `<org>/<team>` ref)
 *  - 'terminal'          — a grant of the terminal a person is signed in on (ADR-0067)
 */
export type PermissionSource = 'grant' | 'bootstrap' | 'terminal' | `group:${string}`

/**
 * A flat, app-owned scope coordinate — one dimension (`type`) and an opaque value.
 * Dimensions are INDEPENDENT: there is NO hierarchy/containment between them.
 * `value` is an opaque app-owned string; core never validates it.
 */
export interface Scope {
	type: string
	value: string
}

/** A dimension's name as a contract declares it; also the dimension of a scope an agent's grant is narrowed to. */
export const DIMENSION_NAME = /^[a-z][A-Za-z0-9_]*$/

/**
 * The pseudo-scope of a relation entry: `{ type: '~rel', value: <relation> }` means the action is held where a row of
 * the application names the principal in that relation. No dimension may start with `~`, so no reader that compares
 * scopes by `(type, value)` mistakes one for a dimension value, and none resolves it but the framework.
 */
export const RELATION_SCOPE_TYPE = '~rel'

/**
 * The pseudo-scope of a relation entry held inside one node: `{ type: '~relin', value: '<relation>:<dimension>:<node>' }`
 * means the action is held where a row names the principal in that relation, on rows that lie inside `node` of
 * `dimension`. IAM gives it a grant at that node of a role with `via`. Its own type, never `~rel`: a release that reads
 * `~rel` as "the relation anywhere" ignores this one and reaches less.
 */
export const RELATION_INSIDE_SCOPE_TYPE = '~relin'

/** A relation held inside one node of a dimension, as a `~relin` entry names it. */
export interface RelationInside {
	readonly relation: string
	readonly dimension: string
	readonly node: string
}

/**
 * The `~relin` scope of `relation` inside `node` of `dimension`. A relation or dimension name never holds `:` (the
 * contract's names do not), so the node, last, is read back verbatim, colons included; a name that holds one is refused.
 */
export function relationInsideScope(inside: RelationInside): Scope {
	if (inside.relation === '' || inside.dimension === '' || inside.relation.includes(':') || inside.dimension.includes(':')) {
		throw new Error('a relation held inside a node names a relation and a dimension without ":"')
	}
	return { type: RELATION_INSIDE_SCOPE_TYPE, value: `${inside.relation}:${inside.dimension}:${inside.node}` }
}

/** The relation, dimension and node of a `~relin` scope, or null for any other scope or a malformed value. */
export function parseRelationInside(scope: Scope): RelationInside | null {
	if (scope.type !== RELATION_INSIDE_SCOPE_TYPE) {
		return null
	}
	const first = scope.value.indexOf(':')
	const second = first === -1 ? -1 : scope.value.indexOf(':', first + 1)
	if (first <= 0 || second <= first + 1 || second === scope.value.length - 1) {
		return null
	}
	return { relation: scope.value.slice(0, first), dimension: scope.value.slice(first + 1, second), node: scope.value.slice(second + 1) }
}

/** A scope type no dimension, grant or key may name: IAM derives a `~` entry itself and never stores one. */
export function isReservedScopeType(type: string): boolean {
	return type.startsWith('~')
}

export interface PermissionEntry {
	action: string
	/** null = global / all scopes */
	scope: Scope | null
	source: PermissionSource
}

/**
 * Domain event apps emit. Only the app knows what changed.
 *
 * IMPORTANT: `diff`/`metadata` may carry sensitive values (settings can hold secrets).
 * The app MUST redact secret material before passing them — audit storage is verbatim
 * and long-lived; the IAM Worker stores what it receives as-is.
 */
export interface DomainEvent {
	action: string
	resourceType: string
	resourceId?: string
	diff?: unknown
	metadata?: unknown
}

export interface RoleDef {
	name: string
	description?: string
	permissions: string[]
	/**
	 * A membership role is granted only in a value of `scope`, never globally. `assignableBy` names the
	 * roles whose holders may assign it there: a membership role of the same scope, held there, or an
	 * application-wide role (one with no `member`), held there or globally. Absent, only an IAM
	 * administrator assigns it.
	 */
	member?: { scope: string; assignableBy?: string[] }
	/** An external principal may hold this membership role (ADR-0051). Only a membership role may declare it. */
	external?: true
	/**
	 * Relation → exact actions. A GLOBAL grant of this role also carries `{ action, scope: { type: '~rel', value:
	 * relation } }`: the application holds the action where one of its rows names the principal in that relation. A
	 * grant at a node carries `~relin` instead (`relationInsideScope`): the relation holds only inside that node. Only an
	 * internal role declares it.
	 */
	via?: Record<string, string[]>
}

/**
 * One scope dimension an app exposes. IAM evaluates every value as a flat scope; `in` only tells IAM
 * which dimension a share link's containment chain names next.
 */
export interface AppScopeDef {
	type: string
	label?: string
	/** The dimension that contains every value of this one (`note` is in `workspace`). */
	in?: string
	/** The membership role IAM grants the caller in a value it creates for them (`createScope`). */
	creator?: string
	/** The action that manages the members of a value, and the one that lists them. */
	members?: { manage: string; list: string }
	/**
	 * `labels`: a holder of `members.list` also sees each member's label (a user's spelling of its address). Absent, the
	 * labels stay with `members.manage`.
	 */
	directory?: 'labels'
	/**
	 * The actions of the endpoints on, in or below this dimension that look up one of its members (`findMember`). IAM
	 * answers a lookup only for one of them, held on the directory's value. Absent, no endpoint looks one up.
	 */
	lookups?: string[]
	/** The values the console offers for a grant in this dimension (ADR-0085); absent, it takes free text. */
	values?: DimensionValue[]
	/** The procedure IAM asks for this dimension's values as the administrator (ADR-0085 §4); absent, only `values` count. */
	valueSource?: DimensionValueSource
}

/**
 * The role keys IAM defines itself for every app. A built-in wins over an app role of the same key at
 * resolution, so a membership role, and any role of a contract application, may not use one.
 */
const BUILTIN_ROLE_KEY_LITERALS = ['admin'] as const

/** A role key IAM defines itself, as a type: `defineVocabulary` refuses a role of that name. */
export type BuiltinRoleKey = (typeof BUILTIN_ROLE_KEY_LITERALS)[number]

export const BUILTIN_ROLE_KEYS: readonly string[] = BUILTIN_ROLE_KEY_LITERALS

/** One action in an app's catalog (used for validation + admin UI discovery). */
export interface AppActionDef {
	action: string
	description?: string
}

/** An action a grant to an agent must name, and whether a person holds it through a relation only. */
export interface AppConsentActionDef extends AppActionDef {
	held?: 'relation'
}

/** A share-link mount: what a link key of the mount carries and who may issue one. */
export interface AppLinkMountDef {
	/** The dimension of the object a link is bound to. */
	dimension: string
	/** Exact actions frozen into every key, on the bound object. */
	grants: string[]
	/** The action the issuer must hold on the object or a value containing it. */
	issuedBy: string
	/** The longest a link of the mount may live, in days. */
	maxDays: number
}

/**
 * An endpoint whose request may spend the caller's membership authority. IAM issues a delegation grant
 * only for one of these: `members` for an endpoint whose action is the dimension's `members.manage`,
 * `creates` for one that creates a value of the dimension.
 */
export interface AppDelegationDef {
	action: string
	dimension: string
	purpose: 'members' | 'creates'
}

/** An app's full authz vocabulary, declared in the app's code, reconciled into IAM. */
export interface AppSchema {
	scopes: AppScopeDef[]
	/** The actions a grant may name. */
	actions: AppActionDef[]
	/**
	 * The actions held through a relation only, which a role gives through `via` and a job may hold; a contract application
	 * alone declares them. A list of its own, not a mark on an entry of `actions`: an IAM that does not know it reads a `via`
	 * or a job of an action it cannot find and refuses the schema, so none stores one as an action anyone may be granted.
	 */
	relationActions?: AppActionDef[]
	/**
	 * The actions an agent's grant holds only when it names them (`consent: 'explicit'`, ADR-0109), those held through a
	 * relation only among them; a contract application alone declares them. A person's grant may name one as any other
	 * action. A list of its own for the reason `relationActions` is one: an IAM that does not know it refuses the schema,
	 * so none gives an agent an action its person was never asked about.
	 */
	consentActions?: AppConsentActionDef[]
	/** role_key -> def; these are origin='app' roles. */
	roles: Record<string, RoleDef>
	/** Compiled from a contract (`schemaFromContract`): IAM then refuses every wildcard action written for the app. */
	contract?: boolean
	/** Link mount id -> its definition. Removing a mount revokes its keys. */
	links?: Record<string, AppLinkMountDef>
	/** Endpoint id -> what the endpoint may spend through a delegation grant. */
	delegations?: Record<string, AppDelegationDef>
	/**
	 * The workloads of a contract application and their exact actions. A workload key resolves to these actions, app-wide,
	 * and to nothing once its workload is no longer declared; removing one revokes its keys.
	 */
	workloads?: AppWorkloadDef[]
	/** The language IAM speaks to the app's people; absent, IAM's default. */
	locale?: Locale
	/** The name IAM shows on its pages and e-mails for the app; absent, a wording without a name. */
	displayName?: string
	/** The app's wording of IAM's e-mails, by message and language; absent, IAM's own. */
	mail?: MailTemplates
	/**
	 * The application's own people, every holder of one of its roles. A holder of `manage`, globally at the app, grants and
	 * revokes the app's global roles in IAM's console within its own actions; a holder of `list`, globally, reads the
	 * directory (`listAppMembers`). Absent, only an IAM administrator grants them and nobody lists them. A holder of
	 * `signOut`, globally, may sign any of them out of the installation through the application (ADR-0104 §6).
	 */
	members?: { manage: string; list: string; signOut?: string }
	/** `labels`: a holder of the app's `members.list` also sees each member's label. Absent, labels stay with `members.manage`. */
	directory?: 'labels'
	/** The app's identification page for a person at an enrolled terminal (ADR-0067); absent, no terminal lists it. */
	terminal?: { identify: string }
	/**
	 * A group of the contract admits the caller `agent` (ADR-0090): the environment's origin is then an OAuth resource of
	 * the agent client. Absent or false, IAM serves the environment to no agent.
	 */
	agentCallers?: boolean
}

/**
 * A job, a webhook or a public procedure (`public`, named by its endpoint id) of a contract application, or a consuming
 * application of its exports (`app`, named by that application's id): the actions its credential carries.
 */
export interface AppWorkloadDef {
	kind: WorkloadKind
	name: string
	actions: string[]
	/**
	 * A job only: the link mount whose links it may issue (`issueLink`) and revoke, its own only. Its actions hold the
	 * mount's `issuedBy` and every grant, app-wide, so the job issues for any object of the mount's dimension.
	 */
	issues?: string
	/**
	 * A job only: it asks again for the sign-outs IAM did not answer (`signOut`). An application with no such job signs
	 * nobody out, because a request IAM missed would never end.
	 */
	finishesSignOuts?: true
	/** One job at most: it hears of people whose access to the application ended or came back (`memberChanges`). */
	memberChanges?: true
}

/**
 * App-aware role lookup. The worker layers a built-in cross-app source (admin) over a
 * per-app DB source. `app` is the calling app id; null = cross-app/built-in only.
 */
export interface RoleSource {
	getRole(app: string | null, key: string): RoleDef | undefined
	listRoles(app: string | null): Record<string, RoleDef>
}
