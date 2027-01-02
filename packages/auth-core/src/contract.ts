// The compiled form of an application contract (ADR-0012). Types only: each reader parses the artifact with its
// own schema, as gate rules are parsed today.

import type { Locale } from './locale'
import type { MailTemplates } from './mail'
import type { SignOutReach } from './membership'
import type { DeclaredEgress } from './public-egress'
import type { DimensionValue } from './scope-values'
import type { TerminalArtifact } from './terminal'

/**
 * The artifact format this release writes. A release that changes the artifact raises it, and Control upcasts every
 * older format of its window to this one (ADR-0062). The 0.4, 0.5 and 0.6 artifacts carry no `format`.
 */
export const CONTRACT_FORMAT = 2

/**
 * An application's whole access surface as plain JSON. `compileContract` produces it from the evaluated contract and
 * the static reader from source; both must produce the same value for the same contract. Every optional authored
 * field is normalized to `null`, `[]` or `{}`, so a field is always present. Key order and the order of `endpoints`
 * carry no meaning.
 */
export interface ContractArtifact extends EndpointTable {
	readonly format: typeof CONTRACT_FORMAT
	readonly app: string
	readonly dimensions: Readonly<Record<string, DimensionArtifact>>
	/** Action → description. Exact actions only; the artifact holds no wildcard. */
	readonly actions: Readonly<Record<string, string>>
	/**
	 * The actions held through a relation only (`actions: { 'mail.read': { label, held: 'relation' } }`), sorted: a role gives
	 * one through `via` alone, and no direct grant carries it. Each is an action of `actions`. Absent unless declared, so the
	 * digest stays.
	 */
	readonly relationActions?: readonly string[]
	/**
	 * The actions an agent's grant holds only when it names them (`actions: { 'finance.read': { label, consent: 'explicit' } }`),
	 * sorted. Each is an action of `actions`. Absent unless declared, so the digest stays.
	 */
	readonly consentActions?: readonly string[]
	readonly roles: Readonly<Record<string, RoleArtifact>>
	/**
	 * The relations a table's rows confer (`relations: { owner: { dimension: 'project' } }`): a role's `via` holds its
	 * actions where a row names the caller. Absent unless declared, so the digest stays.
	 */
	readonly relations?: Readonly<Record<string, RelationArtifact>>
	readonly mounts: Readonly<Record<string, MountArtifact>>
	readonly files: Readonly<Record<string, FileCollectionArtifact>>
	/**
	 * The file kinds (`c.files({ types, maxBytes, scan?, inline? })`): classes of stored files a table's file column holds. A kind
	 * has no owner and no endpoint; the table that holds a file is its authority. Absent unless declared, so the digest stays.
	 */
	readonly fileKinds?: Readonly<Record<string, FileKindArtifact>>
	readonly jobs: Readonly<Record<string, JobArtifact>>
	readonly exports: Readonly<Record<string, ExportArtifact>>
	readonly imports: Readonly<Record<string, ImportArtifact>>
	/**
	 * The private services the application calls (ADR-0097), by name: an image pinned by digest that the platform runs
	 * behind the application and that only a site naming it reaches. Absent unless declared, so the digest stays.
	 */
	readonly services?: Readonly<Record<string, ServiceArtifact>>
	readonly csp: CspExtensions
	readonly tables: Readonly<Record<string, TablePolicyArtifact>>
	/**
	 * The reach each site declares off the paved road, by site: an endpoint's id (a procedure or a webhook), or
	 * `job:<name>`; a site that declares nothing has no entry. Present for a contract of the staged kit, whose sites
	 * reach only what they declare; absent for a `defineContract` one, so its digest stays what it was.
	 */
	readonly declared?: Readonly<Record<string, DeclaredReach>>
	/**
	 * The member directory each endpoint reads (`ctx.members` without management), by endpoint id: derived from the
	 * dimensions by `directoryReach` and recorded so the approval sees and the digest covers it. Absent when no endpoint
	 * reads one, so the digest of such a contract stays.
	 */
	readonly directories?: Readonly<Record<string, { readonly dimension: string; readonly lists: boolean }>>
	/** The language IAM speaks to this application's people. Absent unless declared, so the digest stays. */
	readonly locale?: Locale
	/** The name IAM shows on its pages and e-mails for this application. Absent unless declared, so the digest stays. */
	readonly displayName?: string
	/** The application's wording of IAM's e-mails. Absent unless declared, so the digest stays. */
	readonly mail?: MailTemplates
	/**
	 * The application's own people, every holder of one of its roles: `manage` held globally administers its global roles in
	 * IAM's console, `list` held globally reads its member directory (`ctx.members` of an `app` endpoint of that action),
	 * and `signOut` held globally, only where declared, ends another person's sessions (`signsOut: 'members'`, ADR-0104 §6).
	 * Absent unless declared, so the digest stays.
	 */
	readonly members?: { readonly manage: string; readonly list: string; readonly signOut?: string }
	/** `labels`: the application's directory shows labels to `members.list` holders. Absent unless declared, so digests stay. */
	readonly directory?: 'labels'
	/**
	 * The page on the application's own origin that identifies a person at an enrolled terminal (ADR-0067): IAM sends a
	 * terminal's browser there, and only an application that declares it may assert a person. Absent unless declared.
	 */
	readonly terminal?: TerminalArtifact
	/**
	 * The application notifies people through Web Push (ADR-0088), so the table holds the framework's push rows under
	 * `/__fabrika/push`. Absent unless declared, so the digest stays.
	 */
	readonly notifications?: true
	/**
	 * An open page of the application learns that something it shows changed (ADR-0105), so the table holds the framework's
	 * live-connection rows under `LIVE_PREFIX`. Absent unless declared, so the digest stays.
	 */
	readonly realtime?: true
	/**
	 * Where people see who else is there (ADR-0112), by name. The table then holds `LIVE_JOIN_PATH`. Absent unless
	 * declared, so the digest stays.
	 */
	readonly rooms?: Readonly<Record<string, RoomArtifact>>
	/** Whoever holds `action` as a global grant sees who has the application open (ADR-0112). Absent unless declared. */
	readonly online?: { readonly action: string }
	/**
	 * What each procedure of the staged kit admits and how long it runs, by endpoint id, with every default applied: the
	 * rules the application applies itself, beside the row the proxy applies. Absent for a contract with no such
	 * procedure (a `defineContract` one, an older release's), so its digest stays.
	 */
	readonly procedures?: Readonly<Record<string, ProcedureArtifact>>
	/**
	 * The purposes of the signed tokens the application issues (`token(Claims, { maxDays })` of `defineApp`'s options): each
	 * purpose's claims and the longest lifetime a token of it may have. Control keeps a retired signing key verifying until
	 * the last token it signed may expire. Absent unless declared, so the digest stays.
	 */
	readonly tokens?: Readonly<Record<string, TokenPurposeArtifact>>
	/** `owned`: the application owns its database and the platform reads no data layer (ADR-0098). Absent unless declared. */
	readonly database?: 'owned'
	/**
	 * The procedures an agent may call as an MCP tool (`mcp: { name, description }` of a procedure whose group admits
	 * `agent`, ADR-0109), by endpoint id. The endpoint's own row decides every call, so a tool changes no row and no
	 * endpoint digest. Absent unless declared, so the digest stays.
	 */
	readonly mcpTools?: Readonly<Record<string, McpToolArtifact>>
}

/**
 * One procedure as an MCP tool: the name and the description a model reads. Whether it only reads follows from the
 * endpoint's kind; `destructive` and `idempotent` stand on a mutation only, and always.
 */
export interface McpToolArtifact {
	readonly name: string
	readonly description: string
	/** The mutation may overwrite or remove what is there; `true` unless declared otherwise. */
	readonly destructive?: boolean
	/** The mutation repeated with the same input changes nothing more; `false` unless declared otherwise. */
	readonly idempotent?: boolean
	/**
	 * Where the output holds texts of outsiders (`untrusted(z.string(), 'email')`), which the tool's result labels as
	 * content. The endpoint's row and its own answer do not change by it. Absent where the output holds none.
	 */
	readonly untrusted?: UntrustedMarks
}

/** Where a text people outside the organization wrote came from, as `untrusted(schema, source)` names it. */
export type UntrustedSource = 'call' | 'chat' | 'email' | 'file' | 'form' | 'web'

/**
 * How a labelled text says where it came from. `mixed`: the options of a union put texts of several sources at one place,
 * and which option an answer is, only the application knows.
 */
export type UntrustedLabel = UntrustedSource | 'mixed'

/**
 * Where an answer holds texts of outsiders, as a tree over its JSON. `fields` are an object's by name, and `values` every
 * field `fields` does not name. `elements` are a tuple's by position, `null` for one without a mark, and `items` every
 * element of an array after them.
 */
export interface UntrustedMarks {
	readonly source?: UntrustedLabel
	readonly fields?: Readonly<Record<string, UntrustedMarks>>
	readonly elements?: readonly (UntrustedMarks | null)[]
	readonly items?: UntrustedMarks
	readonly values?: UntrustedMarks
}

/** One token purpose: the claims a token of it carries, and the most days a site may sign one for. */
export interface TokenPurposeArtifact {
	readonly claims: SchemaShape
	readonly maxDays: number
}

/**
 * A room of the live connection (ADR-0112): the people who have one object of dimension `on` open, each with a small state.
 */
export interface RoomArtifact {
	readonly on: string
	/** What a person needs on the object to join, checked as an endpoint's `{ action, on }`. */
	readonly action: string
	/** An object; `roomProblems` of `@fabrika/app` says which fields it may have. */
	readonly state: SchemaShape
	/** Fields that turn off by themselves this many seconds after they were last set. Absent without any. */
	readonly expires?: Readonly<Record<string, number>>
	/** An external person is shown whoever has a field of `expires` on. Absent for a room that shows them nobody. */
	readonly showToExternal?: 'active'
}

/**
 * One procedure's own admission and time limit, effective values only. The body limit and codec are the row's
 * `admission`, the origin rule its `crossOrigin`.
 */
export interface ProcedureArtifact {
	readonly rate: AdmissionRate
	/** The challenge the framework verifies before the handler; a public procedure only. */
	readonly challenge: ProcedureChallenge | null
	/** How long the handler may run after the last body byte, in ms. */
	readonly timeoutMs: number
	/** A POST's flat schema of the URL's parameters, the handler's `query`; absent without one, so digests stay. */
	readonly query?: SchemaShape
	/**
	 * A public mutation served on `GET` (its input holds a signed token): a link scanner that follows the URL changes
	 * state. Absent otherwise, so digests stay.
	 */
	readonly changesStateOnGet?: true
}

/**
 * A procedure's buckets, per minute and shared by every instance; `null` is no bucket. `perClient` counts by the client
 * address (public only), `perCaller` by the principal or link key (credentialed and link only), `perEndpoint` every
 * call. Every bucket is charged before the body is read and stays charged whatever the handler does.
 */
export interface AdmissionRate {
	readonly perClient: number | null
	readonly perCaller: number | null
	readonly perEndpoint: number | null
	/** The bytes the procedure's file fields may write per hour, all calls together. */
	readonly bytesPerHour: number | null
}

// ── The endpoint table ──────────────────────────────────────────────────────────────────────────

/** What `planEndpoint` selects from: the endpoint rows and the prefixes reserved for procedures. */
export interface EndpointTable {
	readonly endpoints: readonly EndpointRow[]
	/**
	 * Literal path prefixes of procedure mounts (`/api`). A path under one (`/api/…`) is served only by an endpoint
	 * declared under it, so an unknown procedure never reaches a broader endpoint such as the SPA.
	 */
	readonly reservedPrefixes: readonly string[]
}

/**
 * Who may call a credentialed endpoint. There is no public caller: anonymous traffic is a fixed endpoint kind. `agent` is a
 * person's agent holding a device grant for the environment (ADR-0090).
 */
export type Caller = 'human' | 'machine' | 'agent' | 'link' | `app:${string}`

/** `app:<id>`: the connector of the consuming application `<id>`. */
export const APP_CALLER_PREFIX = 'app:'

/** Every export procedure and description is served under this prefix; an `app:<id>` caller reaches nothing else. */
export const CONNECT_PREFIX = '/__fabrika/connect'

/** An RPC mount's callers: a link holder reaches only its own link mount, and an `app:<id>` only an export. */
export type RpcCaller = 'human' | 'machine' | 'agent'

/** An application row's method. `PUT`, `PATCH` and `DELETE` exist only on a relay row (ADR-0100). */
export type EndpointMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

/** The path prefix the platform owns on every application host: no authored path lies at or under it. */
export const PLATFORM_PATH_PREFIX = '/__fabrika'

/** The methods a relay mount may declare, each its own row (ADR-0100). */
export const RELAY_METHODS = ['DELETE', 'GET', 'PATCH', 'POST', 'PUT'] as const satisfies readonly EndpointMethod[]

export type RelayMethod = (typeof RELAY_METHODS)[number]

/** The one content type of a relay row's admission: any media type (ADR-0100). No other row names it. */
export const RELAY_CONTENT_TYPE = '*/*'

/** The largest body a relay row admits: the bound the contract build, the artifact parser and the proxy share. */
export const RELAY_MAX_BYTES = 100 * 1024 * 1024

/** A literal path: non-empty segments of unreserved characters, none starting with `.`, so no `:param` and no `*`. */
const RELAY_PREFIX = /^(?:\/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)+$/

/**
 * A relay row's path, the one rule the contract build, the artifact parser and the proxy share (ADR-0100):
 * `<prefix>/*` below a literal prefix of its own, never the whole host, never at or under the platform's prefix.
 */
export function isRelayPath(path: string): boolean {
	if (!path.endsWith('/*')) return false
	const prefix = path.slice(0, -'/*'.length)
	return RELAY_PREFIX.test(prefix) && prefix !== PLATFORM_PATH_PREFIX && !prefix.startsWith(`${PLATFORM_PATH_PREFIX}/`)
}

/**
 * Kinds that verify a credential, check the caller kind and the requirement. `live` is the framework's own WebSocket
 * endpoint (ADR-0105): the one kind whose request upgrades the connection, for a signed-in person on the application's
 * own origin.
 */
export type CredentialedEndpointKind = 'query' | 'mutation' | 'spa' | 'upload' | 'download' | 'live'

/** The reserved prefix of the framework's live-connection rows (ADR-0105); a row of kind `live` lies nowhere else. */
export const LIVE_PREFIX = '/__fabrika/live'

/** Where a page opens its live connection: the row of kind `live`. */
export const LIVE_SOCKET_PATH = `${LIVE_PREFIX}/socket`

/** Where a page extends its live connection, so the proxy decides again: a mutation of the framework's. */
export const LIVE_RENEW_PATH = `${LIVE_PREFIX}/renew`

/** Where a page asks for the grant that lets it into a room (ADR-0112): a mutation of the framework's. */
export const LIVE_JOIN_PATH = `${LIVE_PREFIX}/join`

/** Whether a row is one of the live connection's: only a page's script asks there, with a browser session. */
export function isLivePath(path: string): boolean {
	return path.startsWith(`${LIVE_PREFIX}/`)
}

/**
 * Fixed anonymous kinds: no caller, no requirement, no token. `link-spa` is the shell of a link mount's SPA;
 * `public-spa` is an SPA anyone opens (`access: { public: true }`); `public` is a procedure anyone calls, whose handler
 * runs as the endpoint's own workload. A proxy that does not know `public` refuses the manifest that holds one, so no
 * proxy serves a public procedure without its admission rules. `relay` is a relay mount's row (ADR-0100): any media
 * type, the caller's own `Authorization` forwarded, its handler outside the invocation's transaction.
 */
export type AnonymousEndpointKind = 'health' | 'form' | 'webhook' | 'link-spa' | 'public-spa' | 'public' | 'relay'

export type EndpointKind = CredentialedEndpointKind | AnonymousEndpointKind

/**
 * The contract entry that declared an endpoint. A `challenge` row is the framework's own: the endpoint that issues the
 * ALTCHA challenge of the public procedure `name`. A `push` row is the framework's own too: one of the rows a contract
 * that declares `notifications` gets under `/__fabrika/push` (ADR-0088), named by its part (`worker`). A `live` row is one
 * of those a contract that declares `realtime` gets under `/__fabrika/live` (ADR-0105), named the same way (`socket`).
 */
export interface EndpointSource {
	readonly kind: 'mount' | 'export' | 'files' | 'challenge' | 'push' | 'live'
	readonly name: string
}

interface EndpointRowBase {
	/** Unique in the table: the framework dispatches by it and the proxy names it in `X-Fabrika-Endpoint`. */
	readonly id: string
	readonly source: EndpointSource
	readonly method: EndpointMethod
	/**
	 * Matched against the raw path, case-sensitively. Segments are literals, `:name` (one non-empty segment) or a
	 * terminal `*`. A non-root `*` needs the slash before it, and a trailing `/` is a literal empty segment.
	 */
	readonly path: string
	/** The request body the endpoint admits; `null` admits none. */
	readonly admission: BodyAdmission | null
	readonly input: SchemaShape | null
	readonly output: OutputShape | null
	/**
	 * Whether a page on another origin may call the endpoint (ADR-0022 "Cross-origin endpoints"): `environment` from
	 * the origins its environment lists, `any` (a form or a public procedure only) from every origin. Absent unless
	 * declared, so every other row keeps its digest. Only an RPC procedure, a public procedure and a form may carry it.
	 */
	readonly crossOrigin?: CrossOriginForm
	/**
	 * `file`: the procedure answers a stored file (an output `file('<kind>')`), so the proxy and the application give every
	 * answer of it, a denial included, ADR-0022's file treatment. `inline-file`: the same, for a kind declared `inline:
	 * true`, whose XML documents are shown too. Absent otherwise, so every other row keeps its digest.
	 */
	readonly response?: EndpointResponse
	/**
	 * How long a browser or a CDN may reuse a successful answer: a public `GET` query only (`http.cache`). Absent for
	 * every other row, which answers `no-store`, so every row without it keeps its digest.
	 */
	readonly cache?: EndpointCache
	/**
	 * `forward`: the proxy passes the request's own `Authorization` to the application, never reading it as a platform
	 * credential: a webhook row whose verifier (`basic`, `bearer`) compares it with the binding's secret, and every relay
	 * row (ADR-0100). A value that
	 * carries a `px_` key is still removed, and every other anonymous row loses the header (ADR-0022 rule 3). Absent
	 * otherwise, so every other row keeps its digest.
	 */
	readonly authorization?: EndpointAuthorization
	/**
	 * `live`: only a person's request made with the session of a sign-in at IAM reaches the endpoint (`liveSession`,
	 * ADR-0104); the person's own `px_` key and a session asserted at a terminal get 403 `session_required`. Only a mount's
	 * query or mutation whose one caller is `human` carries it, never beside `crossOrigin`. Absent unless declared, so
	 * every other row keeps its digest.
	 */
	readonly session?: EndpointSession
}

/** What a row asks of the credential beside its caller kind: `live`, the session of a person signed in to a browser. */
export type EndpointSession = 'live'

/** What the proxy does with an anonymous request's `Authorization` on a row that names it: forward it to the application. */
export type EndpointAuthorization = 'forward'

/** The answer profile of a row that answers a stored file: `inline-file` also shows the XML documents a machine reads. */
export type EndpointResponse = 'file' | 'inline-file'

/** A cacheable row's lifetime: `maxAgeSeconds`, or `immutable`, a year, for an input that names an immutable value. */
export type EndpointCache = { readonly maxAgeSeconds: number } | 'immutable'

/** The longest `maxAgeSeconds`: one year, the lifetime the proxy gives `immutable` too. */
export const MAX_CACHE_AGE_SECONDS = 31_536_000

/** The endpoint kinds whose row may answer a stored file: a procedure's. */
export const FILE_RESPONSE_KINDS: readonly EndpointKind[] = ['query', 'mutation', 'public']

/** Whether every answer of a row gets the file treatment: a collection's download, or a procedure that answers a file. */
export function answersFile(row: { readonly kind: string; readonly response?: EndpointResponse }): boolean {
	return row.kind === 'download' || row.response !== undefined
}

/** How an endpoint admits another origin: from the environment's list, or (a form or a public procedure) from any origin. */
export type CrossOriginForm = 'environment' | 'any'

/** The endpoint kinds that may declare `crossOrigin`, and those of them that may admit any origin. */
export const CROSS_ORIGIN_KINDS: readonly EndpointKind[] = ['query', 'mutation', 'form', 'public']
export const ANY_ORIGIN_KINDS: readonly EndpointKind[] = ['form', 'public']

/**
 * Whether a row may ask for a live session: a query or a mutation whose one caller is `human`, called from its own
 * origin, since no session crosses origins. Beside `agent` or `machine` the field would say two things about one row.
 */
export function mayRequireLiveSession(
	row: { readonly kind: string; readonly callers: readonly string[]; readonly crossOrigin?: CrossOriginForm },
): boolean {
	return (row.kind === 'query' || row.kind === 'mutation') && row.callers.length === 1 && row.callers[0] === 'human' && row.crossOrigin === undefined
}

export interface CredentialedEndpoint extends EndpointRowBase {
	readonly kind: CredentialedEndpointKind
	readonly callers: readonly [Caller, ...Caller[]]
	readonly requirement: EndpointRequirement
}

export interface AnonymousEndpoint extends EndpointRowBase {
	readonly kind: AnonymousEndpointKind
	readonly callers: readonly []
	readonly requirement: null
}

export type EndpointRow = CredentialedEndpoint | AnonymousEndpoint

export interface BodyAdmission {
	readonly contentTypes: readonly [string, ...string[]]
	readonly maxBytes: number | null
}

/**
 * What the token must carry before the request reaches a handler. `member` is any permission of this application;
 * `action` is that action in some scope, global included, and only globally under the `app` form. The access form is
 * what the framework then resolves.
 */
export type EndpointRequirement = MemberRequirement | ActionRequirement | AnyOfRequirement | CapabilitiesRequirement

export interface MemberRequirement {
	readonly kind: 'member'
}

export interface ActionRequirement {
	readonly kind: 'action'
	readonly action: string
	readonly access: AccessForm
}

/**
 * Any one of several actions (`access: { anyOf, app: true }`), each held as a global grant, the `app` form's rule: two to
 * `MAX_ANY_OF` distinct actions, sorted, so the order in the source does not change the digest.
 */
export interface AnyOfRequirement {
	readonly kind: 'anyOf'
	readonly actions: readonly [string, string, ...string[]]
	readonly access: { readonly form: 'app' }
}

/** The most actions an `anyOf` requirement lists. */
export const MAX_ANY_OF = 16

/** Whether `actions` is an `anyOf` list as a row carries it: two to `MAX_ANY_OF` actions, strictly ascending. */
export function isAnyOfList(actions: readonly string[]): boolean {
	return actions.length >= 2 && actions.length <= MAX_ANY_OF && actions.every((action, index) => index === 0 || (actions[index - 1] ?? '') < action)
}

/**
 * Several capabilities (`access: { capabilities }`), by the name the handler reads each under (`ctx.capabilities.<name>`):
 * the token must carry every action, and the access form of each narrows it as it narrows a single one. At least two.
 */
export interface CapabilitiesRequirement {
	readonly kind: 'capabilities'
	readonly capabilities: Readonly<Record<string, CapabilityRequirement>>
}

/** One capability of several: an action in a dimension, its value read from an input field or listed `over` it. */
export interface CapabilityRequirement {
	readonly action: string
	readonly access: CapabilityAccessForm
}

export type CapabilityAccessForm =
	| { readonly form: 'over'; readonly dimension: string }
	| { readonly form: 'in'; readonly dimension: string; readonly from: string }
	| { readonly form: 'on'; readonly dimension: string; readonly from: string }

/** `from` names an input field or a path parameter of the endpoint. */
export type AccessForm =
	| { readonly form: 'over'; readonly dimension: string }
	| { readonly form: 'in'; readonly dimension: string; readonly from: string }
	/** `from: null` is the object a link key is bound to. */
	| { readonly form: 'on'; readonly dimension: string; readonly from: string | null }
	| { readonly form: 'creates'; readonly dimension: string }
	/** The action held as a global grant: data of the whole application, in no dimension. */
	| { readonly form: 'app' }

/**
 * The structure and constraints of an input or output schema. Objects are always strict: a contract admits no other.
 * The union is closed; a schema form it cannot represent is refused where the contract is compiled or read. A
 * default makes a value optional to the caller, so it is `optional`; a discriminated union is a `union`.
 */
export type SchemaShape =
	| StringShape
	| NumberShape
	| { readonly type: 'boolean' | 'null' }
	| { readonly type: 'literal'; readonly value: string | number | boolean | null }
	| { readonly type: 'enum'; readonly values: readonly string[] }
	| ArrayShape
	| TupleShape
	| RecordShape
	| { readonly type: 'object'; readonly fields: Readonly<Record<string, SchemaShape>> }
	| { readonly type: 'optional'; readonly inner: SchemaShape }
	| { readonly type: 'nullable'; readonly inner: SchemaShape }
	| { readonly type: 'union'; readonly options: readonly SchemaShape[] }
	| TokenShape
	| FileShape

/**
 * A signed token of a declared purpose (`signedToken('<purpose>')`): on the wire a string, verified by the application's
 * framework as it parses the input (an HMAC over the purpose and the claims, and the expiry), and handed to the handler
 * as the purpose's typed claims. Only a top-level field of a procedure's input or its `http.query`.
 */
export interface TokenShape {
	readonly type: 'token'
	readonly purpose: string
}

/**
 * A stored file of a declared kind (`file('<kind>')`). In an input it is a top-level field, optional, or a bounded
 * array of them: a multipart part of its own beside the JSON input. As an output it is the file the procedure answers.
 */
export interface FileShape {
	readonly type: 'file'
	readonly kind: string
}

export function isFileShape(shape: OutputShape): shape is FileShape {
	return shape.type === 'file'
}

/** The kinds of the files a schema holds, anywhere in it, each once per place it appears. */
export function fileKindsIn(shape: SchemaShape): readonly string[] {
	switch (shape.type) {
		case 'file':
			return [shape.kind]
		case 'array':
			return fileKindsIn(shape.items)
		case 'tuple':
			return [...shape.items.flatMap(fileKindsIn), ...(shape.rest === null ? [] : fileKindsIn(shape.rest))]
		case 'record':
			return fileKindsIn(shape.value)
		case 'object':
			return Object.values(shape.fields).flatMap(fileKindsIn)
		case 'optional':
		case 'nullable':
			return fileKindsIn(shape.inner)
		case 'union':
			return shape.options.flatMap(fileKindsIn)
		default:
			return []
	}
}

/**
 * What a procedure answers: a JSON value of a schema, a file of rows (`attachment()` of `@fabrika/app/contract`), or a
 * redirect (`redirect()`).
 */
export type OutputShape = SchemaShape | AttachmentShape | RedirectShape

/**
 * A procedure whose handler returns `{ to }` and whose answer is a redirect there: 303 after a POST, 302 after a GET.
 * A target is a path of the application's own origin or a URL of one of `origins`; anything else fails the invocation.
 */
export interface RedirectShape {
	readonly type: 'redirect'
	/** Exact `https://` origins a target may name, besides the application's own. */
	readonly origins: readonly string[]
}

export function isRedirectShape(shape: OutputShape): shape is RedirectShape {
	return shape.type === 'redirect'
}

/** An output answered as JSON of a schema: neither a file nor a redirect. */
export function isSchemaOutput(shape: OutputShape): shape is SchemaShape {
	return shape.type !== 'attachment' && shape.type !== 'redirect' && shape.type !== 'file'
}

/**
 * A procedure whose handler returns rows and whose answer is a file the framework encodes from them. The columns are
 * the row schema's fields in their declared order, which is the file's column order; each is a scalar cell.
 */
export interface AttachmentShape {
	readonly type: 'attachment'
	/** `csv`: RFC 4180 text; `xlsx`: one sheet of typed cells. */
	readonly format: AttachmentFormat
	/** The `Content-Disposition` file name: a fixed name the contract declares, never one a request sends. */
	readonly filename: string
	/** The encoded file's limit, in bytes: an encoding over it fails the invocation and sends no body. */
	readonly maxBytes: number
	readonly maxRows: number
	readonly columns: readonly AttachmentColumn[]
}

export type AttachmentFormat = 'csv' | 'xlsx'

export interface AttachmentColumn {
	readonly name: string
	readonly shape: SchemaShape
}

export function isAttachmentShape(shape: OutputShape): shape is AttachmentShape {
	return shape.type === 'attachment'
}

export interface StringShape {
	readonly type: 'string'
	/** `datetime`, `date`, `time` and `duration` are the ISO 8601 forms of `z.iso`. */
	readonly format: 'uuid' | 'email' | 'url' | 'datetime' | 'date' | 'time' | 'duration' | null
	readonly minLength: number | null
	readonly maxLength: number | null
	/** The regular expression's source, without flags. */
	readonly pattern: string | null
	readonly startsWith: string | null
	readonly endsWith: string | null
	readonly includes: string | null
}

/** `exclusiveMin` and `exclusiveMax` are `false` when their bound is `null`. */
export interface NumberShape {
	readonly type: 'number'
	readonly int: boolean
	readonly min: number | null
	readonly exclusiveMin: boolean
	readonly max: number | null
	readonly exclusiveMax: boolean
	readonly multipleOf: number | null
}

/** Fixed positions, then any number of `rest` values when it is not `null`. */
export interface TupleShape {
	readonly type: 'tuple'
	readonly items: readonly SchemaShape[]
	readonly rest: SchemaShape | null
}

export interface RecordShape {
	readonly type: 'record'
	readonly key: SchemaShape
	readonly value: SchemaShape
}

export interface ArrayShape {
	readonly type: 'array'
	readonly items: SchemaShape
	readonly minItems: number | null
	readonly maxItems: number | null
}

// ── The vocabulary ──────────────────────────────────────────────────────────────────────────────

export interface DimensionArtifact {
	/** The dimension that contains every value of this one (`note` is in `workspace`). */
	readonly in: string | null
	/** The role `creates` grants the caller in a new value of this dimension. */
	readonly creator: string | null
	readonly members: { readonly manage: string; readonly list: string } | null
	/** `labels`: the member directory shows labels to `members.list` holders. Absent unless declared, so digests stay. */
	readonly directory?: 'labels'
	/** The values the console offers for a grant in this dimension (ADR-0085). Absent unless declared, so digests stay. */
	readonly values?: readonly DimensionValue[]
	/**
	 * The id of the query procedure IAM asks, as the administrator, for this dimension's values (ADR-0085 §4). Absent
	 * unless declared, so digests stay.
	 */
	readonly valuesFrom?: string
}

export interface RoleArtifact {
	readonly grants: readonly string[]
	/**
	 * A membership role is granted only in a value of `scope`, by a holder of one of the `assignableBy` roles: there,
	 * or globally for an application-wide role (one with no `member`).
	 */
	readonly member: { readonly scope: string; readonly assignableBy: readonly string[] } | null
	/** An external principal may hold this membership role (ADR-0051). Absent unless declared, so digests stay. */
	readonly external?: true
	/**
	 * Relation → actions the holder of a global grant of this role holds at each node a relation row names them at.
	 * Absent unless declared, so digests stay.
	 */
	readonly via?: Readonly<Record<string, readonly string[]>>
}

/** A relation of the vocabulary: the dimension whose nodes its rows name. */
export interface RelationArtifact {
	readonly dimension: string
}

// ── Mounts and companions ───────────────────────────────────────────────────────────────────────

export type MountArtifact =
	| RpcMountArtifact
	| LinkMountArtifact
	| SpaMountArtifact
	| HealthMountArtifact
	| FormMountArtifact
	| WebhookMountArtifact
	| RelayMountArtifact

export interface RpcMountArtifact {
	readonly kind: 'rpc'
	readonly prefix: string
	/** The callers of its credentialed procedures; none when every procedure it mounts is public. */
	readonly callers: readonly RpcCaller[]
	/**
	 * `backward`: Control refuses a publication that breaks a caller of a procedure it mounts (`incompatibleMountChanges`).
	 * Absent for the default, `unchecked`, so every other mount keeps its digest.
	 */
	readonly compatibility?: MountCompatibility
}

/** The promise a mount makes its callers; only `backward` is recorded. */
export type MountCompatibility = 'backward'

export interface LinkMountArtifact {
	readonly kind: 'link'
	readonly prefix: string
	/** The directory of the share SPA. */
	readonly spa: string
	readonly dimension: string
	/** Frozen into every key the mount issues. */
	readonly grants: readonly string[]
	/** The action a `Ref` must carry to issue a link. */
	readonly issuedBy: string
	readonly maxDays: number
}

export interface SpaMountArtifact {
	readonly kind: 'spa'
	readonly prefix: string
	readonly dir: string
	/** The application variables whose values the mount's pages read from its browser config; present only when declared. */
	readonly public?: readonly string[]
}

export interface HealthMountArtifact {
	readonly kind: 'health'
	readonly path: string
}

export interface FormMountArtifact {
	readonly kind: 'form'
	readonly path: string
	/** The inbox table the form appends to. */
	readonly appendTo: string
	/** Submissions per minute it admits from one client and accepts in all; each is present only when declared. */
	readonly rate?: FormRate
	/** The input field that must stay empty; a filled one is answered as accepted and writes nothing. */
	readonly honeypot?: string
	/** The challenge the framework verifies on the server before it writes the row. */
	readonly challenge?: FormChallenge
	/** The cron job each accepted submission kicks: one run in the background, coalesced on the job's lease. */
	readonly then?: string
	/**
	 * The files a submission carries beside its input, by field: each lands in its collection owned by nobody, and its
	 * id in the inbox column of the field's name, until the job that drains the inbox attaches it to its owner. Present
	 * only when declared, so every other form keeps its digest; such a form is `multipart/form-data` and challenged.
	 */
	readonly files?: Readonly<Record<string, FormFileArtifact>>
}

/**
 * The media type of a form that takes files. A browser sends it from any page without a CORS preflight, so the proxy
 * refuses such a form's request from an origin its row does not admit (ADR-0061).
 */
export const FORM_MULTIPART_TYPE = 'multipart/form-data'

/** The media type of a public procedure that declares `http: { body: 'urlencoded' }`: flat scalar fields, as a native form posts them. */
export const FORM_URLENCODED_TYPE = 'application/x-www-form-urlencoded'

/** One file field of a form: the collection the file lands in, and whether a submission must carry it. */
export interface FormFileArtifact {
	readonly collection: string
	readonly required: boolean
}

export interface FormRate {
	readonly perClient?: number
	readonly perForm?: number
	/** The bytes a form that takes files may write per hour, all its submissions together. */
	readonly bytesPerHour?: number
}

/**
 * The closed list of challenge providers. Turnstile is verified at Cloudflare's endpoint and loads its widget from
 * Cloudflare; ALTCHA is issued and verified by the application itself, and its widget is bundled with the page.
 */
export type ChallengeProvider = 'turnstile' | 'altcha'

/** A 0.4/0.5 form's challenge: Turnstile, the only provider those releases verified. */
export interface FormChallenge {
	readonly provider: 'turnstile'
	/** The application variable holding the provider's secret: a name, never the value. */
	readonly secret: string
	/** The application variable holding the widget's public site key, which every SPA mount's browser config serves. */
	readonly siteKey?: string
}

/** A public procedure's challenge, by provider. */
export type ProcedureChallenge = TurnstileChallenge | AltchaChallenge

/** Turnstile: a form's challenge, and the widget `action` the verification expects back. */
export interface TurnstileChallenge extends FormChallenge {
	/** The declared `action`, or the endpoint id with `_` for `.`. */
	readonly action: string
}

/**
 * ALTCHA: a proof of work the application issues at its endpoint `GET /__fabrika/challenge/<action>` and verifies itself,
 * signed with the HMAC key the application variable `secret` holds. A challenge carries the action and the host it was
 * issued for, and passes for those only, before it expires.
 */
export interface AltchaChallenge {
	readonly provider: 'altcha'
	/** The application variable holding the HMAC key: a name, never the value. */
	readonly secret: string
	/** The declared `action`, or the endpoint id with `_` for `.`. */
	readonly action: string
	/** The PBKDF2 iterations of one attempt; a visitor's browser makes several thousand attempts. */
	readonly cost: number
	/** How long an issued challenge may be solved and submitted, in ms; a passed one is recorded as long. */
	readonly maxAgeMs: number
}

export interface WebhookMountArtifact {
	readonly kind: 'webhook'
	readonly path: string
	readonly scheme: WebhookScheme
	readonly boundTo: ScopeBinding
	readonly actions: readonly string[]
	/** How long a delivery's handler may run after the last body byte, in ms; its body limit is its row's `admission`. */
	readonly timeoutMs: number
}

/**
 * A relay mount (ADR-0100): one row per method at `<prefix>/*`, whose handler runs outside any transaction and reaches
 * the data only through its steps, each in a transaction of its own under the relay's workload `<mount>.relay`. Its
 * body limit is its rows' `admission`.
 */
export interface RelayMountArtifact {
	readonly kind: 'relay'
	readonly prefix: string
	/** Sorted; each is one row. */
	readonly methods: readonly RelayMethod[]
	/** How long the handler may run, in ms, the body's streaming included. */
	readonly timeoutMs: number
	readonly steps: Readonly<Record<string, RelayStepArtifact>>
	/**
	 * The external token issuers whose tokens `ctx.verify.<name>` checks (ADR-0100 "Issuers"), by name. Absent unless
	 * declared, so a relay without issuers keeps its digest.
	 */
	readonly issuers?: Readonly<Record<string, RelayIssuerArtifact>>
}

/** The algorithms a relay's issuer may sign with: RSA and P-256 signatures, nothing symmetric. */
export const RELAY_ISSUER_ALGORITHMS = ['ES256', 'RS256'] as const

export type RelayIssuerAlgorithm = (typeof RELAY_ISSUER_ALGORITHMS)[number]

/** One issuer a relay trusts: its exact `iss`, where its keys are, what it signs with and the oldest `iat` taken. */
export interface RelayIssuerArtifact {
	/** The token's `iss`, compared as a string. */
	readonly issuer: string
	/** The `https:` URL of its JSON Web Key Set. */
	readonly jwks: string
	/** Sorted, non-empty. */
	readonly algorithms: readonly RelayIssuerAlgorithm[]
	/** The oldest `iat` accepted, in ms before now. */
	readonly maxAgeMs: number
	/**
	 * `'refuse'`: a key set past its age whose refresh failed or was held back verifies nothing. Absent unless declared, so an issuer
	 * without it keeps its digest, and its stale set keeps verifying for the runtime's grace.
	 */
	readonly keysUnavailable?: 'refuse'
}

/** The longest `issuer` or `jwks` URL a relay may name. */
export const RELAY_ISSUER_URL_MAX_LENGTH = 2048

/**
 * Why `value` is no `issuer` (`role: 'issuer'`) or `jwks` URL of a relay's issuer, or `null`: the one rule the build,
 * the artifact parser and the checker apply. An absolute `https:` URL of printable ASCII without credentials or a
 * fragment; an issuer also without a query, as OpenID Connect requires.
 */
export function relayIssuerUrlProblem(value: string, role: 'issuer' | 'jwks'): string | null {
	if (value.length === 0 || value.length > RELAY_ISSUER_URL_MAX_LENGTH || !/^[\x21-\x7e]+$/.test(value)) {
		return `is not a URL of at most ${RELAY_ISSUER_URL_MAX_LENGTH} printable characters`
	}
	if (!URL.canParse(value)) {
		return 'is not an absolute URL'
	}
	const url = new URL(value)
	if (url.protocol !== 'https:') return "is not an 'https:' URL"
	if (url.username !== '' || url.password !== '') return 'carries credentials'
	if (value.includes('#')) return 'carries a fragment'
	if (role === 'issuer' && value.includes('?')) return 'carries a query, which an issuer never does'
	return null
}

/** One step of a relay: strict input and output, and how long it may run in its transaction. */
export interface RelayStepArtifact {
	readonly input: SchemaShape
	readonly output: SchemaShape
	readonly timeoutMs: number
}

/** A relay's site in `declared` and the name of its workload (of the kind `public`): `<mount>.relay`. */
export function relaySite(mount: string): string {
	return `${mount}.relay`
}

/**
 * The providers whose signature the framework checks by name; every one signs the raw body with the binding's secret,
 * and Twilio the public URL with it. Slack and Twilio post forms as well as JSON.
 */
export const WEBHOOK_PRESETS = ['github-sha256', 'slack', 'standard-webhooks', 'stripe', 'twilio'] as const

export type WebhookPreset = (typeof WEBHOOK_PRESETS)[number]

/**
 * How a delivery proves it holds its binding's secret: a preset, an HMAC the framework computes in a declared shape,
 * or the secret itself as a Basic password or a bearer token. A verifier is framework code, never the application's.
 * `basic` and `bearer` read `Authorization`, which the proxy passes only to a row that declares `authorization:
 * 'forward'` (ADR-0022 rule 3).
 */
export type WebhookScheme =
	| WebhookPreset
	| { readonly hmac: HmacScheme }
	| { readonly basic: true }
	| { readonly bearer: true }

export type HmacAlgorithm = 'sha1' | 'sha256' | 'sha512'

/**
 * An HMAC of the binding's secret over the signed content, read from `header` as `prefix` and the encoded digest.
 * `'timestamp.body'` signs `<timestamp>.<body>` with the `timestamp` header's Unix seconds, which must be within five
 * minutes of now; `id` names a header whose value the signed content starts with, as `<id>.`. The value tells one event
 * from another, so it must stay the same when the sender repeats the event.
 */
export interface HmacScheme {
	readonly header: string
	readonly algorithm: HmacAlgorithm
	readonly encoding: 'hex' | 'base64'
	readonly prefix?: string
	readonly timestamp?: string
	readonly signed: 'body' | 'timestamp.body'
	readonly id?: string
}

/** Where a workload's authority applies: the whole application, or one value of a dimension per binding. */
export type ScopeBinding = { readonly kind: 'app' } | { readonly kind: 'dimension'; readonly dimension: string }

export interface FileCollectionArtifact {
	/** The table whose rows own the files; a file inherits its owner's access. */
	readonly owner: string
	readonly read: string
	readonly write: string
	readonly delete: string
	readonly maxBytes: number
	readonly types: readonly string[]
	readonly maxPerOwner: number | null
	/**
	 * Whether a share link to the owner reaches the files: `true` through every link mount bound to the owner's
	 * dimension, a list through the named link mounts only.
	 */
	readonly link: boolean | readonly string[]
	/**
	 * Present when every upload waits `quarantined` for a clean malware verdict before it is served. Absent otherwise,
	 * so the digest of a contract that does not scan is what it was before the field existed.
	 */
	readonly scan?: true
}

/** One file kind: the media types its files may be, the largest file, and whether each waits for a clean scan. */
export interface FileKindArtifact {
	readonly types: readonly string[]
	readonly maxBytes: number
	/** Present when every file of the kind waits `quarantined` for a clean malware verdict before it is served. */
	readonly scan?: true
	/**
	 * Present when its files are shown rather than downloaded: every type is an inert image or an XML document a machine
	 * reads, and a row answering it is `response: 'inline-file'`. Absent otherwise, so every other kind keeps its digest.
	 */
	readonly inline?: true
}

export interface JobArtifact {
	readonly schedule: string
	readonly actions: readonly string[]
	readonly scope: ScopeBinding
	/** How long one attempt may run, in ms, every default applied. */
	readonly timeoutMs: number
	readonly retries: number
}

/** An export's procedures are endpoint rows whose source is this export. */
export interface ExportArtifact {
	readonly version: number
	readonly consumers: readonly string[]
	readonly audience: string
}

/**
 * What an export's consumer vendors (`fabrika connect add`): the export's identity and each procedure's schemas, by
 * the procedure's dotted path in the export. `digest` is `exportDigest` of the rest, and the consumer's import names it.
 */
export interface ExportDescription {
	readonly app: string
	readonly export: string
	readonly version: number
	readonly audience: string
	readonly procedures: Readonly<Record<string, ExportProcedureDescription>>
	readonly digest: string
}

export interface ExportProcedureDescription {
	readonly input: SchemaShape | null
	readonly output: SchemaShape
}

export interface ImportArtifact {
	readonly app: string
	readonly export: string
	readonly version: number
	/** The digest of the vendored export snapshot. */
	readonly digest: string
	readonly procedures: readonly string[]
	/** The endpoint ids whose handlers may call the import. */
	readonly usedBy: readonly string[]
	readonly timeoutMs: number | null
}

/**
 * One private service (ADR-0097): `image` is `<registry>/<repository>@sha256:<digest>` from an allowed registry
 * (`parseServiceImage`), `port` the port it serves HTTP on, `vcpu` and `memoryMib` the least it needs (`null`: the
 * provider's smallest), `maxInstances` how many run at once, and `egress` the exact origins it may call, sorted
 * (`parseServiceOrigin`); `[]` for none.
 */
export interface ServiceArtifact {
	readonly image: string
	readonly port: number
	readonly vcpu: number | null
	readonly memoryMib: number | null
	readonly maxInstances: number
	readonly egress: readonly string[]
}

/** `job:<name>`: a job's key in `ContractArtifact.declared`; an endpoint is keyed by its id. */
export const JOB_SITE_PREFIX = 'job:'

/**
 * What one site declares beyond its capability: `ctx.sql` in a mode, tables it reaches unscoped and in which mode, the
 * imports it calls, the link mount it issues. A review signal for the approver, never an enforcement decision.
 */
export interface DeclaredReach {
	readonly sql: 'read' | 'write' | null
	readonly unscoped: Readonly<Record<string, 'read' | 'write'>>
	readonly connect: readonly string[]
	/** The private services this site calls (`ctx.services`), sorted (ADR-0097). Absent unless declared, so the digest stays. */
	readonly services?: readonly string[]
	readonly issues: string | null
	/** The cron job this mutation kicks after its commit (an older release's form); absent unless declared, so the digest stays. */
	readonly then?: string
	/**
	 * The cron jobs this site may kick (`ctx.kick`), sorted: a mutation, a webhook or a job. Absent unless declared, so
	 * the digest stays. A contract's kick edges between jobs are acyclic.
	 */
	readonly kicks?: readonly string[]
	/** The mail transport this job reaches: the installation's or its own; absent unless declared. */
	readonly mailer?: JobMailer
	/**
	 * The webhook whose bindings this mutation creates and removes (`ctx.webhooks('<name>')`), seeing each new binding's
	 * secret once. Absent unless declared, so the digest stays.
	 */
	readonly binds?: string
	/**
	 * The token purposes this site signs (`ctx.tokens.sign('<purpose>', …)`), sorted. Absent unless declared, so the digest
	 * stays.
	 */
	readonly signs?: readonly string[]
	/**
	 * The HTTPS origins this site's code calls (`fetch`), sorted, each an exact origin or a one-label pattern
	 * (`parseEgressEntry`): a credentialed procedure, a webhook or a job. Or `'public'` (a cron job only): every public
	 * host over HTTPS or HTTP, never the installation or a private network (ADR-0075). Absent unless declared, so the
	 * digest stays.
	 */
	readonly egress?: DeclaredEgress
	/**
	 * The client certificate the site presents to an exact origin of its `egress` (mutual TLS), keyed by that origin: the
	 * application variables that hold it, never the certificate or the key (`ClientCertificateVariables`). Absent unless
	 * declared, so the digest stays.
	 */
	readonly clientCertificates?: Readonly<Record<string, ClientCertificateVariables>>
	/**
	 * What this site may do about ending a person's sessions in the whole installation (`ctx.signOuts`, ADR-0104 §6).
	 * Absent unless declared, so the digest stays.
	 */
	readonly signsOut?: SignOutReach
	/**
	 * A public procedure's workload actions, sorted: all its handler holds, through the key Control issues for the
	 * endpoint (`contractWorkloads`). Present only on a public procedure's entry, so every other digest stays.
	 */
	readonly actions?: readonly string[]
}

/**
 * The application variables of one client certificate (ADR-0093), each named, never held: `cert` the PEM certificate
 * (with its chain), `key` its PEM private key, `passphrase` the key's passphrase when it is encrypted, `ca` the PEM
 * certificates the origin's own certificate must chain to, in place of the runtime's default roots.
 */
export interface ClientCertificateVariables {
	readonly cert: string
	readonly key: string
	readonly passphrase?: string
	readonly ca?: string
}

/** The fields of `ClientCertificateVariables`, in the order the approval names them. */
export const CLIENT_CERTIFICATE_FIELDS = ['cert', 'key', 'passphrase', 'ca'] as const

/** The mail transports a job may declare: the installation's default, or the application's own. */
export const JOB_MAILERS = ['installation', 'own'] as const

export type JobMailer = (typeof JOB_MAILERS)[number]

export interface CspExtensions {
	readonly connectSrc: readonly CspSource[]
	readonly imgSrc: readonly CspSource[]
	readonly frameAncestors: readonly CspSource[]
	/** Present only when the contract names a script origin (or a challenge provider needs one). */
	readonly scriptSrc?: readonly CspSource[]
	/** Present only when the contract names a frame origin; `frame-src` is emitted only then. */
	readonly frameSrc?: readonly CspSource[]
	/** Present only when the contract names a stylesheet origin, such as a hosted font's stylesheet. */
	readonly styleSrc?: readonly CspSource[]
	/** Present only when the contract names a font origin. */
	readonly fontSrc?: readonly CspSource[]
	/**
	 * Present only when a challenge provider's widget starts its Web Workers from `blob:` URLs (ALTCHA): its one source is
	 * `blob:` (`WORKER_BLOB_SOURCE` of `@fabrika/proxy-core/headers`), never an origin, and the contract cannot declare it.
	 */
	readonly workerSrc?: readonly CspSource[]
	/**
	 * Present only when the contract declares it: the page may use the camera, `Permissions-Policy: camera=(self)` for the
	 * application's own origin, never a frame of another (ADR-0022). Absent, the camera stays off, so a digest stays.
	 */
	readonly camera?: CspFeature
	/**
	 * Present only when the contract declares it: the page's own scripts may compile WebAssembly, `script-src` gains
	 * `'wasm-unsafe-eval'` (ADR-0022). No `eval` of text comes with it. Absent, so a digest stays.
	 */
	readonly wasm?: CspFeature
}

export interface CspSource {
	readonly origin: string
	readonly purpose: string
}

/** A browser capability the contract opts into, with why, which the approval shows. */
export interface CspFeature {
	readonly purpose: string
}

// ── Table policies ──────────────────────────────────────────────────────────────────────────────

/**
 * The actions of one table operation, any one of which allows it: one action as its text, several as a list of at least
 * two. A single action stays text, so the artifact of a policy that names one keeps its shape and digest.
 */
export type TableActionArtifact = string | readonly string[]

/**
 * An application table's `actions.read` that every `app` endpoint, job and webhook reads with, whatever its action; never
 * a public procedure, a scoped site, a link or an export. No vocabulary may declare an action of this name.
 */
export const READ_ANY = 'any'

export interface TablePolicyArtifact {
	readonly scope: TableScope
	/** An inbox's read action is `read`; it has no write action, because only its form appends. */
	readonly actions: {
		readonly read: TableActionArtifact
		readonly insert: TableActionArtifact | null
		readonly update: TableActionArtifact | null
		readonly delete: TableActionArtifact | null
		/**
		 * A dimension or child table's actions besides `read` with which an `app` endpoint reads every row, read-only;
		 * present only when the policy names one.
		 */
		readonly appRead?: readonly string[]
		/** The actions with which an `app` endpoint counts and aggregates every row and reads none; present only when named. */
		readonly appCount?: readonly string[]
	}
	readonly insert: readonly string[]
	readonly update: readonly string[]
	readonly version: string | null
	readonly createdBy: string | null
	/**
	 * Column → its own actions. A column without a read action falls back to the table's; a column with a write action
	 * is updated by that action only, never by the table's update action.
	 */
	readonly columns: Readonly<Record<string, ColumnPolicyArtifact>>
	/**
	 * Column → the file kind it holds: a foreign key to `fabrika_files`, written only with a file reference. The table's
	 * actions are the file's authority. Absent unless declared, so the digest stays.
	 */
	readonly files?: Readonly<Record<string, string>>
	/**
	 * A view (ADR-0072): read like its scope's tables, written by nothing, its containment stated by its SQL alone.
	 * Absent for a table, so the digest stays.
	 */
	readonly view?: true
	/** Relation → how a row of this table confers it. Absent unless declared, so the digest stays. */
	readonly confers?: Readonly<Record<string, ConfersArtifact>>
	/** Action → the condition a row must meet for it, narrowing what any grant of it reaches. Absent unless declared. */
	readonly when?: Readonly<Record<string, ConditionArtifact>>
	/**
	 * Relation → action → the condition a row the relation reaches must meet for it; it narrows that relation's reach only.
	 * Absent unless declared, so the digest stays. A reader that ignores it reaches more: Control refuses to publish it to
	 * an application pinned below the release that enforces it.
	 */
	readonly relationWhen?: Readonly<Record<string, Readonly<Record<string, ConditionArtifact>>>>
	/**
	 * Relation of the table's own dimension → the ancestor its rows reveal. Absent unless declared, so the digest stays.
	 * A reader that ignores it reaches less, never more.
	 */
	readonly reveals?: Readonly<Record<string, RevealsArtifact>>
	/**
	 * Dimension outside the chain → the column a `Within`'s read reaches a row through. Absent unless declared, so the
	 * digest stays. A reader that ignores it reaches less, never more.
	 */
	readonly readThrough?: Readonly<Record<string, string>>
	/**
	 * Dimension of `readThrough` → the actions a `Ref` held through that path holds, writes included; whoever inserts the
	 * path's column must hold each at the node it names. Absent unless declared, so the digest stays. A reader that
	 * ignores it reaches less, never more.
	 */
	readonly writeThrough?: Readonly<Record<string, readonly string[]>>
	/**
	 * The table's own dimension → the ancestor its rows reveal to a grant at their node, for a `Within`'s reads. Absent
	 * unless declared, so the digest stays. A reader that ignores it reaches less, never more.
	 */
	readonly memberReveals?: Readonly<Record<string, MemberRevealsArtifact>>
	/**
	 * Relation → the access view that lists the rows it reaches (ADR-0076). Absent unless declared, so the digest stays.
	 * A reader that ignores it reaches less, never more.
	 */
	readonly access?: Readonly<Record<string, AccessArtifact>>
	/**
	 * What an open page is told of the table's changes (ADR-0106). Absent without `realtime`, so the digest stays, and for
	 * a table nobody is told of: a view, and one that declares `live: false`.
	 */
	readonly live?: LiveTableArtifact
}

/**
 * What an open page is told of a change of a table (ADR-0106), and all its triggers are made of. A topic is a stream at a
 * node: that a row there changed, as the stream carries it.
 */
export interface LiveTableArtifact {
	/** The column that names a row; `null` for a reference table, which has none. */
	readonly key: string | null
	/** The nodes a row lies at, outermost first. A topic names a node by its own value and those of all above it. */
	readonly nodes: readonly { readonly dimension: string; readonly column: string }[]
	/** The column that holds a principal id: a row where it is filled is told to that person alone. */
	readonly person: string | null
	/** The version moves with every write: alone it is news only where none of `unless` changed. */
	readonly version: { readonly column: string; readonly unless: readonly string[] } | null
	readonly streams: readonly LiveStreamArtifact[]
	/** How a row gives people access, and so whom a change of it takes something away from. Absent where it gives none. */
	readonly access?: readonly LiveAccessArtifact[]
}

/**
 * A row gives its person access while `when` admits it. A write after which it no longer does, or gives less, ends what the
 * person holds open.
 */
export interface LiveAccessArtifact {
	/** The column that holds the person's principal id, or, with `through`, the key of the row that does. */
	readonly person: string
	readonly through: { readonly table: string; readonly key: string; readonly column: string } | null
	readonly when: ConditionArtifact | null
	/** What the access is to: a change of one of them takes some of it away. */
	readonly columns: readonly string[]
	/**
	 * What every answer to the person may be made of besides (`ctx.caller`): a change of one of them takes nothing away, and
	 * the person's pages read again. Absent where there is none.
	 */
	readonly tells?: readonly string[]
	/** When it ends by itself; an earlier end takes access away. */
	readonly expires: string | null
}

/** The changes that everybody who holds one right learns of: of the rows it reads and the columns it reads in them. */
export interface LiveStreamArtifact {
	readonly name: string
	/** The rows it carries, by their own columns; `null`: every row. */
	readonly when: ConditionArtifact | null
	readonly columns: readonly string[]
	/**
	 * `rows` carries that a row came, went, moved or changed. `published` the same of what the application shows of it,
	 * where a new version alone is no news. `columns` only that one of them changed in a row that was there and stayed.
	 */
	readonly kind: 'rows' | 'published' | 'columns'
	/** The view that says who reads the row now, whose `principal` alone is told; `null`: whoever hears the topic. */
	readonly readers: { readonly view: string; readonly row: string; readonly principal: string } | null
}

/** An access view: its `row` column names the table's key; `principal` is compared to the caller, `member` to its nodes. */
export interface AccessArtifact {
	readonly view: string
	readonly row: string
	readonly principal: string | null
	readonly member: string | null
}

/**
 * A row reveals its node in `to` for `actions` to a grant of them at the row's own node, or at the node its path to the
 * key's dimension names, while `when` admits the row.
 */
export interface MemberRevealsArtifact {
	readonly to: string
	readonly actions: readonly string[]
	readonly when?: ConditionArtifact
	/**
	 * Through a path, on a table with an insert: the writer picks the node, and `self` lets it pick one where it holds a
	 * grant the reveal counts. Absent otherwise; only a reader that refuses a path's key reads it.
	 */
	readonly assign?: { readonly self: boolean }
}

/** A row the relation reaches reveals its node in `to` for `actions`, while `when` admits the row. */
export interface RevealsArtifact {
	readonly to: string
	readonly actions: readonly string[]
	readonly when?: ConditionArtifact
	/** On a reveal matched through `readThrough`: an insert delegates, and `self` lets it name a node its writer holds. */
	readonly assign?: { readonly self: boolean }
}

/** A row names `principal` at the node in `node`, until `expires`, while `when` admits it; `assign` bounds its writer. */
export interface ConfersArtifact {
	/** The column that holds the principal, or `<column>.<principal column>` through one foreign key of the table. */
	readonly principal: string
	readonly node: string
	readonly expires: string | null
	readonly when?: ConditionArtifact
	readonly assign: { readonly maxDays: number | null; readonly self: boolean } | null
}

/**
 * A structured row condition: connectives, `{ '<column or fk_column.column>': test }` with every test holding, or
 * `some` / `none` of the rows of one table whose foreign key names the row, also at the end of a path
 * (`{ '<fk_column>': { some: … } }`). Each form is absent from a condition that does not use it, so its digest stays.
 */
export type ConditionArtifact =
	| { readonly allOf: readonly ConditionArtifact[] }
	| { readonly anyOf: readonly ConditionArtifact[] }
	| { readonly not: ConditionArtifact }
	| RowsTestArtifact
	| { readonly [path: string]: ColumnTestArtifact | RowsTestArtifact }

/** `some` or `none` of the rows of one table whose foreign key names the row. */
export type RowsTestArtifact =
	| { readonly some: Readonly<Record<string, ConditionArtifact>> }
	| { readonly none: Readonly<Record<string, ConditionArtifact>> }

export type ConditionLiteralArtifact = string | number | boolean

/** One operator of a column test; `{ now: true }` compares a timestamp with the statement's clock. */
export interface ColumnTestArtifact {
	readonly eq?: ConditionLiteralArtifact
	readonly notEq?: ConditionLiteralArtifact
	readonly in?: readonly ConditionLiteralArtifact[]
	readonly notIn?: readonly ConditionLiteralArtifact[]
	readonly isNull?: boolean
	readonly lt?: ConditionLiteralArtifact | { readonly now: true }
	readonly lte?: ConditionLiteralArtifact | { readonly now: true }
	readonly gt?: ConditionLiteralArtifact | { readonly now: true }
	readonly gte?: ConditionLiteralArtifact | { readonly now: true }
}

/** A column's own read actions, its own write actions (each one as its text, several as a list), or both; an absent one is left out. */
export interface ColumnPolicyArtifact {
	readonly read?: TableActionArtifact
	readonly write?: TableActionArtifact
}

export type TableScope =
	| {
		readonly mode: 'dimension'
		readonly dimension: string
		readonly key: string
		readonly container: { readonly dimension: string; readonly column: string } | null
	}
	| { readonly mode: 'child'; readonly parent: string; readonly key: string; readonly column: string; readonly inherit: readonly string[] }
	| { readonly mode: 'inbox'; readonly form: string }
	| { readonly mode: 'reference'; readonly reason: string }
	/** Rows of the whole application, in no dimension: an `app` endpoint reads and writes them. */
	| { readonly mode: 'app'; readonly reason: string; readonly key: string }
