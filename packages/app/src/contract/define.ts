// `defineContract`: the application's whole access surface as data. Browser-safe: it builds plain objects and
// holds zod schemas; it validates nothing at runtime, `compileContract` does.

import type {
	BuiltinRoleKey,
	ChallengeProvider,
	DimensionValue,
	Locale,
	MailTemplates,
	RelayMethod,
	RpcCaller,
	WebhookScheme,
} from '@fabrika/auth-core'
import type { z } from 'zod/v4'
import type { DataObject, DataSchema, ZodOf } from '../schema/data-schema'
import {
	type CronDeclaration,
	type CspDeclaration,
	type ExportAccessDeclaration,
	type ExportDeclaration,
	type FileKindDeclaration,
	type HealthMountDeclaration,
	type ImportDeclaration,
	type LinkAccessDeclaration,
	type LinkMountDeclaration,
	type ProcedureDeclaration,
	type ProcedureTreeDeclaration,
	type ProcedureType,
	type RelayMountDeclaration,
	type RelayStepDeclaration,
	type RpcMountDeclaration,
	type SpaAccessDeclaration,
	type SpaMountDeclaration,
	unknownOptions,
	type WebhookMountDeclaration,
} from './declaration'
import { ContractError } from './problems'
import type { TokenPurposes } from './token'

export type Path = `/${string}`

/** Whether `value` is written as a `Path`; what `buildArtifact` refuses of one is a separate check. */
export function isPath(value: string): value is Path {
	return value.startsWith('/')
}

/** A job attempt's time limit: 14 minutes by default, at most a day. A job reads no body, so it has no `maxBytes`. */
export interface JobLimitsOption {
	readonly timeoutMs?: number
}

/**
 * Any zod 4 schema, or one held as data (`@fabrika/app/schema`). `compileContract` refuses every form outside the
 * contract subset.
 */
export type Schema = z.core.$ZodType | DataSchema

/** What a schema admits once parsed. */
export type SchemaOutput<S> = z.output<ZodOf<S>>

/** What a schema takes before parsing. */
export type SchemaInput<S> = z.input<ZodOf<S>>

/**
 * An input object. zod 4's types do not tell `z.object` from `z.strictObject`, so the type refuses only loose
 * objects; `compileContract` and `@fabrika/check` refuse `z.object` too.
 */
export type InputSchema = z.ZodObject<z.core.$ZodShape, z.core.$ZodObjectConfig> | DataObject<z.core.$ZodShape, z.core.$ZodObjectConfig>

type LooseMessage = 'a loose object admits undeclared keys: declare it with z.strictObject({ … })'

/** `S`, unless it is an object that admits undeclared keys (`.loose()`, `.passthrough()`, `.catchall()`). */
export type NotLoose<S> = S extends Schema ? LooseChecked<S, ZodOf<S>> : S

type LooseChecked<S, Z> = Z extends z.ZodObject<z.core.$ZodShape, infer Config extends z.core.$ZodObjectConfig>
	? string extends keyof Config['out'] ? LooseMessage : S
	: S

/** Fields a builder sets itself: an options object that carries one does not type-check. */
type Owned<K extends string> = { readonly [P in K]?: never }

export type WildcardMessage = 'an action is exact: a role grants listed actions, and * is not an action'

/** What a vocabulary's role of a reserved name must be instead: the refusal, at the role's own line. */
export type ReservedRoleMessage =
	`${BuiltinRoleKey} is a role IAM defines itself for every application (reserved: ${BuiltinRoleKey}): choose another name`

/** A vocabulary's roles: each a `RoleDef`, and none of a name IAM reserves. */
export type RoleDefs<A extends string, D extends string, R extends string> =
	& { readonly [K in R]: RoleDef<A, D, NoInfer<R>> }
	& (string extends R ? unknown : { readonly [K in NoInfer<R> & BuiltinRoleKey]: ReservedRoleMessage })

// ── Vocabulary ──────────────────────────────────────────────────────────────────────────────────

export interface DimensionDef<A extends string, D extends string, R extends string> {
	/** Containment: every value of this dimension lies in exactly one value of `in`. */
	readonly in?: D
	/** `creates: <dimension>` mints a value and grants the caller this role in it. */
	readonly creator?: R
	/** The action that manages the dimension's members, and the one that lists them. */
	readonly members?: { readonly manage: A; readonly list: A }
	/**
	 * `'labels'`: `ctx.members.list()` of a `members.list` endpoint also answers each member's label, for a people
	 * picker. A user's label spells its address, so this widens what members see of each other: a reviewed declaration.
	 */
	readonly directory?: 'labels'
	/**
	 * The values the console offers as checkboxes when an administrator grants a role in this dimension, each with an
	 * optional label (ADR-0085). Information for the person who grants, never a check: IAM takes a value outside it.
	 * Absent, the console takes free text.
	 */
	readonly values?: readonly DimensionValue[]
	/**
	 * The query procedure, by its endpoint id (`'<mount>.<name>'`), that answers this dimension's values for the
	 * administrator who grants (ADR-0085 §4). IAM calls it through the proxy as that person, so it answers the values
	 * the person may see: declare it `access: { action, over: '<dimension>' }`, with no input, answering
	 * `{ values: [{ value, label? }] }`. Information for the console, never a check; `values`, when declared, is the
	 * list the console falls back to.
	 */
	readonly valuesFrom?: string
}

export interface RoleDef<A extends string, D extends string, R extends string> {
	/** Exact actions only: `'*'` and `'notes.*'` are not actions of this contract. */
	readonly grants: readonly A[]
	/**
	 * A membership role, granted in one value of `scope`. `assignableBy` names who may assign it there: a holder of one
	 * of its membership roles of `scope` in that value, or of an application-wide role (one with no `member`) globally.
	 */
	readonly member?: { readonly scope: D; readonly assignableBy: readonly R[] }
	/**
	 * An external principal, a person from outside the organization, may hold this membership role (ADR-0051). Absent,
	 * only internal people hold it. Only a role with `member` may declare it; an internal person may hold it too.
	 */
	readonly external?: true
	/**
	 * Relation → actions: a holder of this role, granted globally, holds them at each node a row of the relation's
	 * source names them at (`via: { owner: ['projects.edit'] }`). A grant at a value holds them only on rows inside that
	 * value, so a membership role's relation has the role's dimension or one inside it. An external role takes none.
	 */
	readonly via?: { readonly [relation: string]: readonly A[] }
}

/** A relation of the vocabulary: a table's rows name a principal at a node of `dimension` (`confers` on that table). */
export interface RelationDef<D extends string> {
	readonly dimension: D
}

export interface Vocabulary<A extends string, D extends string, R extends string>
	extends Presentation, AppPeople<A>, AppTerminal, AppNotifications, AppRealtime, AppDatabase, AppMarkedActions
{
	readonly app: string
	readonly dimensions: { readonly [K in D]: DimensionDef<A, D, R> }
	readonly actions: { readonly [K in A]: string }
	readonly roles: { readonly [K in R]: RoleDef<A, D, R> }
	readonly relations?: { readonly [name: string]: RelationDef<D> }
}

/**
 * An action held through a relation only (ADR-0103): a role gives it through `via`, so a person holds it where a row names
 * them, and no direct grant carries it, the built-in `admin` included. A cron job may hold it, as its approval says.
 */
export interface RelationOnlyAction {
	/** What IAM and the approval show for the action, as the plain text of any other action is. */
	readonly label: string
	readonly held: 'relation'
	readonly consent?: 'explicit'
}

/**
 * An action a person has to allow by name before an agent acting for them holds it (ADR-0109). The device page shows it
 * unchecked, and a grant that names no action does not hold it. The person's own use of the application is not affected.
 */
export interface ConsentAction {
	readonly label: string
	readonly consent: 'explicit'
	readonly held?: 'relation'
}

/** An action as the vocabulary writes it: its description, or `{ label }` with `held: 'relation'`, `consent: 'explicit'` or both. */
export type ActionDef = string | RelationOnlyAction | ConsentAction

/** The names of the actions declared `held: 'relation'`, as `defineVocabulary` keeps them beside every action's text. */
export interface AppRelationActions {
	readonly relationActions?: readonly string[]
}

/** The names of the marked actions, those declared `consent: 'explicit'` with them. */
export interface AppMarkedActions extends AppRelationActions {
	readonly consentActions?: readonly string[]
}

/** The actions an application writes, as the vocabulary keeps them: each one's text, and the names of the marked ones. */
export function actionsOf<A extends string>(
	vocabulary: AppMarkedActions & { readonly actions: { readonly [K in A]: ActionDef } },
): AppMarkedActions & { readonly actions: { readonly [K in A]: string } } {
	const texts: { [K in A]: ActionDef } = { ...vocabulary.actions }
	const relationActions = [...(vocabulary.relationActions ?? [])]
	const consentActions = [...(vocabulary.consentActions ?? [])]
	for (const action in texts) {
		const declared = texts[action]
		if (typeof declared === 'string') continue
		if (!isMarked(declared)) {
			throw new ContractError([
				`action '${action}': ${
					JSON.stringify(declared)
				} is no action (allowed: '<description>', or { label: '<description>' } with held: 'relation', consent: 'explicit' or both)`,
			])
		}
		texts[action] = declared.label
		if (declared.held !== undefined) relationActions.push(action)
		if (declared.consent !== undefined) consentActions.push(action)
	}
	if (!areTexts(texts)) {
		throw new ContractError(['actions: an action is its description, or { label, held, consent }'])
	}
	return {
		actions: texts,
		...(relationActions.length === 0 ? {} : { relationActions: relationActions.sort() }),
		...(consentActions.length === 0 ? {} : { consentActions: consentActions.sort() }),
	}
}

/** Whether an object an application wrote is a marked action: only the fields there are, and at least one mark. */
function isMarked(declared: RelationOnlyAction | ConsentAction): boolean {
	const allowed: Readonly<Record<string, (value: unknown) => boolean>> = {
		label: (value) => typeof value === 'string',
		held: (value) => value === 'relation',
		consent: (value) => value === 'explicit',
	}
	const fields = Object.entries(declared)
	return Object.hasOwn(declared, 'label') && fields.length > 1 && fields.every(([field, value]) => allowed[field]?.(value) === true)
}

function areTexts<A extends string>(actions: { readonly [K in A]: ActionDef }): actions is { readonly [K in A]: string } {
	return Object.values(actions).every((action) => typeof action === 'string')
}

/** The actions that manage and list the application's own people, and the one that signs them out. */
export interface AppMembers<A extends string> {
	readonly manage: A
	readonly list: A
	/**
	 * Whose global holder may sign another of the application's people out of the whole installation, through a mutation
	 * that declares `signsOut: 'members'` (ADR-0104 §6). Left out, everybody signs only themselves out.
	 */
	readonly signOut?: A
}

/**
 * The application's own people: every holder of one of its roles, globally or in a value. A holder of `members.manage`,
 * globally, grants and revokes the application's global roles in IAM's console within its own actions; an `app: true`
 * endpoint whose action is `members.list` reads them (`ctx.members.list()`).
 */
export interface AppPeople<A extends string> {
	readonly members?: AppMembers<A>
	/** `'labels'`: the directory also answers each person's label to a `members.list` holder. A reviewed declaration. */
	readonly directory?: 'labels'
}

/** A vocabulary's people fields, copied one by one: each exists only when declared. */
export function peopleOf<A extends string>(vocabulary: AppPeople<A>): AppPeople<A> {
	return {
		...(vocabulary.members === undefined ? {} : {
			members: {
				manage: vocabulary.members.manage,
				list: vocabulary.members.list,
				...(vocabulary.members.signOut === undefined ? {} : { signOut: vocabulary.members.signOut }),
			},
		}),
		...(vocabulary.directory === undefined ? {} : { directory: vocabulary.directory }),
	}
}

/** The page that identifies a person at an enrolled terminal (ADR-0067). */
export interface TerminalDeclaration {
	/** An absolute path on the application's own origin, served by a public SPA mount; IAM appends `?identification=<id>`. */
	readonly identify: Path
}

/**
 * `terminal: { identify: '/identify' }`: the application identifies a person at an enrolled terminal on that page and
 * asserts who stands there (`ctx.terminals`). IAM sends a terminal's browser there only for an application its
 * administrator lists on the terminal. A reviewed declaration.
 */
export interface AppTerminal {
	readonly terminal?: TerminalDeclaration
}

/** A vocabulary's terminal, copied field by field: it exists only when declared. */
export function terminalOf(vocabulary: AppTerminal): AppTerminal {
	return vocabulary.terminal === undefined ? {} : { terminal: { identify: vocabulary.terminal.identify } }
}

/**
 * `notifications: true`: the application notifies people through Web Push (ADR-0088). The framework then serves its
 * service worker and the rows under `/__fabrika/push`. A reviewed declaration.
 */
export interface AppNotifications {
	readonly notifications?: true
}

/** A vocabulary's notifications declaration, copied: it exists only when declared. */
export function notificationsOf(vocabulary: AppNotifications): AppNotifications {
	return vocabulary.notifications === undefined ? {} : { notifications: vocabulary.notifications }
}

/**
 * `realtime: true`: an open page of the application learns that something it shows changed (ADR-0105). The framework then
 * serves the rows of the live connection under `/__fabrika/live`. A reviewed declaration.
 */
export interface AppRealtime {
	readonly realtime?: true
}

/** A vocabulary's realtime declaration, copied: it exists only when declared. */
export function realtimeOf(vocabulary: AppRealtime): AppRealtime {
	return vocabulary.realtime === undefined ? {} : { realtime: vocabulary.realtime }
}

/**
 * `database: 'owned'`: the application runs on another runtime framework and owns its database (ADR-0098). Its contract
 * declares no data layer (no tables, migrations, files, jobs, services or imports), and the platform reads none; its RPC
 * mounts admit people only. A `defineContract` declaration only; the staged kit's vocabulary takes none.
 */
export interface AppDatabase {
	readonly database?: 'owned'
}

/** A vocabulary's database declaration, copied: it exists only when declared. */
export function databaseOf(vocabulary: AppDatabase): AppDatabase {
	return vocabulary.database === undefined ? {} : { database: vocabulary.database }
}

/** How IAM names the application to a person: on its sign-in, password and invitation pages, and in its e-mails. */
export interface Presentation {
	/** The language of those pages and e-mails; absent, the installation's default. */
	readonly locale?: Locale
	/** The application's name there, plain text of one short line; absent, a wording without a name. */
	readonly displayName?: string
	/** The application's subject and text of IAM's e-mails, by message and language; absent, IAM's own wording. */
	readonly mail?: MailTemplates
}

/** A vocabulary's presentation fields, copied one by one: each exists only when declared. */
export function presentationOf(vocabulary: Presentation): Presentation {
	return {
		...(vocabulary.locale === undefined ? {} : { locale: vocabulary.locale }),
		...(vocabulary.displayName === undefined ? {} : { displayName: vocabulary.displayName }),
		...(vocabulary.mail === undefined ? {} : { mail: vocabulary.mail }),
	}
}

/**
 * Top-level dimensions that declare a `creator` role; only they can be the target of `creates`. IAM creates a value
 * with no container (`createScope`); a contained value is a row its container's members insert.
 */
export type CreatableDimension<Dims> =
	& {
		[K in keyof Dims]: Dims[K] extends { readonly creator: string } ? Dims[K] extends { readonly in: string } ? never : K : never
	}[keyof Dims]
	& string

// ── Access requirements ─────────────────────────────────────────────────────────────────────────

export interface MemberAccess {
	readonly member: true
}
export interface OverAccess<A extends string, D extends string> {
	readonly action: A
	readonly over: D
}
export interface InAccess<A extends string, D extends string, F extends string> {
	readonly action: A
	readonly in: D
	readonly from: F
}
export interface OnAccess<A extends string, D extends string, F extends string> {
	readonly action: A
	readonly on: D
	readonly from: F
}
export interface CreatesAccess<A extends string, D extends string> {
	readonly action: A
	readonly creates: D
}
/** The action held as a global grant: data of the whole application (`ctx.db.app`). */
export interface AppAccess<A extends string> {
	readonly action: A
	readonly app: true
}
/**
 * Any one of two to sixteen actions held as a global grant (a group procedure's only): `ctx.app` holds the listed actions
 * the caller holds, and `ctx.db.app` reaches what any of them reaches.
 */
export interface AnyOfAccess<A extends string> {
	readonly anyOf: readonly [A, A, ...A[]]
	readonly app: true
}
export interface LinkAccess<A extends string> {
	readonly action: A
}
/**
 * Anyone opens it, with no session: an SPA whose page reaches only the anonymous endpoints, or a procedure whose
 * handler runs as its own workload, holding the `actions` declared beside it.
 */
export interface PublicAccess {
	readonly public: true
}

/** Without an `input`, TS infers `I` as its whole constraint, not the `null` default; both mean "no input". */
export type InputOf<I> = [I] extends [InputSchema] ? SchemaOutput<I> : Record<never, never>

/** Input fields of string type: the only fields a scope value can be read from. */
export type StringField<In> = { [K in keyof In]-?: In[K] extends string ? K : never }[keyof In] & string

/** One of several capabilities: an action listed over a dimension, or held on or in the value an input field names. */
export type CapabilityAccess<A extends string, D extends string, In> =
	| OverAccess<A, D>
	| InAccess<A, D, StringField<In>>
	| OnAccess<A, D, StringField<In>>

/**
 * Several capabilities, by the name the handler reads each under (`ctx.capabilities.<name>`): an operation that reads
 * one dimension and writes another holds both, each checked and minted as its own access form would be.
 */
export interface CapabilitiesAccess<C> {
	readonly capabilities: C
}

export type QueryAccess<A extends string, D extends string, In> =
	| MemberAccess
	| OverAccess<A, D>
	| InAccess<A, D, StringField<In>>
	| OnAccess<A, D, StringField<In>>
	| AppAccess<A>
	| CapabilitiesAccess<{ readonly [name: string]: CapabilityAccess<A, D, In> }>

export type MutationAccess<A extends string, D extends string, CD extends string, In> = QueryAccess<A, D, In> | CreatesAccess<A, CD>

// ── Endpoints and mounts ────────────────────────────────────────────────────────────────────────

export interface Procedure<T extends ProcedureType, I extends InputSchema | null, O extends Schema, Acc> extends ProcedureDeclaration<Schema, Acc> {
	readonly type: T
	readonly input: I | null
	readonly output: O
}

export type ProcedureTree = ProcedureTreeDeclaration<Schema>

export type LinkProcedureTree = ProcedureTreeDeclaration<Schema, LinkAccessDeclaration>

/** Exports serve queries only: a read-only context, so retrying one is safe. */
export interface QueryTree {
	readonly [name: string]: (ProcedureDeclaration<Schema, ExportAccessDeclaration> & { readonly type: 'query' }) | QueryTree
}

export interface ProcedureDef<I, O, Acc> extends Owned<'~kind' | 'type'> {
	readonly input?: I & NotLoose<I>
	readonly output: O & NotLoose<O>
	readonly access: Acc
}

/** `C` names the callers of its credentialed procedures; `readonly []` when every procedure is public. */
export interface RpcMount<C extends readonly RpcCaller[], T extends ProcedureTree> extends RpcMountDeclaration<Schema> {
	readonly callers: C
	readonly procedures: T
}

export interface LinkMount<D extends string, G extends string, IB extends string, T extends LinkProcedureTree> extends LinkMountDeclaration<Schema> {
	readonly dimension: D
	readonly grants: readonly G[]
	readonly issuedBy: IB
	readonly procedures: T
}

export interface SpaMount<Acc extends SpaAccessDeclaration> extends SpaMountDeclaration {
	readonly access: Acc
}

export type HealthMount = HealthMountDeclaration

export interface WebhookMount<B extends string, Acts extends string, I extends Schema> extends WebhookMountDeclaration<Schema> {
	readonly boundTo: B
	readonly actions: readonly Acts[]
	readonly input: I
}

/** A relay step, handled: its strict input and its output. */
export interface RelayStep<I extends InputSchema, O extends Schema> extends RelayStepDeclaration<Schema> {
	readonly input: I
	readonly output: O
}

/** A relay's steps, by the name its handler calls each under (`ctx.run.<name>`). */
export interface RelaySteps {
	readonly [name: string]: RelayStep<InputSchema, Schema>
}

/**
 * An external token issuer a relay trusts (ADR-0100 "Issuers"): `ctx.verify.<name>(token, { audience })` checks a token
 * it signed. `algorithms` defaults to `['RS256']`; `maxAgeMs`, the oldest `iat` accepted, to 10 minutes, at most an hour.
 */
export interface RelayIssuer {
	/** The token's exact `iss`. */
	readonly issuer: `https://${string}`
	/** Where its JSON Web Key Set is. */
	readonly jwks: `https://${string}`
	readonly algorithms?: readonly ('ES256' | 'RS256')[]
	readonly maxAgeMs?: number
	/**
	 * What a key set older than an hour answers while its refresh fails. By default it keeps verifying for a day;
	 * `'refuse'` makes every token that needs the key set `unavailable` until a refresh succeeds; a `malformed` token or
	 * an undeclared `algorithm` is still refused as such.
	 */
	readonly keysUnavailable?: 'refuse'
}

/** A relay's issuers, by the name its handler verifies under (`ctx.verify.<name>`). */
export interface RelayIssuers {
	readonly [name: string]: RelayIssuer
}

/** A relay, handled: the contract mounts it by name. */
export interface RelayMount<M extends RelayMethod, Acts extends string, St extends RelaySteps> extends RelayMountDeclaration<Schema> {
	readonly methods: readonly M[]
	readonly actions: readonly Acts[]
	readonly steps: St
}

/** The files of a kind whose types the framework verifies from their first bytes. */
interface VerifiedFiles {
	readonly types: readonly [string, ...string[]]
	/**
	 * Each file is shown, not downloaded (`Content-Disposition: inline`): a feed or a sitemap a machine reads. Every
	 * type is an inert image or `application/xml`, `text/xml`, `application/rss+xml`, `application/atom+xml`.
	 */
	readonly inline?: boolean
	readonly opaque?: false
}

/**
 * The files of a kind that admits any bytes: a type nobody verified. The type a client claims is dropped; each file is an
 * `application/octet-stream` attachment, and its reference says `opaque: true`, so a screen can warn before the download.
 */
interface OpaqueFiles {
	readonly opaque: true
	readonly types?: undefined
	readonly inline?: undefined
}

/** A file kind `c.files({ … })` declares: what a file column of that kind holds. */
export interface FileKind extends FileKindDeclaration {}

export interface CronJob<Acts extends string> extends CronDeclaration {
	readonly actions: readonly Acts[]
}

export interface Export<T extends QueryTree> extends ExportDeclaration<Schema> {
	readonly procedures: T
}

export type AnyMount =
	| RpcMount<readonly RpcCaller[], ProcedureTree>
	| LinkMount<string, string, string, LinkProcedureTree>
	| SpaMount<SpaAccessDeclaration>
	| HealthMount
	| WebhookMount<string, string, Schema>
	| RelayMount<RelayMethod, string, RelaySteps>

/** What the callback of `defineContract` returns: mounts by name, and the sections `SURFACE_SECTIONS` names. */
export interface SurfaceSections {
	readonly files?: { readonly [name: string]: FileKind }
	readonly jobs?: { readonly [name: string]: CronJob<string> }
	readonly exports?: { readonly [name: string]: Export<QueryTree> }
	readonly imports?: { readonly [name: string]: ImportDeclaration }
	readonly csp?: CspDeclaration
	/** The token purposes; a kit contract takes them from `defineApp`'s options. */
	readonly tokens?: TokenPurposes
	/** The private services the application runs, by name (ADR-0097); a kit site that calls one names it in `services`. */
	readonly services?: { readonly [name: string]: ServiceOptions }
}

/**
 * One private service (ADR-0097): an image pinned by digest (`docker.io/<namespace>/<repository>@sha256:<digest>`, a
 * private ECR or Artifact Registry), the port it serves HTTP on, the least vCPUs and memory it needs, how many instances
 * run at once, and the exact `https:` or `http:` origins it may call. It holds no secret and has no route.
 */
export interface ServiceOptions {
	readonly image: string
	readonly port: number
	readonly vcpu?: number
	readonly memoryMib?: number
	readonly maxInstances: number
	readonly egress?: readonly string[]
}

export interface Surface extends SurfaceSections {
	readonly [name: string]: AnyMount | SurfaceSections[keyof SurfaceSections]
}

/** A public procedure's challenge, by provider: Turnstile, verified at Cloudflare, or ALTCHA, which the application issues and verifies. */
export type ChallengeOption = TurnstileChallengeOption | AltchaChallengeOption

interface ChallengeOptionBase {
	readonly provider: ChallengeProvider
	/** The application variable that holds the provider's secret (Turnstile's) or the HMAC key (ALTCHA's): a name, never the value. */
	readonly secret: string
	/**
	 * The widget's `action`, which the verification expects back: at most 32 letters, digits, `_` and `-`. The endpoint id
	 * with `_` for `.` by default (`api_visitors_register`).
	 */
	readonly action?: string
}

export interface TurnstileChallengeOption extends ChallengeOptionBase {
	readonly provider: 'turnstile'
	/** Served by every SPA mount at `<prefix>/__fabrika-config.json`, so the page renders the widget with it. */
	readonly siteKey?: string
}

/** The page fetches its challenge from `GET /__fabrika/challenge/<action>` (`challengeUrl` of `@fabrika/app/client`). */
export interface AltchaChallengeOption extends ChallengeOptionBase {
	readonly provider: 'altcha'
	/**
	 * The PBKDF2 iterations of one attempt, 1000 to 18000; 5000 by default. A browser makes up to 10000 attempts, about
	 * 5000 on average, and the build refuses a cost a slow phone would not solve within 90 s or half of `maxAgeMs`.
	 */
	readonly cost?: number
	/** How long a challenge may be solved and submitted, in ms, 60 s to an hour; ten minutes by default. */
	readonly maxAgeMs?: number
}

export interface LinkKit<A extends string> {
	query<const Acc extends LinkAccess<A>, O extends Schema, I extends InputSchema | null = null>(
		def: ProcedureDef<I, O, Acc>,
	): Procedure<'query', I, O, Acc>
	mutation<const Acc extends LinkAccess<A>, O extends Schema, I extends InputSchema | null = null>(
		def: ProcedureDef<I, O, Acc>,
	): Procedure<'mutation', I, O, Acc>
}

export interface Kit<A extends string, D extends string, CD extends string> {
	query<const Acc extends QueryAccess<A, D, InputOf<I>>, O extends Schema, I extends InputSchema | null = null>(
		def: ProcedureDef<I, O, Acc>,
	): Procedure<'query', I, O, Acc>
	mutation<const Acc extends MutationAccess<A, D, CD, InputOf<I>>, O extends Schema, I extends InputSchema | null = null>(
		def: ProcedureDef<I, O, Acc>,
	): Procedure<'mutation', I, O, Acc>
	/** Procedures served at `POST <prefix>/<name>`, to the callers named once here. There is no public caller. */
	rpc<const C extends readonly [RpcCaller, ...RpcCaller[]], const T extends ProcedureTree>(
		prefix: Path,
		options: { readonly callers: C } & Owned<'kind' | 'prefix' | 'procedures'>,
		procedures: T,
	): RpcMount<C, T>
	/** A share SPA under `prefix` and its procedures under `<prefix>/api`, for an anonymous key bound to one object. */
	link<const LD extends D, const G extends readonly [A, ...A[]], const IB extends A, const T extends LinkProcedureTree>(
		prefix: Path,
		options: {
			readonly spa: string
			readonly dimension: LD
			readonly grants: G
			readonly issuedBy: IB
			readonly maxDays: number
			readonly procedures: (l: LinkKit<G[number]>) => T
		} & Owned<'kind' | 'prefix'>,
	): LinkMount<LD, G[number], IB, T>
	/** The SPA under `prefix`: for signed-in people, or for anyone with `access: { public: true }`. */
	spa<const Acc extends MemberAccess | OverAccess<A, D> | AppAccess<A> | PublicAccess>(
		prefix: Path,
		options: {
			readonly dir: string
			readonly access: Acc
			/** Application variables whose values the pages read from `<prefix>/__fabrika-config.json`: public values only. */
			readonly browserConfig?: readonly [string, ...string[]]
		} & Owned<'kind' | 'prefix'>,
	): SpaMount<Acc>
	health(path: Path): HealthMount
	webhook<const B extends D | 'app', const Acts extends readonly [A, ...A[]], I extends InputSchema>(
		path: Path,
		options: {
			readonly scheme: WebhookScheme
			readonly boundTo: B
			readonly actions: Acts
			readonly input: I & NotLoose<I>
			/** A delivery's body (1 MiB by default and at most) and its handler's time (10 s by default, at most 60 s). */
			readonly limits?: { readonly maxBytes?: number; readonly timeoutMs?: number }
		} & Owned<'kind' | 'path'>,
	): WebhookMount<B, Acts[number], I>
	/**
	 * A file kind: the media types its files may be, the largest one, and whether each waits for a clean scan. A table's
	 * file column holds files of it (`files: { <column>: '<kind>' }`), and the table's actions are their authority.
	 */
	files(
		kind:
			& (VerifiedFiles | OpaqueFiles)
			& {
				readonly maxBytes: number
				/**
				 * Each file is scanned for malware and served only after a clean verdict; until then it answers 409. A rejected
				 * file is deleted. Not beside gzip, video, audio or legacy Office `types`, whose good files the scan rejects. On an
				 * opaque kind a clean verdict does not vouch for what an archive or a disk image holds, and a good legacy Office
				 * document or a long recording may be rejected.
				 */
				readonly scan?: boolean
				/**
				 * A `GET` query that answers a file of this kind answers one byte range of it (`Range`, 206 and 416): what a browser
				 * plays and seeks video and audio with. Every range is a request of its own, authorized like the whole file.
				 */
				readonly ranges?: boolean
			}
			& Owned<'kind'>,
	): FileKind
	/** A job of the whole application, holding `actions`; it runs on its schedule (UTC, five fields) and when kicked. */
	cron<const Acts extends readonly [A, ...A[]]>(
		schedule: string,
		options: { readonly actions: Acts; readonly limits?: JobLimitsOption; readonly retries?: number } & Owned<'kind' | 'schedule'>,
	): CronJob<Acts[number]>
	export<const T extends QueryTree>(
		definition: {
			readonly version: number
			readonly consumers: readonly [string, ...string[]]
			readonly audience: 'any consumer user'
			readonly procedures: T
		} & Owned<'kind'>,
	): Export<T>
}

// ── The contract ────────────────────────────────────────────────────────────────────────────────

export interface Contract<A extends string, D extends string, R extends string, Dims, S extends Surface> {
	readonly vocabulary: Vocabulary<A, D, R>
	/** The dimension definitions as written, with their literal actions and roles, for the types only. */
	readonly dimensions: Dims
	readonly surface: S
}

export type AnyContract = Contract<string, string, string, unknown, Surface>

export type ActionOf<C> = C extends Contract<infer A, string, string, unknown, Surface> ? A : never
export type DimensionOf<C> = C extends Contract<string, infer D, string, unknown, Surface> ? D : never
export type RoleOf<C> = C extends Contract<string, string, infer R, unknown, Surface> ? R : never

function procedure<T extends ProcedureType, I extends InputSchema | null, O extends Schema, Acc>(
	type: T,
	def: ProcedureDef<I, O, Acc>,
): Procedure<T, I, O, Acc> {
	return {
		'~kind': 'procedure',
		type,
		input: def.input ?? null,
		output: def.output,
		access: def.access,
		// Carried so `buildArtifact` refuses it: a guard its author wrote down must not vanish without a word.
		...('session' in def && def.session !== undefined ? { session: def.session } : {}),
		unknownOptions: unknownOptions(def, 'procedure'),
	}
}

function linkKit<A extends string>(): LinkKit<A> {
	return {
		query: (def) => procedure('query', def),
		mutation: (def) => procedure('mutation', def),
	}
}

/** The builders `defineContract` hands its callback; the staged kit's contract reuses its mounts that take no handler. */
export function surfaceKit<A extends string, D extends string, CD extends string>(): Kit<A, D, CD> {
	return {
		query: (def) => procedure('query', def),
		mutation: (def) => procedure('mutation', def),
		rpc: (prefix, options, procedures) => ({
			kind: 'rpc',
			prefix,
			callers: options.callers,
			procedures,
			unknownOptions: unknownOptions(options, 'rpc'),
		}),
		link: (prefix, options) => ({
			kind: 'link',
			prefix,
			spa: options.spa,
			dimension: options.dimension,
			grants: options.grants,
			issuedBy: options.issuedBy,
			maxDays: options.maxDays,
			procedures: options.procedures(linkKit()),
			unknownOptions: unknownOptions(options, 'link'),
		}),
		spa: (prefix, options) => ({
			kind: 'spa',
			prefix,
			dir: options.dir,
			access: options.access,
			browserConfig: options.browserConfig,
			unknownOptions: unknownOptions(options, 'spa'),
		}),
		health: (path) => ({ kind: 'health', path }),
		webhook: (path, options) => ({
			kind: 'webhook',
			path,
			scheme: options.scheme,
			boundTo: options.boundTo,
			actions: options.actions,
			input: options.input,
			...(options.limits === undefined ? {} : { limits: options.limits }),
			unknownOptions: unknownOptions(options, 'webhook'),
		}),
		files: (kind) => ({
			kind: 'file-kind',
			types: kind.types,
			maxBytes: kind.maxBytes,
			scan: kind.scan,
			inline: kind.inline,
			opaque: kind.opaque,
			ranges: kind.ranges,
			unknownOptions: unknownOptions(kind, 'fileKind'),
		}),
		cron: (schedule, options) => ({
			kind: 'cron',
			schedule,
			actions: options.actions,
			...(options.limits === undefined ? {} : { limits: options.limits }),
			retries: options.retries,
			unknownOptions: unknownOptions(options, 'cron'),
		}),
		export: (definition) => ({
			kind: 'export',
			version: definition.version,
			consumers: definition.consumers,
			audience: definition.audience,
			procedures: definition.procedures,
			unknownOptions: unknownOptions(definition, 'export'),
		}),
	}
}

/**
 * Declares the contract: the authorization vocabulary, then the surface built from `c` — mounts by name, and the
 * `files`, `jobs`, `exports`, `imports` and `csp` sections. The contract is a literal (`@fabrika/check`).
 */
export function defineContract<
	const A extends string,
	const D extends string,
	const R extends string,
	const Dims extends { readonly [K in D]: DimensionDef<NoInfer<A>, NoInfer<D>, NoInfer<R>> },
	const S extends Surface,
>(
	vocabulary: Presentation & AppPeople<NoInfer<A>> & AppTerminal & AppNotifications & AppRealtime & AppDatabase & AppMarkedActions & {
		readonly app: string
		readonly dimensions: Dims & { readonly [K in D]: DimensionDef<NoInfer<A>, NoInfer<D>, NoInfer<R>> }
		readonly actions: { readonly [K in A]: K extends `${string}*${string}` ? WildcardMessage : ActionDef }
		readonly roles: RoleDefs<NoInfer<A>, NoInfer<D>, R>
	},
	surface: (c: Kit<A, D, CreatableDimension<Dims>>) => S,
): Contract<A, D, R, Dims, S> {
	return {
		vocabulary: {
			app: vocabulary.app,
			dimensions: vocabulary.dimensions,
			...actionsOf<A>(vocabulary),
			roles: vocabulary.roles,
			...presentationOf(vocabulary),
			...peopleOf(vocabulary),
			...terminalOf(vocabulary),
			...notificationsOf(vocabulary),
			...realtimeOf(vocabulary),
			...databaseOf(vocabulary),
		},
		dimensions: vocabulary.dimensions,
		surface: surface(surfaceKit()),
	}
}
