// A contract as plain data, with each schema of type `S`: a zod schema in the evaluated contract, a `SchemaShape`
// once described. `buildArtifact` reads only this shape, so a reader that produces it from source (B1) and
// `compileContract` normalize through the same code.

import type { CspFeature, CspSource, DimensionValue, MailTemplate, RpcCaller, UntrustedMarks } from '@fabrika/auth-core'

export interface ContractDeclaration<S> {
	readonly app: string
	readonly dimensions: Readonly<Record<string, DimensionDeclaration>>
	readonly actions: Readonly<Record<string, string>>
	/** The names of the actions held through a relation only; absent without any. */
	readonly relationActions?: readonly string[]
	/** The names of the actions a grant to an agent must name; absent without any. */
	readonly consentActions?: readonly string[]
	readonly roles: Readonly<Record<string, RoleDeclaration>>
	/** The vocabulary's relations, by name; absent without any. */
	readonly relations?: Readonly<Record<string, { readonly dimension: string }>>
	readonly mounts: Readonly<Record<string, MountDeclaration<S>>>
	readonly files: Readonly<Record<string, FileKindDeclaration>>
	readonly jobs: Readonly<Record<string, CronDeclaration>>
	readonly exports: Readonly<Record<string, ExportDeclaration<S>>>
	readonly imports: Readonly<Record<string, ImportDeclaration>>
	readonly csp: CspDeclaration
	/** The private services the application runs, by name, as written (ADR-0097); `buildArtifact` parses them. Absent without any. */
	readonly services?: unknown
	/** The token purposes of `defineApp`'s options, by purpose; absent without any. */
	readonly tokens?: Readonly<Record<string, TokenDeclaration<S>>>
	/** A language IAM speaks; `buildArtifact` refuses another value. */
	readonly locale?: string
	readonly displayName?: string
	/** Message kind → locale → template; `buildArtifact` refuses an unknown kind or locale and a bad template. */
	readonly mail?: Readonly<Record<string, Readonly<Record<string, MailTemplate>>>>
	/** The actions that manage and list the application's own people, and the one that signs one of them out everywhere. */
	readonly members?: { readonly manage: string; readonly list: string; readonly signOut?: string }
	/** `'labels'` only; `buildArtifact` refuses another value, and refuses it without `members`. */
	readonly directory?: string
	/** The identification page of a terminal; `buildArtifact` refuses a path a public SPA mount does not serve. */
	readonly terminal?: { readonly identify: string }
	/** `true`: the application notifies people through Web Push (ADR-0088); `buildArtifact` refuses another value. */
	readonly notifications?: unknown
	/** `true`: an open page learns of a change over a live connection (ADR-0105); `buildArtifact` refuses another value. */
	readonly realtime?: unknown
	/** The rooms and who sees who is online (ADR-0112), as written; `buildArtifact` checks both. Absent without any. */
	readonly rooms?: Readonly<Record<string, RoomDeclaration<S>>>
	readonly online?: unknown
	/** `'owned'`: the application owns its database (ADR-0098); `buildArtifact` refuses another value. */
	readonly database?: unknown
}

/** A room of the live connection (ADR-0112): who has one object of dimension `on` open, each with a small state. */
export interface RoomDeclaration<S> {
	readonly on: string
	/** What a person needs on the object to join: anybody else gets the 404 of a missing one. */
	readonly action: string
	/** `z.strictObject` of what a person says of themselves. Every field is optional, or a boolean, which starts as `false`. */
	readonly state: S
	/** Fields that turn off by themselves this many seconds after they were last set: `{ typing: 5 }`. */
	readonly expires?: Readonly<Record<string, number>>
	/**
	 * Whom an external person is shown: nobody (`never`, the default), or whoever has a field of `expires` on right now
	 * (`active`), with those fields alone.
	 */
	readonly showToExternal?: 'never' | 'active'
}

/**
 * The keys of the object `defineContract`'s callback returns that are sections, not mounts. Every other key is a
 * mount. A reader of source splits the object the same way.
 */
export const SURFACE_SECTIONS = ['files', 'jobs', 'exports', 'imports', 'csp', 'tokens', 'services', 'rooms', 'online'] as const

export type SurfaceSection = (typeof SURFACE_SECTIONS)[number]

/** Whether `name` is a section. `rooms` and `online` came late, so a contract may have a mount of that name, and it stays one. */
export function isSurfaceSection(name: string, entry: unknown): boolean {
	if (!SURFACE_SECTIONS.some((section) => section === name)) return false
	return (name !== 'rooms' && name !== 'online') || typeof entry !== 'object' || entry === null || typeof Reflect.get(entry, 'kind') !== 'string'
}

/**
 * The option fields each builder takes, and the fields it sets itself. A builder copies only its option fields and
 * records every other key of its options in `unknownOptions`, so an option can never replace what the builder set;
 * `buildArtifact` refuses a non-empty `unknownOptions`. A reader of source fills it the same way.
 */
export type Builder = 'procedure' | 'rpc' | 'link' | 'spa' | 'webhook' | 'relay' | 'step' | 'fileKind' | 'cron' | 'export' | 'attachment'

export interface BuilderFields {
	readonly options: readonly string[]
	readonly owned: readonly string[]
}

export const BUILDER_FIELDS: Readonly<Record<Builder, BuilderFields>> = {
	procedure: { options: ['input', 'output', 'access', 'actions', 'admission', 'limits', 'http', 'session'], owned: ['~kind', 'type'] },
	rpc: { options: ['callers'], owned: ['kind', 'prefix', 'procedures'] },
	link: { options: ['spa', 'dimension', 'grants', 'issuedBy', 'maxDays', 'procedures'], owned: ['kind', 'prefix'] },
	spa: { options: ['dir', 'access', 'browserConfig'], owned: ['kind', 'prefix'] },
	webhook: { options: ['scheme', 'boundTo', 'actions', 'input', 'limits'], owned: ['kind', 'path'] },
	relay: { options: ['methods', 'actions', 'steps', 'limits', 'issuers'], owned: ['kind', 'prefix'] },
	step: { options: ['input', 'output', 'limits'], owned: [] },
	fileKind: { options: ['types', 'maxBytes', 'scan', 'inline'], owned: ['kind'] },
	cron: { options: ['actions', 'limits', 'retries'], owned: ['kind', 'schedule'] },
	export: { options: ['version', 'consumers', 'audience', 'procedures'], owned: ['kind'] },
	attachment: { options: ['format', 'filename', 'row', 'maxBytes', 'maxRows'], owned: [] },
}

/** The keys of `options` that are not `builder`'s option fields. */
export function unknownOptions(options: object, builder: Builder): string[] {
	const declared = BUILDER_FIELDS[builder].options
	return Object.keys(options).filter((key) => !declared.includes(key))
}

/**
 * The off-road fields a site of the staged kit declares beside its builder's options. The kit copies them into
 * `declared`; `buildArtifact` checks which of them the site may carry.
 */
export const DECLARED_FIELDS = [
	'sql',
	'unscoped',
	'connect',
	'issues',
	'mailer',
	'kicks',
	'binds',
	'signs',
	'egress',
	'clientCertificates',
	'services',
	'signsOut',
] as const

/**
 * A procedure's fields that only the staged kit takes, so `defineContract` refuses them as unknown. `mcp` declares a tool
 * (ADR-0109). Only the runtime reads the other two, never the artifact: `caller: false` opts out of `ctx.caller`, which
 * reads the application's own row and decides nothing the proxy or Control sees, and `live` says which tables a page waits
 * for (ADR-0106), while the table policies alone say whether its reader may hear of them.
 */
export const RUNTIME_PROCEDURE_FIELDS = ['caller', 'live', 'mcp'] as const

/** The keys of a kit site's `options` that are neither `builder`'s option fields nor fields of the kit. */
export function kitUnknownOptions(options: object, builder: Builder): string[] {
	return unknownOptions(options, builder).filter((key) =>
		!DECLARED_FIELDS.some((field) => field === key) && !(builder === 'procedure' && RUNTIME_PROCEDURE_FIELDS.some((field) => field === key))
	)
}

/**
 * The reach a site of the staged kit declares, as written (`sql`, `unscoped`, `connect`, `issues`, `mailer`, `kicks`, `binds`, `signs`, `egress`,
 * `clientCertificates`, `services`, `signsOut`): only the fields
 * its options carry. Unchecked here: the static reader copies what the source holds, and `buildArtifact` parses it.
 */
export interface DeclaredDeclaration {
	readonly sql?: unknown
	readonly unscoped?: unknown
	readonly connect?: unknown
	readonly issues?: unknown
	readonly mailer?: unknown
	readonly kicks?: unknown
	readonly binds?: unknown
	readonly signs?: unknown
	readonly egress?: unknown
	readonly clientCertificates?: unknown
	readonly services?: unknown
	readonly signsOut?: unknown
}

/** The declared fields of a kit site's options, each one only when the options carry it. */
export function declaredOf(options: DeclaredDeclaration): DeclaredDeclaration {
	return {
		...(options.sql === undefined ? {} : { sql: options.sql }),
		...(options.unscoped === undefined ? {} : { unscoped: options.unscoped }),
		...(options.connect === undefined ? {} : { connect: options.connect }),
		...(options.issues === undefined ? {} : { issues: options.issues }),
		...(options.mailer === undefined ? {} : { mailer: options.mailer }),
		...(options.kicks === undefined ? {} : { kicks: options.kicks }),
		...(options.binds === undefined ? {} : { binds: options.binds }),
		...(options.signs === undefined ? {} : { signs: options.signs }),
		...(options.egress === undefined ? {} : { egress: options.egress }),
		...(options.clientCertificates === undefined ? {} : { clientCertificates: options.clientCertificates }),
		...(options.services === undefined ? {} : { services: options.services }),
		...(options.signsOut === undefined ? {} : { signsOut: options.signsOut }),
	}
}

/** One token purpose as written: its claims schema and its longest lifetime; `buildArtifact` checks both. */
export interface TokenDeclaration<S> {
	readonly claims: S
	readonly maxDays: unknown
}

/** Option keys outside the builder's option fields; `buildArtifact` refuses any. */
interface OptionsRecord {
	readonly unknownOptions?: readonly string[]
}

export interface DimensionDeclaration {
	readonly in?: string
	readonly creator?: string
	readonly members?: { readonly manage: string; readonly list: string }
	/** `'labels'` only; `buildArtifact` refuses another value. */
	readonly directory?: string
	/** The values the console offers for a grant here (ADR-0085); `buildArtifact` checks the list. */
	readonly values?: readonly DimensionValue[]
	/** The query procedure, by endpoint id, IAM asks for the values (ADR-0085 §4); `buildArtifact` checks its row. */
	readonly valuesFrom?: string
}

export interface RoleDeclaration {
	readonly grants: readonly string[]
	readonly member?: { readonly scope: string; readonly assignableBy: readonly string[] }
	/** `true` only; `buildArtifact` refuses another value, and refuses it on a role without `member`. */
	readonly external?: boolean
	/** Relation → the actions a global holder of the role holds where a row of the relation names them. */
	readonly via?: Readonly<Record<string, readonly string[]>>
}

export type AccessDeclaration =
	| { readonly member: true }
	| { readonly action: string; readonly over: string }
	| { readonly action: string; readonly in: string; readonly from: string }
	| { readonly action: string; readonly on: string; readonly from: string }
	| { readonly action: string; readonly creates: string }
	| { readonly action: string; readonly app: true }
	/** Any one of several actions as a global grant; `buildArtifact` refuses it outside an RPC mount's procedure. */
	| { readonly anyOf: readonly string[]; readonly app: true }
	| { readonly capabilities: Readonly<Record<string, CapabilityDeclaration>> }
	/** Anyone calls it; its handler runs as the procedure's own workload, with its top-level `actions`. RPC only. */
	| { readonly public: true }

/** One of several capabilities: an action in a dimension, listed `over` it or read from an input field. */
export type CapabilityDeclaration =
	| { readonly action: string; readonly over: string }
	| { readonly action: string; readonly in: string; readonly from: string }
	| { readonly action: string; readonly on: string; readonly from: string }

/**
 * An export procedure's access: an action in a dimension, never `member`, because the consumer's key holds exactly the
 * actions, never `app`, because a v1 export declares one dimension, and never several capabilities.
 */
export type ExportAccessDeclaration = Exclude<
	AccessDeclaration,
	| { readonly member: true }
	| { readonly app: true }
	| { readonly capabilities: Readonly<Record<string, CapabilityDeclaration>> }
	| { readonly public: true }
>

export interface LinkAccessDeclaration {
	readonly action: string
}

/** `{ public: true }` serves the SPA to anyone, with no session: an anonymous `public-spa` row. */
export type SpaAccessDeclaration =
	| { readonly member: true }
	| { readonly action: string; readonly over: string }
	| { readonly action: string; readonly app: true }
	| { readonly public: true }

export type ProcedureType = 'query' | 'mutation'

export interface ProcedureDeclaration<S, Access = AccessDeclaration> extends OptionsRecord {
	readonly '~kind': 'procedure'
	readonly type: ProcedureType
	/** `null` when the procedure takes no input. */
	readonly input: S | null
	readonly output: S
	readonly access: Access
	/** A public procedure's workload actions, as written: all its handler holds. Required there, refused elsewhere. */
	readonly actions?: unknown
	/** `{ origins?, rate?, challenge? }`, as written; `buildArtifact` merges it into the defaults. */
	readonly admission?: unknown
	/** `{ maxBytes?, timeoutMs? }`, as written; `buildArtifact` checks each against its ceiling. */
	readonly limits?: unknown
	/** `{ method?, query?, body?, cache? }`, as written; `buildArtifact` checks the HTTP shape's rules. */
	readonly http?: unknown
	/** `{ name, description, destructive?, idempotent? }`, as written; `buildArtifact` checks it (ADR-0109). */
	readonly mcp?: unknown
	/** `'live'`: only the session of a person signed in to a browser reaches it (ADR-0104); `buildArtifact` refuses another value. */
	readonly session?: unknown
	/** What a procedure of the staged kit declares off the paved road; a `defineContract` procedure has none. */
	readonly declared?: unknown
	/**
	 * Set by `describeContract` when the output is an `attachment()`: the procedure answers a file, and its described
	 * `output` is the array of rows the handler returns.
	 */
	readonly attachment?: AttachmentDeclaration
	/** Set by `describeContract` when the output is a `redirect()`: the procedure answers a redirect to `{ to }`. */
	readonly redirect?: RedirectDeclaration
	/** Set by `describeContract` for a procedure with `mcp` whose output holds `untrusted()` texts: where they lie. */
	readonly untrusted?: UntrustedMarks
}

/** The origins a `redirect()` output lists, as written; `buildArtifact` checks each. */
export interface RedirectDeclaration {
	readonly origins: readonly string[]
}

/**
 * The file an `attachment()` output declares beside its row schema, as written; `buildArtifact` checks each field and
 * applies the default `maxRows`.
 */
export interface AttachmentDeclaration extends OptionsRecord {
	readonly format: string
	readonly filename: string
	readonly maxBytes: number
	readonly maxRows?: number
}

/** Procedures by name; a nested object groups them, and the path joins the names with `.`. */
export interface ProcedureTreeDeclaration<S, Access = AccessDeclaration> {
	readonly [name: string]: ProcedureDeclaration<S, Access> | ProcedureTreeDeclaration<S, Access>
}

export type MountDeclaration<S> =
	| RpcMountDeclaration<S>
	| LinkMountDeclaration<S>
	| SpaMountDeclaration
	| HealthMountDeclaration
	| WebhookMountDeclaration<S>
	| RelayMountDeclaration<S>

export interface RpcMountDeclaration<S> extends OptionsRecord {
	readonly kind: 'rpc'
	readonly prefix: string
	/** The callers of its credentialed procedures; none when every procedure is public. */
	readonly callers: readonly RpcCaller[]
	readonly procedures: ProcedureTreeDeclaration<S>
	/** The kit's `c.rpc` options, as written; `buildArtifact` takes `'backward'` and `'unchecked'`. */
	readonly compatibility?: unknown
}

export interface LinkMountDeclaration<S> extends OptionsRecord {
	readonly kind: 'link'
	readonly prefix: string
	readonly spa: string
	readonly dimension: string
	readonly grants: readonly string[]
	readonly issuedBy: string
	readonly maxDays: number
	readonly procedures: ProcedureTreeDeclaration<S, LinkAccessDeclaration>
}

export interface SpaMountDeclaration extends OptionsRecord {
	readonly kind: 'spa'
	readonly prefix: string
	readonly dir: string
	readonly access: SpaAccessDeclaration
	/** Application variables whose values the mount's pages read from `<prefix>/__fabrika-config.json`. */
	readonly browserConfig?: readonly string[]
}

export interface HealthMountDeclaration {
	readonly kind: 'health'
	readonly path: string
}

export interface WebhookMountDeclaration<S> extends OptionsRecord {
	readonly kind: 'webhook'
	readonly path: string
	/** A preset or a verifier shape, as written; `buildArtifact` checks it. */
	readonly scheme: unknown
	/** A dimension, or `app` for the whole application. */
	readonly boundTo: string
	readonly actions: readonly string[]
	readonly input: S
	/** `{ maxBytes?, timeoutMs? }`, as written; `buildArtifact` checks each against its ceiling. */
	readonly limits?: unknown
	/** What a webhook of the staged kit declares off the paved road. */
	readonly declared?: unknown
}

/**
 * A relay (`app.relay(prefix, …)`, ADR-0100): every request below `prefix` by one of `methods`, served by a handler
 * outside any transaction that reaches the data only through `steps`, under the workload `<mount>.relay` holding
 * `actions`.
 */
export interface RelayMountDeclaration<S> extends OptionsRecord {
	readonly kind: 'relay'
	readonly prefix: string
	/** As written; `buildArtifact` checks each is a relay method, once. */
	readonly methods: readonly string[]
	readonly actions: readonly string[]
	readonly steps: Readonly<Record<string, RelayStepDeclaration<S>>>
	/** `{ maxBytes?, timeoutMs? }`, as written; `buildArtifact` checks each against its ceiling. */
	readonly limits?: unknown
	/** `{ <name>: { issuer, jwks, algorithms?, maxAgeMs?, keysUnavailable? } }`, as written; `buildArtifact` checks each. */
	readonly issuers?: unknown
	/** What a relay of the staged kit declares off the paved road: its `egress` only. */
	readonly declared?: unknown
}

/** One step of a relay (`app.step({ input, output, limits? })`): it runs in a transaction of its own. */
export interface RelayStepDeclaration<S> extends OptionsRecord {
	readonly input: S
	readonly output: S
	/** `{ timeoutMs? }`, as written; `buildArtifact` checks it against its ceiling. */
	readonly limits?: unknown
}

/**
 * A file kind (`c.files({ types, maxBytes, scan?, inline? })`, no `owner`): a class of stored files a table's file column holds.
 * It has no owner, no actions and no endpoint.
 */
export interface FileKindDeclaration extends OptionsRecord {
	readonly kind: 'file-kind'
	readonly types: readonly string[]
	readonly maxBytes: number
	/** Every file waits `quarantined` until the scan gives it a clean verdict; a byte consumer answers 409 until then. */
	readonly scan?: boolean
	/** Its files are shown, not downloaded: only inert images and the XML documents a machine reads. */
	readonly inline?: boolean
}

export interface CronDeclaration extends OptionsRecord {
	readonly kind: 'cron'
	readonly schedule: string
	readonly actions: readonly string[]
	/** `{ timeoutMs? }`, as written; `buildArtifact` checks it against its ceiling. */
	readonly limits?: unknown
	readonly retries?: number
	/** What a job of the staged kit declares off the paved road. */
	readonly declared?: unknown
}

export interface ExportDeclaration<S> extends OptionsRecord {
	readonly kind: 'export'
	readonly version: number
	readonly consumers: readonly string[]
	readonly audience: string
	readonly procedures: ProcedureTreeDeclaration<S, ExportAccessDeclaration>
}

export interface ImportDeclaration {
	readonly app: string
	readonly export: string
	readonly version: number
	readonly digest: string
	readonly procedures: readonly string[]
	readonly usedBy: readonly string[]
	readonly timeoutMs?: number
}

export interface CspDeclaration {
	readonly connectSrc?: readonly CspSource[]
	readonly imgSrc?: readonly CspSource[]
	readonly frameAncestors?: readonly CspSource[]
	readonly scriptSrc?: readonly CspSource[]
	readonly frameSrc?: readonly CspSource[]
	readonly styleSrc?: readonly CspSource[]
	readonly fontSrc?: readonly CspSource[]
	/** The page may use the camera on its own origin (`camera=(self)`); off unless declared. */
	readonly camera?: CspFeature
	/** Any script the page runs may compile WebAssembly (`'wasm-unsafe-eval'`); off unless declared. */
	readonly wasm?: CspFeature
}

export function isProcedure<S, Access>(
	node: ProcedureDeclaration<S, Access> | ProcedureTreeDeclaration<S, Access>,
): node is ProcedureDeclaration<S, Access> {
	return node['~kind'] === 'procedure'
}
