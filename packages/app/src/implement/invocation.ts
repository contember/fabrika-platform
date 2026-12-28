// One invocation of a staged-kit site — an endpoint request, a webhook delivery, a job attempt — and the `ctx.db` its
// handler reaches data through. The invocation owns one transaction, opened by the first statement: the dispatcher
// commits it after the handler returned and its output passed validation, and rolls it back otherwise. Every handle
// is bound to the invocation: called from another request, another `boot`, or after it ended, it refuses.

import {
	CLIENT_CERTIFICATE_FIELDS,
	type ClientCertificateVariables,
	type ContractArtifact,
	type DeclaredEgress,
	JOB_MAILERS,
	type JobMailer,
	PUBLIC_EGRESS,
	SIGN_OUT_REACHES,
	type SignOutReach,
} from '@fabrika/auth-core'
import {
	type DataAccess,
	type DataHandles,
	type DataSite,
	type FileBinding,
	type InvocationTransaction,
	type NewWake,
	type QueryRefusal,
	QueryRefusedError,
	type ReadLog,
	type Session,
	type SqlTag,
} from '@fabrika/db/framework'
import type { DataKind, UnscopedMode } from '@fabrika/db/tables'
import type { CallerDeclaration } from '../contract/caller'
import type { SqlMode } from '../contract/context'
import { DECLARED_FIELDS } from '../contract/declaration'
import type { LiveDeclaration } from '../contract/live'
import { CapabilityRefusedError, isActiveRequest, type RequestFrame } from './capability'
import { ServerFault } from './faults'
import type { LiveSite } from './live-site'

/** A site's declared off-road reach, parsed at `boot`: what its handler's `ctx` gets beyond the paved road. */
export interface SiteDeclaration {
	readonly sql: SqlMode | null
	readonly unscoped: Readonly<Record<string, UnscopedMode>>
	readonly connect: readonly string[]
	readonly issues: string | null
	readonly mailer: JobMailer | null
	/** Whether the job reads the changes of people's access (`ctx.memberChanges`). */
	readonly memberChanges: boolean
	/** The cron jobs `ctx.kick` may name. */
	readonly kicks: readonly string[]
	/** The webhook whose bindings `ctx.webhooks` creates and removes. */
	readonly binds: string | null
	/** The token purposes `ctx.tokens.sign` may sign. */
	readonly signs: readonly string[]
	/** The HTTPS origins the global `fetch` reaches while the site's handler runs, or `'public'`: every public host (a cron job). */
	readonly egress: DeclaredEgress
	/** The application variables of the client certificate the guard presents to each origin named here (ADR-0093). */
	readonly clientCertificates: Readonly<Record<string, ClientCertificateVariables>>
	/** The private services `ctx.services` reaches (ADR-0097). */
	readonly services: readonly string[]
	/** What `ctx.signOuts` may do about ending a person's sessions (ADR-0104 §6). */
	readonly signsOut: SignOutReach | null
}

/** A public procedure's reach: the texts the verified signed tokens of its request carry, which name the rows it changes. */
export interface PublicReach {
	readonly carried: ReadonlySet<string>
}

export type SiteFunction = (args: { readonly input?: unknown; readonly ctx: object }) => unknown

/**
 * A handler tree leaf of a staged-kit site, which `serve` builds from each handled endpoint, job and webhook: the
 * handler and the site's `declared` object. `boot` builds the site's `ctx.db` (and the declared handles) from it.
 */
export interface SiteHandler {
	readonly handler: SiteFunction
	readonly declared: unknown
	/** The caller's row the framework reads before the handler (`ctx.caller`); `null` for a site that has none. */
	readonly caller: CallerDeclaration | null
	/** `live` of a query (ADR-0106); `null` for a site that declares none. */
	readonly live: LiveDeclaration | null
}

const sites = new WeakSet<object>()

/** The leaf `serve` puts in the handler tree for one site. */
export function siteHandler(
	handler: SiteFunction,
	declared: unknown,
	caller: CallerDeclaration | null = null,
	live: LiveDeclaration | null = null,
): SiteHandler {
	const site = Object.freeze({ handler, declared, caller, live })
	sites.add(site)
	return site
}

/** Whether a handler tree node is a site leaf, rather than a group of handlers that happens to have the same fields. */
export function isSiteHandler(node: unknown): node is SiteHandler {
	return typeof node === 'object' && node !== null && sites.has(node)
}

export const NO_DECLARATION: SiteDeclaration = Object.freeze({
	sql: null,
	unscoped: Object.freeze({}),
	connect: Object.freeze([]),
	issues: null,
	mailer: null,
	memberChanges: false,
	kicks: Object.freeze([]),
	binds: null,
	signs: Object.freeze([]),
	egress: Object.freeze([]),
	clientCertificates: Object.freeze({}),
	services: Object.freeze([]),
	signsOut: null,
})

function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		return false
	}
	const prototype: unknown = Object.getPrototypeOf(value)
	return prototype === Object.prototype || prototype === null
}

function ownField(record: Readonly<Record<string, unknown>>, key: string): unknown {
	return Object.hasOwn(record, key) ? record[key] : undefined
}

/**
 * The site's `declared` object, parsed at the boundary: the kit's types already refused what is wrong in it, and this
 * refuses it again, because a widened or cast declaration would otherwise reach further than its site shows.
 */
export function parseDeclaration(where: string, declared: unknown, kind: DataKind, artifact: ContractArtifact, problems: string[]): SiteDeclaration {
	if (declared === undefined) {
		return NO_DECLARATION
	}
	if (!isPlainObject(declared)) {
		problems.push(`${where}: its declaration is not a plain object`)
		return NO_DECLARATION
	}
	for (const key of Object.keys(declared)) {
		if (!DECLARED_FIELDS.some((field) => field === key)) {
			problems.push(`${where}: '${key}' is no declaration (declarations: ${DECLARED_FIELDS.join(', ')})`)
		}
	}
	const reads = kind === 'query'
	const sql = ownField(declared, 'sql')
	if (sql !== undefined && sql !== 'read' && (sql !== 'write' || reads)) {
		problems.push(`${where}: sql is ${JSON.stringify(sql)}; ${reads ? "a query declares only sql: 'read'" : "sql is 'read' or 'write'"}`)
	}
	const unscoped: Record<string, UnscopedMode> = {}
	const tables = ownField(declared, 'unscoped')
	if (tables !== undefined && !isPlainObject(tables)) {
		problems.push(`${where}: unscoped is not an object of tables`)
	}
	for (const [table, mode] of Object.entries(isPlainObject(tables) ? tables : {})) {
		if (table.startsWith('fabrika_') || !Object.hasOwn(artifact.tables, table)) {
			problems.push(`${where}: unscoped declares '${table}', which is not a table of src/db/tables.ts`)
		} else if (mode === 'read' || (mode === 'write' && !reads)) {
			unscoped[table] = mode
		} else {
			problems.push(
				`${where}: unscoped declares '${table}' as ${JSON.stringify(mode)}; ${
					reads ? "a query declares only 'read'" : "the modes are 'read' and 'write'"
				}`,
			)
		}
	}
	const connect = ownField(declared, 'connect')
	const connectors = Array.isArray(connect) ? connect.filter((name): name is string => typeof name === 'string') : []
	if (connect !== undefined && (!Array.isArray(connect) || connectors.length !== connect.length)) {
		problems.push(`${where}: connect is not a list of connector names`)
	}
	for (const name of connectors) {
		if (!Object.hasOwn(artifact.imports, name)) {
			problems.push(`${where}: connect names '${name}', which the kit does not import`)
		}
	}
	const issues = ownField(declared, 'issues')
	if (issues !== undefined && typeof issues !== 'string') {
		problems.push(`${where}: issues is not the name of a link mount`)
	}
	const mailerField = ownField(declared, 'mailer')
	const mailer = JOB_MAILERS.find((transport) => transport === mailerField) ?? null
	if (mailerField !== undefined && mailer === null) {
		problems.push(`${where}: mailer is not 'installation' or 'own'`)
	}
	const memberChanges = ownField(declared, 'memberChanges')
	if (memberChanges !== undefined && memberChanges !== true) {
		problems.push(`${where}: memberChanges is not true`)
	}
	const kicksField = ownField(declared, 'kicks')
	const kicks = Array.isArray(kicksField) ? kicksField.filter((name): name is string => typeof name === 'string') : []
	if (kicksField !== undefined && (!Array.isArray(kicksField) || kicks.length !== kicksField.length)) {
		problems.push(`${where}: kicks is not a list of job names`)
	}
	const binds = ownField(declared, 'binds')
	if (binds !== undefined && typeof binds !== 'string') {
		problems.push(`${where}: binds is not the name of a webhook`)
	}
	const signsField = ownField(declared, 'signs')
	const signs = Array.isArray(signsField) ? signsField.filter((purpose): purpose is string => typeof purpose === 'string') : []
	if (signsField !== undefined && (!Array.isArray(signsField) || signs.length !== signsField.length)) {
		problems.push(`${where}: signs is not a list of token purposes`)
	}
	const egressField = ownField(declared, 'egress')
	const origins = Array.isArray(egressField) ? egressField.filter((origin): origin is string => typeof origin === 'string') : []
	if (egressField !== undefined && egressField !== PUBLIC_EGRESS && (!Array.isArray(egressField) || origins.length !== egressField.length)) {
		problems.push(`${where}: egress is not a list of origins or '${PUBLIC_EGRESS}'`)
	}
	const egress: DeclaredEgress = egressField === PUBLIC_EGRESS ? PUBLIC_EGRESS : Object.freeze([...new Set(origins)].sort())
	const servicesField = ownField(declared, 'services')
	const services = Array.isArray(servicesField) ? servicesField.filter((name): name is string => typeof name === 'string') : []
	if (servicesField !== undefined && (!Array.isArray(servicesField) || services.length !== servicesField.length)) {
		problems.push(`${where}: services is not a list of service names`)
	}
	const signsOutField = ownField(declared, 'signsOut')
	const signsOut = SIGN_OUT_REACHES.find((reach) => reach === signsOutField) ?? null
	if (signsOutField !== undefined && signsOut === null) {
		problems.push(`${where}: signsOut is not one of ${SIGN_OUT_REACHES.join(', ')}`)
	}
	return Object.freeze({
		sql: sql === 'read' || sql === 'write' ? sql : null,
		unscoped: Object.freeze(unscoped),
		connect: Object.freeze(connectors),
		issues: typeof issues === 'string' ? issues : null,
		mailer,
		memberChanges: memberChanges === true,
		kicks: Object.freeze([...new Set(kicks)].sort()),
		binds: typeof binds === 'string' ? binds : null,
		signs: Object.freeze([...new Set(signs)].sort()),
		egress,
		clientCertificates: parseClientCertificates(where, ownField(declared, 'clientCertificates'), problems),
		services: Object.freeze([...new Set(services)].sort()),
		signsOut,
	})
}

/** A leaf's `clientCertificates`, which `approvedDeclaration` then compares with the approved one. */
function parseClientCertificates(where: string, field: unknown, problems: string[]): Readonly<Record<string, ClientCertificateVariables>> {
	if (field === undefined) {
		return Object.freeze({})
	}
	const certificates: Record<string, ClientCertificateVariables> = {}
	for (const [origin, variables] of Object.entries(isPlainObject(field) ? field : {})) {
		const named = isPlainObject(variables) ? variables : {}
		const value = (name: string): unknown => ownField(named, name)
		const [cert, key, passphrase, ca] = CLIENT_CERTIFICATE_FIELDS.map(value)
		const known = Object.keys(named).every((name) => CLIENT_CERTIFICATE_FIELDS.some((known) => known === name))
		if (
			!known || typeof cert !== 'string' || typeof key !== 'string' || (passphrase !== undefined && typeof passphrase !== 'string')
			|| (ca !== undefined && typeof ca !== 'string')
		) {
			problems.push(`${where}: clientCertificates '${origin}' is not { cert, key, passphrase?, ca } of application variable names`)
			continue
		}
		certificates[origin] = Object.freeze({
			cert,
			key,
			...(typeof passphrase === 'string' ? { passphrase } : {}),
			...(typeof ca === 'string' ? { ca } : {}),
		})
	}
	if (!isPlainObject(field)) {
		problems.push(`${where}: clientCertificates is not an object of origins`)
	}
	return Object.freeze(certificates)
}

/**
 * The declaration a site runs with: the one the approved contract holds (`ContractArtifact.declared`, which the
 * contract's digest covers), by the site's endpoint id or `job:<name>`. A leaf whose own `declared` says otherwise is
 * refused, so a declaration only the handler tree carries never widens a site past what was approved.
 */
export function approvedDeclaration(
	where: string,
	site: string,
	leaf: unknown,
	kind: DataKind,
	artifact: ContractArtifact,
	problems: string[],
): SiteDeclaration {
	const before = problems.length
	const declared = parseDeclaration(where, leaf, kind, artifact, problems)
	const approved = approvedReach(site, artifact)
	// A leaf the parse refused is reported once, for what is wrong in it.
	if (problems.length === before && describeDeclaration(declared) !== describeDeclaration(approved)) {
		problems.push(
			`${where}: its handler declares ${describeDeclaration(declared)}, but the approved contract declares ${
				describeDeclaration(approved)
			}; declare the site's reach beside its declaration in the shell, which the contract's digest covers`,
		)
	}
	return approved
}

/** What the approved artifact declares for `site` (an endpoint id or `job:<name>`); nothing when it holds none. */
export function approvedReach(site: string, artifact: ContractArtifact): SiteDeclaration {
	const reach = artifact.declared === undefined || !Object.hasOwn(artifact.declared, site) ? undefined : artifact.declared[site]
	return reach === undefined
		? NO_DECLARATION
		: Object.freeze({
			sql: reach.sql,
			unscoped: Object.freeze({ ...reach.unscoped }),
			connect: Object.freeze([...reach.connect]),
			issues: reach.issues,
			mailer: reach.mailer ?? null,
			memberChanges: reach.memberChanges === true,
			kicks: Object.freeze([...(reach.kicks ?? [])]),
			binds: reach.binds ?? null,
			signs: Object.freeze([...(reach.signs ?? [])]),
			egress: reach.egress === PUBLIC_EGRESS ? PUBLIC_EGRESS : Object.freeze([...(reach.egress ?? [])]),
			clientCertificates: Object.freeze(
				Object.fromEntries(Object.entries(reach.clientCertificates ?? {}).map(([origin, variables]) => [origin, Object.freeze({ ...variables })])),
			),
			services: Object.freeze([...(reach.services ?? [])]),
			signsOut: reach.signsOut ?? null,
		})
}

/**
 * A declaration as one comparable line: its fields in a fixed order, its tables and connectors sorted; each optional
 * field only when declared.
 */
function describeDeclaration(declaration: SiteDeclaration): string {
	const unscoped = Object.entries(declaration.unscoped).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
	return JSON.stringify({
		sql: declaration.sql,
		unscoped,
		connect: [...declaration.connect].sort(),
		issues: declaration.issues,
		...(declaration.mailer === null ? {} : { mailer: declaration.mailer }),
		...(declaration.memberChanges ? { memberChanges: true } : {}),
		...(declaration.kicks.length === 0 ? {} : { kicks: declaration.kicks }),
		...(declaration.binds === null ? {} : { binds: declaration.binds }),
		...(declaration.signs.length === 0 ? {} : { signs: declaration.signs }),
		...(declaration.egress !== PUBLIC_EGRESS && declaration.egress.length === 0 ? {} : { egress: declaration.egress }),
		...(Object.keys(declaration.clientCertificates).length === 0
			? {}
			: {
				clientCertificates: Object.entries(declaration.clientCertificates)
					.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
					.map(([origin, variables]) => [origin, CLIENT_CERTIFICATE_FIELDS.map((field) => variables[field] ?? null)]),
			}),
		...(declaration.services.length === 0 ? {} : { services: declaration.services }),
		...(declaration.signsOut === null ? {} : { signsOut: declaration.signsOut }),
	})
}

/**
 * Refuses a handle used outside the work it was made for: another request, another `boot`, an ended one. `handle` names
 * it in the refusal: a `ctx.db` handle, or `ctx.sql`.
 */
export function boundTo(frame: RequestFrame, ended: () => boolean, handle = 'a ctx.db handle'): () => void {
	return () => {
		if (frame.ended || ended()) {
			throw new CapabilityRefusedError('ended', `${handle} of ${frame.id} was used after its invocation ended; never keep a handle past its handler`)
		}
		if (!isActiveRequest(frame)) {
			throw new CapabilityRefusedError('foreign_work', `${handle} of ${frame.id} was used from other work; never share a handle`)
		}
	}
}

/** One invocation's transaction, and the data handles of its site. */
export class Invocation {
	readonly #frame: RequestFrame
	readonly #transaction: InvocationTransaction
	readonly #data: DataAccess
	readonly #live: LiveSite | null

	/** `live` hears of what the transaction changed, right before the commit; `null` for one that writes no table of the application. */
	constructor(frame: RequestFrame, data: DataAccess, readOnly: boolean, live: LiveSite | null) {
		this.#frame = frame
		this.#data = data
		this.#live = readOnly ? null : live
		this.#transaction = data.invocation(readOnly)
	}

	/**
	 * The handles of the site, all of them running in this invocation's transaction. A public procedure's (`reach` its
	 * carried texts) insert and read under its actions only, and update or remove only a row a verified token names.
	 */
	handles(
		kind: DataKind,
		declaration: SiteDeclaration,
		principal: string,
		reach: PublicReach | 'declared' = 'declared',
		files?: FileBinding,
		reads?: ReadLog,
	): DataHandles {
		const transaction = this.#transaction
		const site: DataSite = {
			kind,
			unscoped: declaration.unscoped,
			principal,
			check: boundTo(this.#frame, () => transaction.ended),
			session: () => transaction.session(),
			...(reach === 'declared' ? {} : { public: true, carried: reach.carried }),
			...(files === undefined ? {} : { files }),
			...(reads === undefined ? {} : { reads }),
		}
		return this.#data.handles(site)
	}

	/** `ctx.sql` of a site that declares it: its statements run in this invocation's transaction, like every handle's. */
	sql(mode: SqlMode, reads?: ReadLog): SqlTag {
		const transaction = this.#transaction
		return this.#data.sql({
			mode,
			check: boundTo(this.#frame, () => transaction.ended, 'ctx.sql'),
			session: () => transaction.session(),
			fail: () => transaction.fail(),
			...(reads === undefined ? {} : { reads }),
		})
	}

	/** The check of `ctx.files`: bound to this invocation's transaction, like every handle. */
	fileCheck(): () => void {
		const transaction = this.#transaction
		return boundTo(this.#frame, () => transaction.ended, 'ctx.files')
	}

	/** Where the framework writes for this site (a webhook binding): this invocation's transaction, bound like every handle. */
	frameworkSite(handle: string): { readonly check: () => void; readonly session: () => Promise<Session> } {
		const transaction = this.#transaction
		return { check: boundTo(this.#frame, () => transaction.ended, handle), session: () => transaction.session() }
	}

	/** Runs a read of the framework's own while the handler may be running: `InvocationTransaction.read`. */
	read<T>(work: (using: Session | undefined) => Promise<T>): Promise<T> {
		return this.#transaction.read(work)
	}

	/**
	 * Runs `work`, from the handler to `commit`, in this invocation's transaction. On SQLite it encloses `work`, and a
	 * hold past `@fabrika/db`'s report threshold reaches `held`, logged under `site`.
	 */
	enclose<T>(work: () => Promise<T>, site: string, held: (heldMs: number) => void): Promise<T> {
		return this.#transaction.enclose(work, { site, held })
	}

	/**
	 * Commits; a request the caller abandoned meanwhile rolls back instead, and so does one past `deadlineAt` (a
	 * `performance.now()` time), whose abort timer synchronous work may have kept from firing.
	 */
	async commit(signal: AbortSignal | null, deadlineAt?: number): Promise<void> {
		const inTime = async (): Promise<void> => {
			if (signal?.aborted !== true && (deadlineAt === undefined || performance.now() < deadlineAt)) return
			await this.#transaction.rollback()
			throw new ServerFault(
				'request_cancelled',
				`request ${this.#frame.id} was cancelled or outlived its budget before its transaction committed; nothing it wrote is kept`,
			)
		}
		await inTime()
		if (this.#live !== null && !this.#transaction.ended && (this.#transaction.opened || this.#live.closes())) {
			await this.#live.beforeCommit(await this.#transaction.session())
			await inTime()
		}
		await this.#transaction.commit()
	}

	rollback(): Promise<void> {
		return this.#transaction.rollback()
	}
}

/** What a request's access form handed the handler, by `ctx` name. */
export interface AccessCapabilities {
	readonly target?: unknown
	readonly within?: unknown
	readonly created?: unknown
	/** An `app` endpoint's capability, `ctx.app`. */
	readonly app?: unknown
}

/**
 * `ctx.db` of an endpoint, by its access form: the API matrix of `docs/reference/application-runtime.md`. An endpoint of
 * several capabilities binds each, as a job binds what it minted: `ctx.db.on(ref)`, `.in(ref)`, `.over(within)`.
 */
export function endpointData(
	handles: DataHandles,
	form: 'on' | 'in' | 'over' | 'creates' | 'app' | 'member' | 'capabilities',
	access: AccessCapabilities,
): object {
	const shared = { reference: handles.reference, ...(handles.unscoped === undefined ? {} : { unscoped: handles.unscoped }) }
	switch (form) {
		case 'capabilities':
			return Object.freeze({
				on: (ref: unknown) => handles.target(ref, 'on'),
				in: (ref: unknown) => handles.target(ref, 'in'),
				over: (within: unknown) => handles.within(within),
				...shared,
			})
		case 'on':
			return Object.freeze({ target: handles.target(access.target, 'on'), app: handles.app(access.target), ...shared })
		case 'in':
			return Object.freeze({ target: handles.target(access.target, 'in'), app: handles.app(access.target), ...shared })
		case 'creates':
			return Object.freeze({ created: handles.target(access.created, 'in'), ...shared })
		case 'over':
			return Object.freeze({ within: handles.within(access.within), app: handles.app(access.within), ...shared })
		case 'app':
			return Object.freeze({ app: handles.app(access.app), ...shared })
		case 'member':
			return Object.freeze(shared)
	}
}

/** `ctx.db` of a job or a webhook: each capability it minted or received binds the same handles an endpoint gets. */
export function siteData(handles: DataHandles, app: (action: string) => object): object {
	return Object.freeze({
		on: (ref: unknown) => handles.target(ref, 'on'),
		in: (ref: unknown) => handles.target(ref, 'in'),
		over: (within: unknown) => handles.within(within),
		app,
		reference: handles.reference,
		...(handles.unscoped === undefined ? {} : { unscoped: handles.unscoped }),
	})
}

/**
 * `ctx.app` and `ctx.db.app` of a webhook bound to a dimension. The types already refuse them; at run time they exist
 * only to refuse by name.
 */
export function boundWebhookApp(webhook: string): (action: string) => never {
	return () => {
		throw new CapabilityRefusedError(
			'undeclared_action',
			`webhook '${webhook}' is bound to a dimension and acts on its bound value: use ctx.refs and ctx.db.on(ref)`,
		)
	}
}

/**
 * The handles of a job attempt, outside its fenced transaction (`'job'`, each read on its own) or inside it. `tickMs`,
 * the job's schedule period, is a queue claim's first backoff; `holds`, the actions the job holds, decide which file
 * references of a claimed row it may open.
 */
export function jobHandles(
	frame: RequestFrame,
	data: DataAccess,
	declaration: SiteDeclaration,
	principal: string,
	kind: 'job' | 'mutation',
	session: () => Promise<Session>,
	ended: () => boolean,
	tickMs?: number,
	files?: FileBinding,
	holds?: readonly string[],
	fenced?: DataSite['fenced'],
): DataHandles {
	return data.handles({
		kind,
		unscoped: declaration.unscoped,
		principal,
		check: boundTo(frame, ended),
		session,
		...(tickMs === undefined ? {} : { tickMs }),
		...(files === undefined ? {} : { files }),
		...(holds === undefined ? {} : { holds }),
		...(fenced === undefined ? {} : { fenced }),
	})
}

/**
 * A `ctx.sql` (`tx.sql`) that may not run here. The types already refuse it; at run time it exists only to refuse by
 * name, so an untyped call reports what to change rather than a `TypeError`.
 */
function refusingSql(reason: QueryRefusal, message: string): SqlTag {
	const refuse = (): never => {
		throw new QueryRefusedError(reason, message)
	}
	return Object.freeze(Object.assign(() => refuse(), { scope: () => refuse() }))
}

/** `ctx.sql` (or `member`, a job's `tx.sql`) of a site that does not declare `sql`. */
export function undeclaredSql(site: string, kind: DataKind, member: 'ctx.sql' | 'tx.sql' = 'ctx.sql'): SqlTag {
	const declaration = kind === 'query' ? "sql: 'read'" : "sql: 'read' (or 'write' to write)"
	return refusingSql('undeclared_reach', `${site} does not declare sql, so it has no ${member}; add ${declaration} to it`)
}

/** `ctx.sql` of a job that declares `sql`, outside `ctx.transaction`: its statements run only in the attempt's fence. */
export function jobSqlOutsideTransaction(job: string): SqlTag {
	return refusingSql('sql_outside_transaction', `${job} runs ctx.sql inside ctx.transaction((tx) => …), as tx.sql`)
}

/** `tx.sql` of a job site that declares it: its statements run in the attempt's fenced transaction. */
export function jobSql(frame: RequestFrame, data: DataAccess, mode: SqlMode, session: Session, ended: () => boolean): SqlTag {
	return data.sql({ mode, check: boundTo(frame, ended, 'tx.sql'), session: async () => session, fail: () => session.fail() })
}

/** The kicks of one invocation, as `ctx.kick` recorded them. */
export interface KickRecorder {
	readonly kick: (job: string, options?: unknown) => void
	/** The jobs kicked without `at`, each once: what the dispatcher starts after the commit. */
	readonly kicked: () => readonly string[]
	/** Whether the invocation kicked anything, now or for later. */
	readonly recorded: () => boolean
	/**
	 * Every kick's wake, one per job and due second (`kick:<job>:<due second>`); a kick without `at` is due at `now`. The
	 * site writes them in its transaction, so a rollback leaves none.
	 */
	readonly wakes: (now: Date) => readonly NewWake[]
}

/** A kick's due time: `undefined` for one without options; anything but `{ at: <valid Date> }` is refused. */
function kickAt(site: string, options: unknown): Date | undefined {
	if (options === undefined) {
		return undefined
	}
	const keys = isPlainObject(options) ? Object.keys(options) : null
	const at: unknown = isPlainObject(options) ? ownField(options, 'at') : undefined
	if (keys === null || keys.length !== 1 || keys[0] !== 'at' || !(at instanceof Date) || Number.isNaN(at.getTime())) {
		throw new QueryRefusedError('invalid_argument', `${site}: ctx.kick takes a job and optionally { at: <Date> }; a kick carries nothing else`)
	}
	return new Date(at.getTime())
}

/** A kick's wake key: one pending wake per job and due second. */
export const kickKey = (job: string, due: Date): string => `kick:${job}:${Math.floor(due.getTime() / 1_000)}`

/**
 * `ctx.kick` of one invocation: it names only a declared job, and records it; the site writes each kick's wake in its
 * transaction, and the dispatcher starts each job kicked without `at` once, after the commit, and nothing on a rollback.
 */
export function kickRecorder(site: string, declared: readonly string[]): KickRecorder {
	const kicks: { readonly job: string; readonly at: Date | undefined }[] = []
	return {
		kick: (job: string, options?: unknown) => {
			if (!declared.includes(job)) {
				throw new CapabilityRefusedError('undeclared_kick', `${site} does not declare kicks: ['${String(job)}']`)
			}
			kicks.push({ job, at: kickAt(site, options) })
		},
		kicked: () => [...new Set(kicks.filter((kick) => kick.at === undefined).map((kick) => kick.job))],
		recorded: () => kicks.length > 0,
		wakes: (now: Date) => {
			const wakes = new Map<string, NewWake>()
			for (const { job, at } of kicks) {
				const dueAt = at ?? now
				const dedupe = kickKey(job, dueAt)
				const kept = wakes.get(dedupe)
				if (kept === undefined || dueAt < kept.dueAt) {
					wakes.set(dedupe, { job, reason: 'kick', dueAt, dedupe })
				}
			}
			return [...wakes.values()]
		},
	}
}
