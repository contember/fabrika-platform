// `buildArtifact`: a described contract and its table policies → the normalized `ContractArtifact`. Every check
// the types cannot make, every default and every generated endpoint is here, once.

import {
	type AccessForm,
	type AdmissionRate,
	assertNoAmbiguity,
	type AttachmentFormat,
	type BodyAdmission,
	BUILTIN_ROLE_KEYS,
	type Caller,
	canonicalizeArtifact,
	type CapabilityAccessForm,
	type CapabilityRequirement,
	type ChallengeProvider,
	CLIENT_CERTIFICATE_FIELDS,
	clientCertificateProblem,
	type ClientCertificateVariables,
	compileEndpointTable,
	CONTRACT_FORMAT,
	type ContractArtifact,
	type CspExtensions,
	type CspFeature,
	type CspSource,
	type DeclaredEgress,
	type DeclaredReach,
	DIMENSION_NAME,
	type DimensionArtifact,
	dimensionValuesProblem,
	directoryReach,
	displayNameProblem,
	type EndpointCache,
	type EndpointDirectory,
	type EndpointRequirement,
	type EndpointRow,
	type EndpointSource,
	type ExportArtifact,
	type FileKindArtifact,
	fileKindsIn,
	type FileShape,
	FORM_URLENCODED_TYPE,
	type ImportArtifact,
	isLocale,
	isMessageKind,
	isOwnWorkloadName,
	isRelayPath,
	isSchemaOutput,
	JOB_MAILERS,
	JOB_SITE_PREFIX,
	type JobArtifact,
	type JobMailer,
	LIVE_PREFIX,
	type Locale,
	LOCALES,
	type MailTemplate,
	mailTemplateProblems,
	type MailTemplates,
	MAX_ANY_OF,
	MAX_CACHE_AGE_SECONDS,
	MAX_PUBLIC_WORKLOAD_NAME_LENGTH,
	MAX_SERVICES,
	type McpToolArtifact,
	MESSAGE_KINDS,
	type MessageKind,
	type MountArtifact,
	type OutputShape,
	parseEgressEntry,
	planEndpoint,
	PLATFORM_PATH_PREFIX,
	type ProcedureArtifact,
	type ProcedureChallenge,
	PUBLIC_EGRESS,
	READ_ANY,
	RELAY_CONTENT_TYPE,
	RELAY_ISSUER_ALGORITHMS,
	RELAY_METHODS,
	type RelayIssuerAlgorithm,
	type RelayIssuerArtifact,
	relayIssuerUrlProblem,
	type RelayMethod,
	relaySite,
	type RelayStepArtifact,
	type RoleArtifact,
	type RoomArtifact,
	type SchemaShape,
	type ScopeBinding,
	type ServiceArtifact,
	serviceProblem,
	SIGN_OUT_REACHES,
	type SignOutReach,
	tableActions,
	type TablePolicyArtifact,
	type TerminalArtifact,
	terminalIdentifyProblem,
	type TokenPurposeArtifact,
	valueSourceProblem,
	type WebhookScheme,
} from '@fabrika/auth-core'
import { inlineFileTypes, isPolicyOrigin, MAX_CSP_ORIGINS, WORKER_BLOB_SOURCE } from '@fabrika/proxy-core/headers'
import { z } from 'zod/v4'
import { isSecretVariableName } from '../jobs/scrub'
import { CONTRACT_APP_ID_PATTERN as APP_ID } from './app-id'
import { contractArtifactSchema, relayNesting, RESERVED_FILE_KIND_PREFIX } from './artifact-schema'
import { consentActionProblems } from './consent-actions'
import {
	type AccessDeclaration,
	type Builder,
	BUILDER_FIELDS,
	type CapabilityDeclaration,
	type ContractDeclaration,
	type CronDeclaration,
	type CspDeclaration,
	DECLARED_FIELDS,
	type ExportDeclaration,
	type FileKindDeclaration,
	type ImportDeclaration,
	isProcedure,
	type LinkAccessDeclaration,
	type LinkMountDeclaration,
	type MountDeclaration,
	type ProcedureDeclaration,
	type ProcedureTreeDeclaration,
	type RelayMountDeclaration,
	type RelayStepDeclaration,
	type RoleDeclaration,
	type SpaAccessDeclaration,
} from './declaration'
import {
	ALTCHA_LIMITS,
	altchaSolvable,
	altchaWorstSolveMs,
	ATTACHMENT_LIMITS,
	CHALLENGE_ACTION,
	CHALLENGE_FIELD,
	CHALLENGE_ISSUE_RATE,
	CHALLENGE_ORIGINS,
	CHALLENGE_PREFIX,
	challengeAction,
	challengeIssueBucket,
	challengePath,
	challengeRowId,
	CONNECT_LIMITS,
	CONNECT_PREFIX,
	CONTRACT_DEFAULTS,
	declaredChallengeAction,
	exportBase,
	FILE_LIMITS,
	FORM_MULTIPART_TYPE,
	JOB_LIMITS,
	joinPath,
	JSON_ADMISSION,
	LINK_API_SEGMENT,
	liveRows,
	PROCEDURE_LIMITS,
	procedurePath,
	PUBLIC_MUTATION_RATE,
	PUSH_INBOX_LIMITS,
	PUSH_INBOX_PATH,
	PUSH_INBOX_ROW_ID,
	PUSH_PREFIX,
	PUSH_SUBSCRIPTION_LIMITS,
	PUSH_SUBSCRIPTION_PATH,
	PUSH_SUBSCRIPTION_ROW_ID,
	PUSH_WORKER_PATH,
	PUSH_WORKER_ROW_ID,
	RELAY_ISSUER_LIMITS,
	RELAY_LIMITS,
	RELAY_STEP_NAME,
	showsPeople,
	spaMountFiles,
	spaPrefixRowId,
	WEBHOOK_BINDING_PARAMETER,
	WEBHOOK_LIMITS,
} from './defaults'
import { mcpSizeProblem, mcpToolProblems } from './mcp-tools'
import { ContractError, Problems } from './problems'
import { relationActionProblems } from './relation-actions'
import { ONLINE_ALLOWED, ROOM_ALLOWED, roomProblems } from './rooms'
import { signOutProblems, SIGNS_OUT_ALLOWED } from './sign-outs'
import { TOKEN_MAX_DAYS } from './token'
import { hmacSchemeSchema, WEBHOOK_SCHEME_ALLOWED, webhookSchemeSchema } from './webhook-scheme'

const NAME = /^[A-Za-z][A-Za-z0-9_]*$/
const ACTION = /^[A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z][A-Za-z0-9_-]*)+$/
/** Literal segments of unreserved URL characters, none starting with `.`: canonical without any decoding. */
const LITERAL_PATH = /^(?:\/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)+$/
const MIME_TYPE = /^[a-z]+\/[a-z0-9][a-z0-9.+-]*$/
const CRON_FIELD = /^[0-9*/,-]+$/
const DIGEST = /^sha256:[0-9a-f]+$/
/** A fixed name a header carries as it is: no path, no quoting, no extension but the format's. */
const ATTACHMENT_FILENAMES: Readonly<Record<AttachmentFormat, RegExp>> = {
	csv: /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.csv$/,
	xlsx: /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.xlsx$/,
}
/** The `boundTo` value for the whole application; no dimension may take the name. */
const APP_SCOPE = 'app'
const AUDIENCE = 'any consumer user'
const IMPORT_FIELDS = ['app', 'export', 'version', 'digest', 'procedures', 'usedBy', 'timeoutMs']
const TURNSTILE_CHALLENGE_FIELDS = ['provider', 'secret', 'siteKey', 'action']
const ALTCHA_CHALLENGE_FIELDS = ['provider', 'secret', 'action', 'cost', 'maxAgeMs']
/** Tables the framework keeps in the application's schema; no site reaches them unscoped. */
const FRAMEWORK_TABLE_PREFIX = 'fabrika_'
/** The most origins one site calls: a site that reaches more is an integration hub, which a connector import serves. */
const MAX_EGRESS_ORIGINS = 16
const DECLARED_ALLOWED =
	"sql: 'read' | 'write', unscoped: { <table>: 'read' | 'write' }, connect: ['<import>'], issues: '<link mount>', mailer: 'installation' | 'own', kicks: ['<cron job>'], binds: '<webhook>', signs: ['<token purpose>'], egress: ['https://<host>' | 'https://*.<domain>'] | 'public' (a cron job), clientCertificates: { 'https://<host>': { cert: '<VARIABLE>', key: '<VARIABLE>', passphrase?: '<VARIABLE>', ca?: '<VARIABLE>' } }, services: ['<service>'], signsOut: 'self' | 'members' (a mutation with session: 'live') | 'finish' (a cron job)"
/** What a procedure may declare as `session`, and where (ADR-0104). */
const SESSION_ALLOWED = "(allowed: session: 'live', on a procedure of a group only people call: app.group({ callers: ['human'] }, …))"
const CSP_FIELDS = ['connectSrc', 'imgSrc', 'frameAncestors', 'scriptSrc', 'frameSrc', 'styleSrc', 'fontSrc', 'camera', 'wasm']
/** An environment variable an application reads; a challenge names its secret by one. */
const APPLICATION_VARIABLE = /^[A-Z][A-Z0-9_]*$/
/** Turnstile's `action`: the procedure's endpoint id, which the verification expects back. */

/** Validates a described contract against its table policies and normalizes it; throws `ContractError` with every problem. */
export function buildArtifact(contract: ContractDeclaration<SchemaShape>, tables: Readonly<Record<string, TablePolicyArtifact>>): ContractArtifact {
	const problems = new Problems()
	const artifact = canonicalizeArtifact(new ArtifactBuilder(contract, tables, problems).build())
	problems.throwIfAny()
	// A check missing above must surface here, not in the proxy or Control that reads the artifact later.
	const parsed = contractArtifactSchema.safeParse(JSON.parse(JSON.stringify(artifact)))
	if (!parsed.success) {
		throw new ContractError(parsed.error.issues.map((issue) => `artifact ${issue.path.map(String).join('.')}: ${issue.message}`))
	}
	return parsed.data
}

class ArtifactBuilder {
	readonly #contract: ContractDeclaration<SchemaShape>
	readonly #tables: Readonly<Record<string, TablePolicyArtifact>>
	readonly #problems: Problems
	readonly #endpoints: EndpointRow[] = []
	readonly #reservedPrefixes: string[] = []
	readonly #declared: Record<string, DeclaredReach> = {}
	/** Each procedure of the staged kit's rules, by endpoint id. */
	readonly #procedureRules: Record<string, ProcedureArtifact> = {}
	/** The procedures declared as MCP tools (ADR-0109), by endpoint id. */
	readonly #mcpTools: Record<string, McpToolArtifact> = {}
	/** Whether any site is the staged kit's, whose reach is only what it declares; `defineContract`'s sites are not. */
	#kit = false
	/** The endpoints that declare `connect`, by the import they name. */
	readonly #connected = new Map<string, string[]>()
	/** The procedures that declare a challenge: their provider's fixed origins join the CSP, and their secret stays private. */
	readonly #challenges: { readonly site: string; readonly provider: ChallengeProvider; readonly secret: string; readonly action: string }[] = []
	/** The public procedures served at a path of their own (`http.path`), checked against every mount once all are read. */
	readonly #ownPaths: { readonly where: string; readonly path: string }[] = []
	/** Each variable a browser config serves, and where the contract names it. */
	readonly #publicVariables: { readonly where: string; readonly field: string; readonly name: string }[] = []
	/** The file kinds the contract declares, by name: read before the mounts, whose file fields and outputs name them. */
	#fileKinds: Record<string, FileKindArtifact> = {}
	/** The private services the contract declares, by name (ADR-0097): read before the mounts, whose sites name them. */
	#services: Record<string, ServiceArtifact> = {}
	/** The sites that name each service in `services`. */
	readonly #calling = new Map<string, string[]>()

	constructor(
		contract: ContractDeclaration<SchemaShape>,
		tables: Readonly<Record<string, TablePolicyArtifact>>,
		problems: Problems,
	) {
		this.#contract = contract
		this.#tables = tables
		this.#problems = problems
	}

	build(): ContractArtifact {
		const contract = this.#contract
		if (!APP_ID.test(contract.app)) {
			this.#problem('app', `'${contract.app}' is not an application id (allowed: ${APP_ID.source})`)
		}
		const actions = this.#actions()
		const relationActions = [...new Set(contract.relationActions ?? [])].sort()
		const consentActions = [...new Set(contract.consentActions ?? [])].sort()
		const dimensions = this.#dimensions()
		const relations = this.#relations()
		const roles = this.#roles()
		const tokens = this.#tokens()
		this.#fileKinds = this.#readFileKinds()
		this.#services = this.#readServices()
		const mounts: Record<string, MountArtifact> = {}
		for (const [name, mount] of Object.entries(contract.mounts)) {
			if (this.#name(`mount '${name}'`, name)) {
				const artifact = this.#mount(name, mount)
				if (artifact !== null) {
					mounts[name] = artifact
				}
			}
		}
		this.#checkPublicVariables()
		this.#checkOwnPaths()
		this.#checkRelayPrefixes()
		this.#checkValueSources(dimensions)
		for (const row of this.#endpoints) {
			if (row.kind === 'webhook' && row.input !== null && containsFile(row.input)) {
				this.#problem(`mount '${row.id}'`, "takes a file in its input, which only a procedure's top-level field does (file('<kind>'))")
			}
			// Only the application writes a file of an inline kind: an uploaded document could render as a page.
			for (const kind of new Set(row.input === null ? [] : fileKindsIn(row.input))) {
				if (Object.hasOwn(this.#fileKinds, kind) && this.#fileKinds[kind]?.inline === true) {
					this.#problem(
						`procedure '${row.id}'`,
						`takes a file of the inline kind '${kind}' in its input, which only the application writes: an uploaded document could render as a page (allowed: a kind without inline for an upload; ctx.files.put of a document the application renders)`,
					)
				}
			}
		}
		const jobs = this.#jobs()
		this.#checkServicesCalled()
		const exports = this.#exports()
		const imports = this.#imports()
		const csp = this.#csp(contract.csp)
		const tables = this.#checkTables()
		this.#reserve(this.#endpoints.some((row) => row.source.kind === 'export') ? CONNECT_PREFIX : null)
		// An unknown challenge path is a 404, never the root SPA's page.
		this.#reserve(this.#endpoints.some((row) => row.source.kind === 'challenge') ? CHALLENGE_PREFIX : null)
		this.#checkKickCycles()
		const directories = this.#directories(dimensions)
		const locale = this.#locale()
		const displayName = this.#displayName()
		const mail = this.#mail()
		const people = this.#people()
		const terminal = this.#terminal()
		const notifications = this.#notifications()
		const present = this.#rooms()
		const realtime = this.#realtime(tables, present)
		const owned = this.#database()
		const artifact: ContractArtifact = {
			format: CONTRACT_FORMAT,
			app: contract.app,
			dimensions,
			actions,
			...(relationActions.length === 0 ? {} : { relationActions }),
			...(consentActions.length === 0 ? {} : { consentActions }),
			roles,
			...(Object.keys(relations).length === 0 ? {} : { relations }),
			mounts,
			files: {},
			...(Object.keys(this.#fileKinds).length === 0 ? {} : { fileKinds: this.#fileKinds }),
			jobs,
			exports,
			imports,
			...(Object.keys(this.#services).length === 0 ? {} : { services: this.#services }),
			csp,
			tables: realtime ? tables : untold(tables),
			endpoints: this.#endpoints,
			reservedPrefixes: this.#reservedPrefixes,
			...(this.#kit ? { declared: this.#declared } : {}),
			...(Object.keys(directories).length === 0 ? {} : { directories }),
			...(locale === null ? {} : { locale }),
			...(displayName === null ? {} : { displayName }),
			...(mail === null ? {} : { mail }),
			...people,
			...(terminal === null ? {} : { terminal }),
			...(notifications ? { notifications: true } : {}),
			...(realtime ? { realtime: true } : {}),
			...present,
			...(owned ? { database: 'owned' } : {}),
			...(Object.keys(this.#procedureRules).length === 0 ? {} : { procedures: this.#procedureRules }),
			...(Object.keys(tokens).length === 0 ? {} : { tokens }),
			...(Object.keys(this.#mcpTools).length === 0 ? {} : { mcpTools: this.#mcpTools }),
		}
		for (const { where, problem } of [...relationActionProblems(artifact), ...consentActionProblems(artifact), ...signOutProblems(artifact)]) {
			this.#problem(where, problem)
		}
		if (owned) {
			this.#checkOwnedDatabase(artifact)
		}
		try {
			assertNoAmbiguity(artifact)
		} catch (error) {
			this.#problem('endpoints', error instanceof Error ? error.message : String(error))
			return artifact
		}
		if (terminal !== null) {
			this.#checkIdentifyPage(artifact, terminal)
		}
		this.#checkMountFiles(artifact)
		const toolProblems = mcpToolProblems(artifact)
		const size = toolProblems.length === 0 ? mcpSizeProblem(artifact) : null
		for (const { where, problem } of size === null ? toolProblems : [size]) {
			this.#problem(where, problem)
		}
		return artifact
	}

	/**
	 * The framework answers an SPA mount's own files (`spaMountFiles`) only on a request the proxy selected the mount's
	 * row for. A more specific endpoint at one of their paths would take the request under its own access, and the page
	 * would link that endpoint's answer as its manifest or icon (ADR-0087), so no other endpoint may take one.
	 */
	#checkMountFiles(artifact: ContractArtifact): void {
		const table = compileEndpointTable(artifact)
		for (const [name, mount] of Object.entries(artifact.mounts)) {
			const row = mount.kind === 'spa' ? artifact.endpoints.find((endpoint) => endpoint.id === name) : undefined
			if (mount.kind !== 'spa' || row === undefined) continue
			for (const file of spaMountFiles(row.kind === 'spa')) {
				const path = joinPath(mount.prefix, file)
				const plan = planEndpoint(table, 'GET', path)
				if (plan.outcome !== 'endpoint' || plan.endpoint.id !== name) {
					const served = plan.outcome === 'endpoint' ? `'${plan.endpoint.id}' (${plan.endpoint.kind})` : 'no endpoint'
					this.#problem(
						`mount '${name}'`,
						`'${path}' is served by ${served}; the framework serves the mount's ${file} there, so no other endpoint may take it`,
					)
				}
			}
		}
	}

	/** `database: 'owned'` (ADR-0098); every other value is refused. */
	#database(): boolean {
		const declared = this.#contract.database
		if (declared === undefined) return false
		if (declared !== 'owned') {
			this.#problem('database', `${JSON.stringify(declared) ?? 'a value'} is not 'owned' (allowed: database: 'owned', or no database field)`)
			return false
		}
		return true
	}

	/**
	 * An application that owns its database (ADR-0098) declares no data layer (layer 3), which the platform would read or
	 * the framework would serve from its own tables, and its RPC mounts admit people only. Its exports stay.
	 */
	#checkOwnedDatabase(artifact: ContractArtifact): void {
		const layer: readonly (readonly [field: string, declared: boolean, what: string])[] = [
			['files', Object.keys(artifact.fileKinds ?? {}).length > 0, 'file kinds, whose files the framework keeps in its own tables'],
			['jobs', Object.keys(artifact.jobs).length > 0, 'jobs, which the framework schedules in its own tables'],
			['services', Object.keys(artifact.services ?? {}).length > 0, 'private services'],
			['tables', Object.keys(artifact.tables).length > 0, 'table policies (src/db/tables.ts is not read)'],
			['imports', Object.keys(artifact.imports).length > 0, 'imports'],
			['declared', artifact.declared !== undefined, 'sites of the staged kit: it declares its contract with defineContract'],
			['procedures', artifact.procedures !== undefined, 'procedure rules: public procedures, push notifications and rate buckets run on the framework'],
		]
		for (const [field, declared, what] of layer) {
			if (declared) this.#problem(field, `an application that owns its database (database: 'owned') declares no ${what}`)
		}
		for (const [name, mount] of Object.entries(artifact.mounts)) {
			if (mount.kind === 'link') {
				this.#problem(`mount '${name}'`, "is a link mount; an application that owns its database (database: 'owned') admits no link callers")
			} else if (mount.kind === 'rpc') {
				for (const caller of mount.callers.filter((caller) => caller !== 'human')) {
					this.#problem(
						`mount '${name}'`,
						`admits '${caller}' callers; an application that owns its database (database: 'owned') admits only 'human' callers on an RPC mount`,
					)
				}
			}
		}
	}

	/**
	 * `notifications: true` (ADR-0088) gives the contract the framework's push rows under the reserved prefix: in this
	 * release the service worker's and the subscription row, each credentialed like a member SPA (any permission of the
	 * application), so the proxy decides them like any row. The subscription row has a bucket per caller and a JSON body
	 * the framework reads itself. Reserving the prefix keeps a root SPA from answering any other path under it.
	 */
	#notifications(): boolean {
		const declared = this.#contract.notifications
		if (declared === undefined) return false
		if (declared !== true) {
			this.#problem('notifications', `${JSON.stringify(declared) ?? 'a value'} is not true (allowed: notifications: true)`)
			return false
		}
		this.#row({
			id: PUSH_WORKER_ROW_ID,
			source: { kind: 'push', name: 'worker' },
			kind: 'query',
			method: 'GET',
			path: PUSH_WORKER_PATH,
			callers: ['human'],
			requirement: { kind: 'member' },
			admission: null,
			input: null,
			output: null,
		})
		this.#row({
			id: PUSH_SUBSCRIPTION_ROW_ID,
			source: { kind: 'push', name: 'subscription' },
			kind: 'mutation',
			method: 'POST',
			path: PUSH_SUBSCRIPTION_PATH,
			callers: ['human'],
			requirement: { kind: 'member' },
			admission: { contentTypes: ['application/json'], maxBytes: PUSH_SUBSCRIPTION_LIMITS.maxBytes },
			input: null,
			output: null,
		})
		this.#procedureRules[PUSH_SUBSCRIPTION_ROW_ID] = {
			rate: { perClient: null, perCaller: PUSH_SUBSCRIPTION_LIMITS.perCaller, perEndpoint: null, bytesPerHour: null },
			challenge: null,
			timeoutMs: PROCEDURE_LIMITS.timeoutMs,
		}
		// A POST, because it records what was read; the worker's own request is same-origin.
		this.#row({
			id: PUSH_INBOX_ROW_ID,
			source: { kind: 'push', name: 'inbox' },
			kind: 'mutation',
			method: 'POST',
			path: PUSH_INBOX_PATH,
			callers: ['human'],
			requirement: { kind: 'member' },
			admission: { contentTypes: ['application/json'], maxBytes: PUSH_INBOX_LIMITS.maxBytes },
			input: null,
			output: null,
		})
		this.#procedureRules[PUSH_INBOX_ROW_ID] = {
			rate: { perClient: null, perCaller: PUSH_INBOX_LIMITS.perCaller, perEndpoint: null, bytesPerHour: null },
			challenge: null,
			timeoutMs: PROCEDURE_LIMITS.timeoutMs,
		}
		this.#reserve(PUSH_PREFIX)
		return true
	}

	/**
	 * `realtime: true` (ADR-0105) gives the contract the rows of the live connection under the reserved prefix. A page of a
	 * signed-in person opens it, about changes of the application's tables, so a contract without either declares nothing.
	 */
	#realtime(tables: ContractArtifact['tables'], present: Pick<ContractArtifact, 'rooms' | 'online'>): boolean {
		const declared = this.#contract.realtime
		if (declared === undefined) {
			if (showsPeople(present)) this.#problem('rooms', 'rooms and online live on the live connection (allowed: with realtime: true in the vocabulary)')
			return false
		}
		if (declared !== true) {
			this.#problem('realtime', `${JSON.stringify(declared) ?? 'a value'} is not true (allowed: realtime: true)`)
			return false
		}
		if (!this.#endpoints.some((row) => row.kind === 'spa') || Object.keys(tables).length === 0) {
			this.#problem(
				'realtime',
				'realtime_needs_spa: an open page learns of changes of a table, so the contract mounts an spa for signed-in people (c.spa with an access) and has tables of its own (src/db/tables.ts)',
			)
			return false
		}
		for (const row of liveRows(present)) this.#row(row)
		this.#reserve(LIVE_PREFIX)
		return true
	}

	/** `rooms` and `online` (ADR-0112), with what says nothing left out, so writing a default does not change the digest. */
	#rooms(): Pick<ContractArtifact, 'rooms' | 'online'> {
		const rooms: Record<string, RoomArtifact> = {}
		for (const [name, declared] of Object.entries(this.#contract.rooms ?? {})) {
			const where = `room '${name}'`
			if (!this.#name(where, name)) continue
			const { on, action, state, expires = {}, showToExternal = 'never', ...unknown } = declared
			const written = [on, action].every((text) => typeof text === 'string') && isRecord(expires)
				&& (showToExternal === 'never' || showToExternal === 'active')
			if (!written || Object.keys(unknown).length > 0) {
				this.#problem(where, `is not a room (allowed: ${ROOM_ALLOWED})`)
				continue
			}
			rooms[name] = {
				on,
				action,
				state,
				...(Object.keys(expires).length === 0 ? {} : { expires: { ...expires } }),
				...(showToExternal === 'active' ? { showToExternal } : {}),
			}
		}
		const online = this.#contract.online
		const action = isRecord(online) && hasExactKeys(online, ['action']) ? online['action'] : undefined
		if (online !== undefined && typeof action !== 'string') this.#problem('online', `is not who sees who is there (allowed: ${ONLINE_ALLOWED})`)
		const present = {
			...(Object.keys(rooms).length === 0 ? {} : { rooms }),
			...(typeof action === 'string' ? { online: { action } } : {}),
		}
		const { actions, dimensions } = this.#contract
		for (const [where, problem] of roomProblems({ ...present, actions, dimensions })) this.#problem(where, problem)
		return present
	}

	/** The terminal's identification page, when its path is one. */
	#terminal(): TerminalArtifact | null {
		const terminal = this.#contract.terminal
		if (terminal === undefined) return null
		const problem = terminalIdentifyProblem(terminal.identify)
		if (problem !== null) {
			this.#problem('terminal.identify', `'${terminal.identify}' ${problem}`)
			return null
		}
		return { identify: terminal.identify }
	}

	/**
	 * Nobody is signed in on the identification page, so a public SPA mount must serve it: under a credentialed one, the
	 * proxy would bounce the terminal's browser back to sign-in, which sends it to the page again.
	 */
	#checkIdentifyPage(artifact: ContractArtifact, terminal: TerminalArtifact): void {
		const plan = planEndpoint(compileEndpointTable(artifact), 'GET', terminal.identify)
		if (plan.outcome !== 'endpoint' || plan.endpoint.kind !== 'public-spa') {
			const served = plan.outcome === 'endpoint' ? `'${plan.endpoint.id}' (${plan.endpoint.kind})` : 'no endpoint'
			this.#problem('terminal.identify', `'${terminal.identify}' is served by ${served}; serve it from an spa mount with access: { public: true }`)
		}
	}

	/** Each dimension's `valuesFrom` names a procedure whose row `valueSourceProblem` admits (ADR-0085 §4). */
	#checkValueSources(dimensions: ContractArtifact['dimensions']): void {
		for (const [name, dimension] of Object.entries(dimensions)) {
			if (dimension.valuesFrom === undefined) continue
			const row = this.#endpoints.find((endpoint) => endpoint.id === dimension.valuesFrom)
			const problem = row === undefined
				? `'${dimension.valuesFrom}' is not a procedure of the contract`
				: valueSourceProblem(row, name, dimension.members?.manage ?? null)
			if (problem !== null) this.#problem(`dimension '${name}' valuesFrom`, problem)
		}
	}

	/** The member directory each endpoint reads, recorded so the approval and the digest cover the reach. */
	#directories(dimensions: ContractArtifact['dimensions']): Record<string, EndpointDirectory> {
		const directories: Record<string, EndpointDirectory> = {}
		for (const row of this.#endpoints) {
			const reach = directoryReach(dimensions, row)
			if (reach !== null) {
				directories[row.id] = reach
			}
		}
		return directories
	}

	// ── Vocabulary ──────────────────────────────────────────────────────────────────────────────

	/** The application's own people: its `members` actions, and its directory's labels. Each field only when declared. */
	#people(): Pick<ContractArtifact, 'members' | 'directory'> {
		const { members, directory } = this.#contract
		if (members !== undefined) {
			this.#knownAction('members.manage', members.manage)
			this.#knownAction('members.list', members.list)
			if (members.signOut !== undefined) this.#knownAction('members.signOut', members.signOut)
		}
		if (directory !== undefined && directory !== 'labels') {
			this.#problem('directory', `is '${String(directory)}' (allowed: 'labels')`)
		}
		if (directory !== undefined && members === undefined) {
			this.#problem('directory', 'declares a directory and no members: { manage, list } whose list it labels')
		}
		return {
			...(members === undefined
				? {}
				: { members: { manage: members.manage, list: members.list, ...(members.signOut === undefined ? {} : { signOut: members.signOut }) } }),
			...(directory === 'labels' ? { directory: 'labels' } : {}),
		}
	}

	#locale(): Locale | null {
		const locale = this.#contract.locale
		if (locale === undefined) return null
		if (isLocale(locale)) return locale
		this.#problem('locale', `'${locale}' is not a language IAM speaks (allowed: ${LOCALES.map((value) => `'${value}'`).join(', ')})`)
		return null
	}

	#displayName(): string | null {
		const displayName = this.#contract.displayName
		if (displayName === undefined) return null
		const problem = displayNameProblem(displayName)
		if (problem !== null) this.#problem('displayName', problem)
		return displayName
	}

	/** The declared e-mail templates; an empty declaration is none, so the digest stays. */
	#mail(): MailTemplates | null {
		const mail = this.#contract.mail
		if (mail === undefined) return null
		const templates: { [K in MessageKind]?: { [L in Locale]?: MailTemplate } } = {}
		for (const [kind, byLocale] of Object.entries(mail)) {
			if (!isMessageKind(kind)) {
				this.#problem(`mail '${kind}'`, `is not a message IAM sends (allowed: ${MESSAGE_KINDS.map((value) => `'${value}'`).join(', ')})`)
				continue
			}
			const declared: { [L in Locale]?: MailTemplate } = {}
			for (const [locale, template] of Object.entries(byLocale)) {
				const where = `mail.${kind}.${locale}`
				if (!isLocale(locale)) {
					this.#problem(where, `'${locale}' is not a language IAM speaks (allowed: ${LOCALES.map((value) => `'${value}'`).join(', ')})`)
					continue
				}
				for (const problem of mailTemplateProblems(kind, template)) this.#problem(where, problem)
				declared[locale] = { subject: template.subject, text: template.text, ...(template.html === undefined ? {} : { html: template.html }) }
			}
			if (Object.keys(declared).length > 0) templates[kind] = declared
		}
		return Object.keys(templates).length === 0 ? null : templates
	}

	#actions(): Record<string, string> {
		const actions: Record<string, string> = {}
		for (const [action, description] of Object.entries(this.#contract.actions)) {
			if (!ACTION.test(action)) {
				this.#problem(`action '${action}'`, `an action is exact, dot-separated words (allowed: 'notes.read'; no '*')`)
			}
			if (description.trim() === '') {
				this.#problem(`action '${action}'`, 'needs a description, which IAM shows to the people who grant it')
			}
			actions[action] = description
		}
		return actions
	}

	#dimensions(): Record<string, DimensionArtifact> {
		const dimensions: Record<string, DimensionArtifact> = {}
		const declared = this.#contract.dimensions
		for (const [name, dimension] of Object.entries(declared)) {
			const where = `dimension '${name}'`
			if (!DIMENSION_NAME.test(name) || name === APP_SCOPE) {
				this.#problem(where, `is not a dimension name (allowed: ${DIMENSION_NAME.source}, not '${APP_SCOPE}')`)
			}
			if (dimension.in !== undefined && !Object.hasOwn(declared, dimension.in)) {
				this.#problem(where, `lies in '${dimension.in}', which is not a dimension of the contract`)
			}
			if (dimension.creator !== undefined) {
				const role = this.#contract.roles[dimension.creator]
				if (role?.member?.scope !== name) {
					this.#problem(where, `its creator '${dimension.creator}' must be a membership role of '${name}' (member: { scope: '${name}', … })`)
				}
			}
			if (dimension.members !== undefined) {
				this.#knownAction(`${where} members.manage`, dimension.members.manage)
				this.#knownAction(`${where} members.list`, dimension.members.list)
			}
			if (dimension.directory !== undefined && dimension.directory !== 'labels') {
				this.#problem(where, `its directory is '${String(dimension.directory)}' (allowed: 'labels')`)
			}
			if (dimension.directory !== undefined && dimension.members === undefined) {
				this.#problem(where, 'declares a directory and no members: { manage, list } whose list it labels')
			}
			const values = dimension.values === undefined
				? undefined
				: dimension.values.map(({ value, label }) => (label === undefined ? { value } : { value, label }))
			const valuesProblem = values === undefined ? null : dimensionValuesProblem(values)
			if (valuesProblem !== null) {
				this.#problem(`${where} values`, valuesProblem)
			}
			dimensions[name] = {
				in: dimension.in ?? null,
				creator: dimension.creator ?? null,
				members: dimension.members === undefined ? null : { manage: dimension.members.manage, list: dimension.members.list },
				...(dimension.directory === 'labels' ? { directory: 'labels' } : {}),
				...(values === undefined ? {} : { values }),
				...(dimension.valuesFrom === undefined ? {} : { valuesFrom: dimension.valuesFrom }),
			}
		}
		for (const name of Object.keys(declared)) {
			const chain = [name]
			let parent = declared[name]?.in
			while (parent !== undefined && !chain.includes(parent)) {
				chain.push(parent)
				parent = declared[parent]?.in
			}
			if (parent !== undefined) {
				this.#problem(`dimension '${name}'`, `its containment is a cycle (${[...chain, parent].join(' → ')})`)
			}
		}
		return dimensions
	}

	#roles(): Record<string, RoleArtifact> {
		const roles: Record<string, RoleArtifact> = {}
		for (const [name, role] of Object.entries(this.#contract.roles)) {
			const where = `role '${name}'`
			this.#name(where, name)
			if (BUILTIN_ROLE_KEYS.includes(name)) {
				this.#problem(where, `is a role IAM defines itself for every application (reserved: ${BUILTIN_ROLE_KEYS.join(', ')}); choose another name`)
			}
			if (role.grants.length === 0 && Object.keys(role.via ?? {}).length === 0) {
				this.#problem(where, 'grants nothing (allowed: grants: [<exact actions>], or via: { <relation>: [<exact actions>] })')
			}
			this.#unique(where, 'grants', role.grants)
			for (const action of role.grants) {
				this.#knownAction(where, action)
			}
			if (role.member !== undefined) {
				const scope = role.member.scope
				if (!Object.hasOwn(this.#contract.dimensions, scope)) {
					this.#problem(where, `is a membership role of '${scope}', which is not a dimension of the contract`)
				}
				for (const assigner of role.member.assignableBy) {
					const assigning = Object.hasOwn(this.#contract.roles, assigner) ? this.#contract.roles[assigner] : undefined
					if (assigning === undefined || (assigning.member !== undefined && assigning.member.scope !== scope)) {
						this.#problem(
							where,
							`is assignable by '${assigner}', which is neither a membership role of '${scope}' nor an application-wide role (a role with no member)`,
						)
					}
				}
			}
			if (role.external !== undefined && role.external !== true) {
				this.#problem(where, `its external is ${String(role.external)} (allowed: external: true, or no external)`)
			}
			if (role.external === true && role.member === undefined) {
				this.#problem(where, 'is declared external and is not a membership role: only a role with member: { scope, … } may admit externals')
			}
			const via = this.#via(where, role)
			roles[name] = {
				grants: [...role.grants],
				member: role.member === undefined ? null : { scope: role.member.scope, assignableBy: [...role.member.assignableBy] },
				...(role.external === true ? { external: true } : {}),
				...(via === undefined ? {} : { via }),
			}
		}
		return roles
	}

	/**
	 * Each relation names a dimension of the contract, and is reached through at most one table's rows that confer it,
	 * through access views (ADR-0076), or both; never through neither.
	 */
	#relations(): Record<string, { readonly dimension: string }> {
		const relations: Record<string, { readonly dimension: string }> = {}
		for (const [name, relation] of Object.entries(this.#contract.relations ?? {})) {
			const where = `relation '${name}'`
			this.#name(where, name)
			if (!Object.hasOwn(this.#contract.dimensions, relation.dimension)) {
				this.#problem(where, `names the dimension '${relation.dimension}', which is not a dimension of the contract`)
			}
			const sources = Object.entries(this.#tables).filter(([, table]) => table.confers !== undefined && Object.hasOwn(table.confers, name))
			const viewed = Object.values(this.#tables).some((table) => table.access !== undefined && Object.hasOwn(table.access, name))
			if (sources.length > 1 || (sources.length === 0 && !viewed)) {
				this.#problem(
					where,
					`is conferred by ${sources.length} tables; exactly one table declares confers.${name}, or a table names an access view for it`,
				)
			}
			relations[name] = { dimension: relation.dimension }
		}
		for (const [table, policy] of Object.entries(this.#tables)) {
			for (const relation of Object.keys(policy.confers ?? {})) {
				if (!Object.hasOwn(relations, relation)) {
					this.#problem(`table '${table}'`, `confers '${relation}', which is not a relation of the vocabulary`)
				}
			}
			for (const relation of Object.keys(policy.access ?? {})) {
				if (!Object.hasOwn(relations, relation)) {
					this.#problem(`table '${table}'`, `names an access view for '${relation}', which is not a relation of the vocabulary`)
				}
			}
		}
		return relations
	}

	/**
	 * A role's `via`: known relations and actions, on an internal role only (ADR-0051 keeps an external principal to its
	 * membership roles' own grants), and never an action that inserts a relation's rows, so a relation never delegates
	 * itself onward. A membership role holds a relation inside the value it is held in, so the relation's dimension is
	 * the role's or lies inside it.
	 */
	#via(where: string, role: RoleDeclaration): Record<string, readonly string[]> | undefined {
		if (role.via === undefined) {
			return undefined
		}
		if (role.external === true) {
			this.#problem(where, 'holds actions via a relation and is an external role: an external principal holds no relation')
		}
		const relations = this.#contract.relations ?? {}
		const member = role.member?.scope
		for (const relation of Object.keys(role.via)) {
			const dimension = relations[relation]?.dimension
			if (member !== undefined && dimension !== undefined && !this.#lies(dimension, member)) {
				this.#problem(
					where,
					`holds actions via '${relation}', whose dimension '${dimension}' is not '${member}' and does not lie inside it: a membership role holds a relation inside the value it is held in`,
				)
			}
		}
		const assigning = new Set<string>()
		for (const policy of Object.values(this.#tables)) {
			if (policy.confers === undefined) continue
			const insert = policy.actions.insert
			for (const action of insert === null ? [] : typeof insert === 'string' ? [insert] : insert) assigning.add(action)
		}
		const via: Record<string, readonly string[]> = {}
		for (const [relation, actions] of Object.entries(role.via)) {
			if (!Object.hasOwn(relations, relation)) {
				this.#problem(where, `holds actions via '${relation}', which is not a relation of the vocabulary`)
			}
			if (actions.length === 0) {
				this.#problem(where, `holds nothing via '${relation}' (allowed: via: { ${relation}: [<exact actions>] })`)
			}
			this.#unique(where, `via.${relation}`, actions)
			for (const action of actions) {
				this.#knownAction(where, action)
				if (assigning.has(action)) {
					this.#problem(where, `holds '${action}' via '${relation}', which inserts a relation's rows: a relation never delegates itself onward`)
				}
			}
			via[relation] = [...actions]
		}
		return via
	}

	/** Whether `dimension` is `ancestor` or lies inside it, by the contract's declared containment. */
	#lies(dimension: string, ancestor: string): boolean {
		const seen: string[] = []
		let at: string | undefined = dimension
		while (at !== undefined && !seen.includes(at)) {
			if (at === ancestor) return true
			seen.push(at)
			at = this.#contract.dimensions[at]?.in
		}
		return false
	}

	// ── Mounts ──────────────────────────────────────────────────────────────────────────────────

	#mount(name: string, mount: MountDeclaration<SchemaShape>): MountArtifact | null {
		const where = `mount '${name}'`
		if (mount.kind !== 'health') {
			this.#options(where, mount.kind, mount.unknownOptions)
		}
		switch (mount.kind) {
			case 'rpc': {
				this.#prefix(where, mount.prefix)
				this.#callers(where, mount.callers)
				this.#reserve(mount.prefix)
				for (const [path, procedure] of procedures(mount.procedures)) {
					const id = `${name}.${path}`
					const callers = nonEmpty(mount.callers)
					const actions = this.#procedure({ kind: 'mount', name }, id, procedurePath(mount.prefix, path, procedure.http), callers, procedure)
					this.#declare(`procedure '${id}'`, id, procedure.declared, {
						kind: 'rpc',
						readOnly: procedure.type === 'query',
						access: procedure.access,
						actions,
					})
				}
				const compatibility = this.#compatibility(where, mount.compatibility)
				return { kind: 'rpc', prefix: mount.prefix, callers: [...mount.callers], ...(compatibility === 'backward' ? { compatibility } : {}) }
			}
			case 'link':
				return this.#link(name, mount)
			case 'spa': {
				if (mount.prefix !== '/') {
					this.#prefix(where, mount.prefix)
				}
				this.#nonEmpty(`${where} dir`, mount.dir)
				const requirement = this.#spaRequirement(where, mount.access)
				// The bare prefix (`/admin`) is the mount's too, under its access: it redirects to `/admin/`.
				const rows = mount.prefix === '/'
					? [{ id: name, path: joinPath(mount.prefix, '*') }]
					: [{ id: name, path: joinPath(mount.prefix, '*') }, { id: spaPrefixRowId(name), path: mount.prefix }]
				for (const { id, path } of rows) {
					const source = { kind: 'mount' as const, name }
					if (requirement === 'public') {
						this.#row({ id, source, kind: 'public-spa', method: 'GET', path, callers: [], requirement: null, admission: null, input: null, output: null })
					} else if (requirement !== null) {
						this.#row({ id, source, kind: 'spa', method: 'GET', path, callers: ['human'], requirement, admission: null, input: null, output: null })
					}
				}
				const publicVariables = this.#browserConfig(where, mount.browserConfig)
				return { kind: 'spa', prefix: mount.prefix, dir: mount.dir, ...(publicVariables.length === 0 ? {} : { public: publicVariables }) }
			}
			case 'health':
				this.#prefix(where, mount.path)
				this.#anonymous(name, 'health', 'GET', mount.path, null, null)
				return { kind: 'health', path: mount.path }
			case 'webhook': {
				this.#prefix(where, mount.path)
				this.#objectSchema(`${where} input`, mount.input)
				const boundTo = this.#scopeBinding(where, 'boundTo', mount.boundTo)
				this.#actionList(where, mount.actions)
				const path = joinPath(mount.path, `:${WEBHOOK_BINDING_PARAMETER}`)
				const limits = this.#limits(where, mount.limits, WEBHOOK_LIMITS, null, WEBHOOK_LIMITS.maxMaxBytes)
				const scheme = this.#webhookScheme(where, mount.scheme)
				// A verifier that compares `Authorization` with the binding's secret needs the proxy to pass it on.
				const forwards = scheme !== null && typeof scheme === 'object' && !('hmac' in scheme)
				// Slack posts slash commands and Twilio its callbacks as forms; every other provider posts JSON.
				const forms = scheme === 'slack' || scheme === 'twilio'
				this.#anonymous(
					name,
					'webhook',
					'POST',
					path,
					{ contentTypes: forms ? ['application/json', FORM_URLENCODED_TYPE] : ['application/json'], maxBytes: limits.maxBytes },
					mount.input,
					forwards ? { authorization: 'forward' } : {},
				)
				this.#declare(where, name, mount.declared, { kind: 'webhook', readOnly: false })
				return boundTo === null || scheme === null
					? null
					: { kind: 'webhook', path: mount.path, scheme, boundTo, actions: [...mount.actions], timeoutMs: limits.timeoutMs }
			}
			case 'relay':
				return this.#relay(name, mount)
			default:
				this.#problem(where, 'is not a mount (allowed: c.rpc, c.link, c.spa, c.health, app.webhook or app.relay)')
				return null
		}
	}

	/**
	 * A relay (ADR-0100): one anonymous row per method at `<prefix>/*`, any media type up to `maxBytes`, the caller's own
	 * `Authorization` forwarded; its steps; and its workload `<mount>.relay`, whose actions every step runs under.
	 */
	#relay(name: string, mount: RelayMountDeclaration<SchemaShape>): MountArtifact {
		const where = `mount '${name}'`
		const site = relaySite(name)
		if (!isOwnWorkloadName('public', site)) {
			this.#problem(
				where,
				`is a relay whose workload name '${site}' is longer than ${MAX_PUBLIC_WORKLOAD_NAME_LENGTH} characters: shorten the mount name`,
			)
		}
		if (mount.prefix === '/') {
			this.#problem(where, "is a relay at '/', which would take every request of the application: serve it below a prefix of its own ('/upstream')")
		} else if (!isRelayPath(joinPath(mount.prefix, '*'))) {
			this.#prefix(where, mount.prefix)
		} else {
			// A method the relay does not declare is refused under its prefix, never served by the root SPA.
			this.#reserve(mount.prefix)
		}
		const methods = this.#relayMethods(where, mount.methods)
		this.#actionList(where, mount.actions)
		const limits = this.#relayLimits(where, mount.limits)
		const steps = this.#relaySteps(where, mount.steps)
		const issuers = this.#relayIssuers(where, mount.issuers)
		for (const method of methods) {
			this.#row({
				id: `${name}.${method.toLowerCase()}`,
				source: { kind: 'mount', name },
				kind: 'relay',
				method,
				path: joinPath(mount.prefix, '*'),
				callers: [],
				requirement: null,
				admission: { contentTypes: [RELAY_CONTENT_TYPE], maxBytes: limits.maxBytes },
				input: null,
				output: null,
				authorization: 'forward',
			})
		}
		this.#declareRelay(where, site, mount.declared, mount.actions)
		return { kind: 'relay', prefix: mount.prefix, methods, timeoutMs: limits.timeoutMs, steps, ...(issuers === null ? {} : { issuers }) }
	}

	/**
	 * A relay's external token issuers (ADR-0100 "Issuers"), `null` when it declares none: each named as a step is, with
	 * the exact `iss`, the `https:` URL of its keys, the algorithms it signs with, the oldest `iat` it accepts and, only
	 * when declared, `keysUnavailable`, so an issuer without it keeps its digest.
	 */
	#relayIssuers(where: string, value: unknown): Record<string, RelayIssuerArtifact> | null {
		const allowed =
			"issuers: { <name>: { issuer: 'https://<issuer>', jwks: 'https://<host>/<keys>', algorithms?: ['RS256' | 'ES256'], maxAgeMs?, keysUnavailable?: 'refuse' } }"
		if (value === undefined) {
			return null
		}
		if (!isRecord(value)) {
			this.#problem(where, `issuers is not an object (allowed: ${allowed})`)
			return null
		}
		const names = Object.keys(value)
		if (names.length === 0) {
			this.#problem(where, `declares issuers and names none: remove issuers, or name one (allowed: ${allowed})`)
			return null
		}
		if (names.length > RELAY_ISSUER_LIMITS.maxIssuers) {
			this.#problem(where, `declares ${names.length} issuers, and a relay trusts at most ${RELAY_ISSUER_LIMITS.maxIssuers}`)
		}
		const issuers: Record<string, RelayIssuerArtifact> = {}
		for (const [name, declared] of Object.entries(value)) {
			const at = `${where} issuer '${name}'`
			if (!RELAY_STEP_NAME.test(name)) {
				this.#problem(at, `is not an issuer name (allowed: ${RELAY_STEP_NAME.source})`)
			}
			if (!isRecord(declared)) {
				this.#problem(at, `is not an object (allowed: ${allowed})`)
				continue
			}
			this.#keys(at, declared, ['issuer', 'jwks', 'algorithms', 'maxAgeMs', 'keysUnavailable'])
			const issuer = this.#issuerUrl(at, 'issuer', declared['issuer'])
			const jwks = this.#issuerUrl(at, 'jwks', declared['jwks'])
			const algorithms = this.#issuerAlgorithms(at, declared['algorithms'])
			const maxAgeMs = this.#bounded(at, 'maxAgeMs', declared['maxAgeMs'], RELAY_ISSUER_LIMITS.defaultMaxAgeMs, RELAY_ISSUER_LIMITS.maxMaxAgeMs, 'ms')
			const keysUnavailable = declared['keysUnavailable']
			if (keysUnavailable !== undefined && keysUnavailable !== 'refuse') {
				this.#problem(at, `keysUnavailable ${JSON.stringify(keysUnavailable)} is not a policy (allowed: keysUnavailable: 'refuse', or none)`)
			}
			if (issuer !== null && jwks !== null && algorithms !== null) {
				issuers[name] = { issuer, jwks, algorithms, maxAgeMs, ...(keysUnavailable === 'refuse' ? { keysUnavailable } : {}) }
			}
		}
		return issuers
	}

	/** An issuer's `issuer` or `jwks`: an `https:` URL (`relayIssuerUrlProblem`). */
	#issuerUrl(where: string, field: 'issuer' | 'jwks', value: unknown): string | null {
		if (typeof value !== 'string') {
			this.#problem(where, `${field} is not a string (allowed: ${field}: 'https://…')`)
			return null
		}
		const problem = relayIssuerUrlProblem(value, field)
		if (problem !== null) {
			this.#problem(where, `${field} ${JSON.stringify(value)} ${problem}`)
			return null
		}
		return value
	}

	/** An issuer's algorithms: a non-empty list of the closed set, each once; `RS256` when absent. */
	#issuerAlgorithms(where: string, value: unknown): RelayIssuerAlgorithm[] | null {
		const known = `allowed: ${RELAY_ISSUER_ALGORITHMS.map((algorithm) => `'${algorithm}'`).join(', ')}`
		if (value === undefined) {
			return [...RELAY_ISSUER_LIMITS.defaultAlgorithms]
		}
		if (!Array.isArray(value) || value.length === 0) {
			this.#problem(where, `algorithms is not a non-empty list (${known})`)
			return null
		}
		const algorithms: RelayIssuerAlgorithm[] = []
		for (const entry of value) {
			const algorithm = RELAY_ISSUER_ALGORITHMS.find((candidate) => candidate === entry)
			if (algorithm === undefined) {
				this.#problem(where, `${JSON.stringify(entry)} is not an algorithm an issuer may sign with (${known})`)
				return null
			}
			if (algorithms.includes(algorithm)) {
				this.#problem(where, `algorithms lists '${algorithm}' twice`)
				return null
			}
			algorithms.push(algorithm)
		}
		return algorithms
	}

	/** A relay's methods: at least one, each a relay method, once. */
	#relayMethods(where: string, declared: readonly string[]): RelayMethod[] {
		if (declared.length === 0) {
			this.#problem(where, `names no method (allowed: methods: ['GET', 'POST'], of ${RELAY_METHODS.join(', ')})`)
		}
		this.#unique(where, 'methods', declared)
		const methods: RelayMethod[] = []
		for (const value of declared) {
			const method = RELAY_METHODS.find((known) => known === value)
			if (method === undefined) {
				this.#problem(where, `'${value}' is not a relay method (allowed: ${RELAY_METHODS.join(', ')})`)
			} else if (!methods.includes(method)) {
				methods.push(method)
			}
		}
		return methods
	}

	/** A relay's `limits`: its body and its handler's time, each within its ceiling. */
	#relayLimits(where: string, value: unknown): { readonly maxBytes: number; readonly timeoutMs: number } {
		const defaults = { maxBytes: RELAY_LIMITS.defaultMaxBytes, timeoutMs: RELAY_LIMITS.defaultTimeoutMs }
		if (value === undefined) {
			return defaults
		}
		if (!isRecord(value)) {
			this.#problem(where, 'limits is not an object (allowed: limits: { maxBytes?, timeoutMs? })')
			return defaults
		}
		this.#keys(`${where} limits`, value, ['maxBytes', 'timeoutMs'])
		return {
			maxBytes: this.#bounded(where, 'limits.maxBytes', value['maxBytes'], defaults.maxBytes, RELAY_LIMITS.maxMaxBytes, 'bytes'),
			timeoutMs: this.#bounded(where, 'limits.timeoutMs', value['timeoutMs'], defaults.timeoutMs, RELAY_LIMITS.maxTimeoutMs, 'ms'),
		}
	}

	/**
	 * A relay's steps: at least one, each named for its header, with a strict object input and an output, neither of which
	 * carries a file or a signed token, which only a procedure's own input does.
	 */
	#relaySteps(where: string, declared: Readonly<Record<string, RelayStepDeclaration<SchemaShape>>>): Record<string, RelayStepArtifact> {
		const steps: Record<string, RelayStepArtifact> = {}
		if (Object.keys(declared).length === 0) {
			this.#problem(
				where,
				'declares no step: a relay reaches the data only through its steps (allowed: steps: { <name>: app.step({ input, output }).handle(…) })',
			)
		}
		for (const [name, step] of Object.entries(declared)) {
			const at = `${where} step '${name}'`
			if (!RELAY_STEP_NAME.test(name)) {
				this.#problem(at, `is not a step name (allowed: ${RELAY_STEP_NAME.source})`)
			}
			this.#options(at, 'step', step.unknownOptions)
			this.#objectSchema(`${at} input`, step.input)
			for (const [field, shape] of [['input', step.input], ['output', step.output]] as const) {
				if (containsFile(shape)) {
					this.#problem(`${at} ${field}`, "carries a file, which only a procedure's top-level field does (file('<kind>'))")
				}
				this.#tokenFields(`${at} ${field}`, shape, false)
			}
			steps[name] = { input: step.input, output: step.output, timeoutMs: this.#stepTimeout(at, step.limits) }
		}
		return steps
	}

	/** A step's `limits.timeoutMs`, within the most a Cloudflare object runs one handler. */
	#stepTimeout(where: string, value: unknown): number {
		if (value === undefined) {
			return RELAY_LIMITS.step.defaultTimeoutMs
		}
		if (!isRecord(value)) {
			this.#problem(where, 'limits is not an object (allowed: limits: { timeoutMs? })')
			return RELAY_LIMITS.step.defaultTimeoutMs
		}
		this.#keys(`${where} limits`, value, ['timeoutMs'])
		return this.#bounded(where, 'limits.timeoutMs', value['timeoutMs'], RELAY_LIMITS.step.defaultTimeoutMs, RELAY_LIMITS.step.maxTimeoutMs, 'ms')
	}

	/** The job a mutation, a webhook or a job kicks: a cron job of this contract. */
	#kickedJob(where: string, name: string): string {
		const jobs = this.#contract.jobs
		const job: { readonly kind: string } | undefined = Object.hasOwn(jobs, name) ? jobs[name] : undefined
		if (job === undefined) {
			const names = Object.keys(jobs)
			this.#problem(
				where,
				`kicks '${name}' is not a job of the contract (jobs: ${names.length === 0 ? 'none' : names.join(', ')})${suggestion(name, names)}`,
			)
		} else if (job.kind !== 'cron') {
			this.#problem(where, `kicks '${name}' is not a cron job (allowed: a job c.cron declares)`)
		}
		return name
	}

	/**
	 * A public procedure's challenge; `id` is its endpoint id, whose widget action is `challengeAction(id)` unless it
	 * declares its own `action`.
	 */
	#challenge(id: string, where: string, challenge: object, fields: Readonly<Record<string, SchemaShape>>): ProcedureChallenge | undefined {
		const provider: unknown = Reflect.get(challenge, 'provider')
		if (provider !== 'turnstile' && provider !== 'altcha') {
			this.#problem(where, `challenge provider ${JSON.stringify(provider)} is not one the framework verifies (allowed: 'turnstile', 'altcha')`)
			return undefined
		}
		this.#keys(`${where} challenge`, challenge, provider === 'altcha' ? ALTCHA_CHALLENGE_FIELDS : TURNSTILE_CHALLENGE_FIELDS)
		const secret: unknown = Reflect.get(challenge, 'secret')
		const siteKey: unknown = Reflect.get(challenge, 'siteKey')
		const declaredAction: unknown = Reflect.get(challenge, 'action')
		if (typeof secret !== 'string' || !APPLICATION_VARIABLE.test(secret) || secret.startsWith('FABRIKA_')) {
			const example = provider === 'altcha' ? 'ALTCHA_HMAC_KEY' : 'TURNSTILE_SECRET'
			this.#problem(
				where,
				// Never the rejected value: it may be the secret itself, pasted where its variable's name belongs.
				`challenge secret is not the name of an application variable (allowed: '${example}'; never the secret itself, never FABRIKA_*)`,
			)
			return undefined
		}
		const action = this.#challengeAction(id, where, declaredAction)
		const token = fields[CHALLENGE_FIELD]
		if (token === undefined || token.type !== 'string') {
			this.#problem(where, `declares a challenge, so its input needs the required field ${CHALLENGE_FIELD}: z.string(), the widget's token`)
		}
		const sharing = this.#challenges.find((other) => other.action === action)
		if (sharing !== undefined) {
			this.#problem(
				where,
				`its challenge action '${action}' is the action of '${sharing.site}' too, so a token solved for one would pass the other (allowed: challenge.action unique to each procedure)`,
			)
		}
		this.#challenges.push({ site: id, provider, secret, action })
		if (provider === 'altcha') {
			const cost = this.#bounded(
				where,
				'challenge.cost',
				Reflect.get(challenge, 'cost'),
				ALTCHA_LIMITS.cost,
				ALTCHA_LIMITS.maxCost,
				'iterations',
				ALTCHA_LIMITS.minCost,
			)
			const maxAgeMs = this.#bounded(
				where,
				'challenge.maxAgeMs',
				Reflect.get(challenge, 'maxAgeMs'),
				ALTCHA_LIMITS.maxAgeMs,
				ALTCHA_LIMITS.maxMaxAgeMs,
				'ms',
				ALTCHA_LIMITS.minMaxAgeMs,
			)
			if (!altchaSolvable(cost, maxAgeMs)) {
				this.#problem(
					where,
					`its challenge of cost ${cost} takes a slow phone up to ${
						altchaWorstSolveMs(cost)
					} ms, more than the widget's ${ALTCHA_LIMITS.solveTimeoutMs} ms or half of maxAgeMs ${maxAgeMs} (allowed: a lower cost, or a longer maxAgeMs)`,
				)
			}
			return { provider, secret, action, cost, maxAgeMs }
		}
		if (siteKey === undefined || !this.#applicationVariable(where, 'challenge siteKey', siteKey, 'TURNSTILE_SITE_KEY')) {
			return { provider, secret, action }
		}
		this.#publicVariables.push({ where, field: 'challenge siteKey', name: siteKey })
		return { provider, secret, action, siteKey }
	}

	/** The widget action a challenge's verification expects back: the declared `action`, else the endpoint id with `_` for `.`. */
	#challengeAction(id: string, where: string, declared: unknown): string {
		if (declared !== undefined) {
			if (typeof declared !== 'string' || !CHALLENGE_ACTION.test(declared)) {
				this.#problem(
					where,
					`challenge.action ${JSON.stringify(declared)} is not a widget action (allowed: at most 32 letters, digits, '_' or '-', such as 'register')`,
				)
			}
			return declaredChallengeAction(id, declared)
		}
		const derived = challengeAction(id)
		if (!CHALLENGE_ACTION.test(derived)) {
			this.#problem(
				where,
				`its challenge action is its endpoint id with '_' for '.', '${derived}', longer than the 32 characters the provider admits (allowed: challenge.action, such as 'register')`,
			)
		}
		return derived
	}

	/** The variables an SPA mount serves its pages; `[]` when it declares none. */
	#browserConfig(where: string, declared: readonly string[] | undefined): readonly string[] {
		if (declared === undefined) {
			return []
		}
		if (declared.length === 0) {
			this.#problem(where, "browserConfig names no variable (allowed: browserConfig: ['SIGNUP_URL'], or no browserConfig)")
		}
		this.#unique(where, 'browserConfig', declared)
		const names = declared.filter((name) => this.#applicationVariable(where, 'browserConfig', name, 'SIGNUP_URL'))
		for (const name of names) {
			this.#publicVariables.push({ where, field: 'browserConfig', name })
		}
		return names
	}

	/** Whether `name` names an application variable: a value or a framework variable is refused. */
	#applicationVariable(where: string, field: string, name: unknown, example: string): name is string {
		if (typeof name === 'string' && APPLICATION_VARIABLE.test(name) && !name.startsWith('FABRIKA_')) {
			return true
		}
		this.#problem(
			where,
			`${field} ${JSON.stringify(name)} is not the name of an application variable (allowed: '${example}'; never a value, never FABRIKA_*)`,
		)
		return false
	}

	/** A browser config serves every public variable to anyone who opens a page, so none of them may hold a secret. */
	#checkPublicVariables(): void {
		for (const variable of this.#publicVariables) {
			const owner = this.#challenges.find((challenge) => challenge.secret === variable.name)
			if (owner !== undefined) {
				this.#problem(variable.where, `${variable.field} '${variable.name}' is the secret of the challenge of '${owner.site}'; a secret is never public`)
			}
		}
	}

	/** The webhook's verifier: a preset, or a framework-owned shape the runtime computes. */
	#webhookScheme(where: string, value: unknown): WebhookScheme | null {
		const parsed = z.safeParse(webhookSchemeSchema, value)
		if (parsed.success) {
			return parsed.data
		}
		// A union names no branch; an `hmac` shape is refused for its own first issue.
		const shape = isRecord(value) && Object.hasOwn(value, 'hmac') ? z.safeParse(hmacSchemeSchema, value['hmac']) : null
		const issue = shape?.success === false ? shape.error.issues[0] : undefined
		const detail = issue === undefined ? '' : ` (hmac${issue.path.map((key) => `.${String(key)}`).join('')}: ${issue.message})`
		this.#problem(where, `scheme ${JSON.stringify(value)} is not a verifier${detail} (allowed: ${WEBHOOK_SCHEME_ALLOWED})`)
		return null
	}

	#link(name: string, mount: LinkMountDeclaration<SchemaShape>): MountArtifact {
		const where = `mount '${name}'`
		this.#prefix(where, mount.prefix)
		this.#nonEmpty(`${where} spa`, mount.spa)
		this.#knownDimension(where, mount.dimension)
		if (mount.grants.length === 0) {
			this.#problem(where, 'grants nothing (allowed: grants: [<exact actions>])')
		}
		this.#unique(where, 'grants', mount.grants)
		this.#actionList(where, mount.grants)
		this.#knownAction(`${where} issuedBy`, mount.issuedBy)
		if (!Number.isInteger(mount.maxDays) || mount.maxDays < 1) {
			this.#problem(where, `maxDays ${mount.maxDays} is not a positive whole number of days`)
		}
		this.#row({
			id: name,
			source: { kind: 'mount', name },
			kind: 'link-spa',
			method: 'GET',
			path: joinPath(mount.prefix, '*'),
			callers: [],
			requirement: null,
			admission: null,
			input: null,
			output: null,
		})
		const api = joinPath(mount.prefix, LINK_API_SEGMENT)
		this.#reserve(api)
		for (const [path, procedure] of procedures(mount.procedures)) {
			const id = `${name}.${path}`
			const requirement = this.#linkRequirement(`procedure '${id}'`, procedure.access, mount)
			this.#procedureSchemas(`procedure '${id}'`, procedure)
			if (procedure.actions !== undefined) {
				this.#problem(`procedure '${id}'`, 'declares actions, which only a public procedure holds; a link procedure holds its link grant')
			}
			if (procedure.session !== undefined) {
				this.#problem(`procedure '${id}'`, `declares session, and a share link signs nobody in ${SESSION_ALLOWED}`)
			}
			const rules = this.#rules(id, procedure, 'link')
			this.#declare(`procedure '${id}'`, id, procedure.declared, { kind: 'link', readOnly: procedure.type === 'query' })
			if (requirement !== null) {
				this.#row({
					id,
					source: { kind: 'mount', name },
					kind: procedure.type,
					path: joinPath(api, path),
					callers: ['link'],
					requirement,
					...rowWire(rules),
					input: procedure.input,
					output: this.#output(`procedure '${id}'`, procedure),
				})
			}
		}
		return {
			kind: 'link',
			prefix: mount.prefix,
			spa: mount.spa,
			dimension: mount.dimension,
			grants: [...mount.grants],
			issuedBy: mount.issuedBy,
			maxDays: mount.maxDays,
		}
	}

	/**
	 * A procedure's row and its rules; a public procedure's workload actions, which `#declare` records, or `null`.
	 * `callers` is `null` on an RPC mount whose groups are all public.
	 */
	#procedure(
		source: EndpointSource,
		id: string,
		path: string,
		callers: readonly [Caller, ...Caller[]] | null,
		procedure: ProcedureDeclaration<SchemaShape>,
	): readonly string[] | null {
		const where = `procedure '${id}'`
		this.#procedureSchemas(where, procedure)
		if (isPublicAccess(procedure.access)) {
			if (source.kind === 'mount') {
				return this.#publicProcedure(source, id, path, procedure)
			}
			this.#problem(where, 'is public, which only a procedure of an RPC mount is (allowed: an action and its scope)')
			return null
		}
		if (procedure.actions !== undefined) {
			this.#problem(where, 'declares actions, which only a public procedure holds (its handler runs as its own workload); remove them')
		}
		if (source.kind === 'export' && (procedure.redirect !== undefined || procedure.http !== undefined)) {
			this.#problem(where, 'is an export procedure, which answers JSON to a POST: it declares no http and no redirect()')
		}
		if (source.kind === 'export' && (procedure.output.type === 'file' || (procedure.input !== null && containsFile(procedure.input)))) {
			this.#problem(where, 'is an export procedure, which carries JSON both ways: it takes no file and answers none')
		}
		const requirement = this.#requirement(where, procedure)
		const rules = this.#rules(id, procedure, 'credentialed')
		if (source.kind === 'export' && rules !== null && rules.origins !== 'same-origin') {
			this.#problem(where, "is called by a consuming application, from its server, never cross-origin (allowed: admission.origins: 'same-origin')")
		}
		const crossOrigin = source.kind === 'mount' && rules?.origins === 'listed' ? { crossOrigin: 'environment' as const } : {}
		const session = this.#session(where, source, callers, procedure, rules)
		if (callers === null) {
			this.#problem(
				where,
				"is credentialed, and its group names no callers: a group without callers holds public procedures only (app.group({ callers: ['human'] }, …))",
			)
			return null
		}
		if (requirement !== null) {
			this.#row({
				id,
				source,
				kind: procedure.type,
				path,
				callers,
				requirement,
				...rowWire(rules),
				input: procedure.input,
				output: this.#output(where, procedure),
				...crossOrigin,
				...session,
			})
		}
		return null
	}

	/**
	 * `session: 'live'` (ADR-0104) as the row carries it, on a procedure of a group only people call. A person's own key and
	 * a terminal's session present the same caller, so the field is what tells the sign-in from them; beside another caller
	 * it would mean "a session, or a machine", which two groups say plainly.
	 */
	#session(
		where: string,
		source: EndpointSource,
		callers: readonly string[] | null,
		procedure: ProcedureDeclaration<SchemaShape>,
		rules: ProcedureRules | null,
	): Pick<EndpointRow, 'session'> {
		if (procedure.session === undefined || procedure.declared === undefined) return {}
		if (procedure.session !== 'live') {
			this.#problem(where, `session is ${JSON.stringify(procedure.session)} ${SESSION_ALLOWED}`)
			return {}
		}
		if (source.kind === 'export') {
			this.#problem(where, `declares session, and an application calls an export with its own key ${SESSION_ALLOWED}`)
			return {}
		}
		const others = (callers ?? []).filter((caller) => caller !== 'human')
		if (others.length > 0) {
			this.#problem(where, `declares session: 'live', and its group admits ${others.join(', ')} too, which no session signs in ${SESSION_ALLOWED}`)
			return {}
		}
		if (rules !== null && rules.origins !== 'same-origin') {
			this.#problem(
				where,
				"declares session: 'live' and answers another origin, where no session reaches it (allowed: admission.origins: 'same-origin')",
			)
			return {}
		}
		return { session: 'live' }
	}

	/**
	 * A procedure anyone calls (`access: { public: true }`): its own row mode, no callers and no requirement, and its
	 * handler holding its top-level `actions` as the endpoint's own workload. It answers the default admission of a public
	 * procedure unless it declares its own.
	 */
	#publicProcedure(source: EndpointSource, id: string, path: string, procedure: ProcedureDeclaration<SchemaShape>): readonly string[] | null {
		const where = `procedure '${id}'`
		if (procedure.session !== undefined) {
			this.#problem(where, `declares session, and anyone calls a public procedure without signing in ${SESSION_ALLOWED}`)
		}
		if (!hasExactKeys(procedure.access, ['public'])) {
			this.#problem(where, `access ${JSON.stringify(procedure.access)} is not the public form (allowed: { public: true }, with actions beside it)`)
		}
		const actions = this.#workloadActions(where, procedure.actions)
		const rules = this.#rules(id, procedure, 'public')
		if (rules === null) {
			// A procedure of the staged kit always carries `declared`; one without it is no kit procedure.
			this.#problem(where, 'is public, which only a procedure of the staged kit (app.group) is')
			return null
		}
		const origins = rules.origins === 'any'
			? { crossOrigin: 'any' as const }
			: rules.origins === 'listed'
			? { crossOrigin: 'environment' as const }
			: {}
		this.#row({
			id,
			source,
			kind: 'public',
			path,
			callers: [],
			requirement: null,
			...rowWire(rules),
			input: procedure.input,
			output: this.#output(where, procedure),
			...origins,
		})
		const procedureRules = this.#procedureRules[id]
		if (procedureRules?.challenge?.provider === 'altcha') {
			this.#challengeIssuer(id, procedureRules.challenge.action, procedureRules.rate, origins)
		}
		return actions
	}

	/**
	 * The framework's own `GET` that issues the ALTCHA challenge of public procedure `id`: anonymous like the procedure,
	 * from the same origins, with buckets of its own that admit at least as many as the procedure's, and no body.
	 */
	#challengeIssuer(id: string, action: string, rate: AdmissionRate, origins: { readonly crossOrigin?: 'environment' | 'any' }): void {
		const issuer = challengeRowId(id)
		this.#row({
			id: issuer,
			source: { kind: 'challenge', name: id },
			kind: 'public',
			method: 'GET',
			path: challengePath(action),
			admission: null,
			callers: [],
			requirement: null,
			input: null,
			output: null,
			...origins,
		})
		this.#procedureRules[issuer] = {
			rate: {
				perClient: challengeIssueBucket(rate.perClient, CHALLENGE_ISSUE_RATE.perClient),
				perCaller: null,
				perEndpoint: challengeIssueBucket(rate.perEndpoint, CHALLENGE_ISSUE_RATE.perEndpoint),
				bytesPerHour: null,
			},
			challenge: null,
			timeoutMs: PROCEDURE_LIMITS.timeoutMs,
		}
	}

	/** A public procedure's `actions`: at least one action of the contract, each once. */
	#workloadActions(where: string, value: unknown): readonly string[] {
		if (!Array.isArray(value) || value.length === 0 || !value.every((action) => typeof action === 'string')) {
			this.#problem(where, "is public, so it declares what its handler holds: actions: ['<action>'], at least one")
			return []
		}
		const actions: string[] = value.filter((action) => typeof action === 'string')
		this.#unique(where, 'actions', actions)
		for (const action of actions) {
			this.#knownAction(where, action)
		}
		return actions
	}

	/**
	 * A procedure's rules of the staged kit, every default applied: `limits` within its ceilings, and `admission` merged
	 * into the default of the procedure's kind (a declared bucket replaces the default, `null` turns it off). Recorded under
	 * the endpoint id; `null` for a `defineContract` procedure, which declares none and keeps its row as it was.
	 */
	#rules(id: string, procedure: ProcedureDeclaration<SchemaShape, unknown>, kind: 'public' | 'credentialed' | 'link'): ProcedureRules | null {
		const where = `procedure '${id}'`
		if (procedure.declared === undefined) {
			for (const field of ['admission', 'limits', 'http', 'session'] as const) {
				if (procedure[field] !== undefined) {
					this.#problem(where, `declares ${field}, which only a procedure of the staged kit declares`)
				}
			}
			return null
		}
		const files = this.#inputFiles(where, procedure)
		const limits = this.#limits(where, procedure.limits, PROCEDURE_LIMITS, files)
		const admission = this.#admission(id, procedure, kind, files)
		const http = this.#http(where, procedure, kind, files)
		this.#ownPath(where, procedure, kind)
		this.#mcpTool(id, where, procedure, kind)
		this.#procedureRules[id] = {
			rate: admission.rate,
			challenge: admission.challenge,
			timeoutMs: limits.timeoutMs,
			...(http.query === null ? {} : { query: http.query }),
			...(http.method === 'GET' && procedure.type === 'mutation' ? { changesStateOnGet: true } : {}),
		}
		return {
			maxBytes: limits.maxBytes,
			origins: admission.origins,
			method: http.method,
			body: http.body,
			...(files === null ? {} : { filesOptional: files.optional }),
			...(http.cache === undefined ? {} : { cache: http.cache }),
		}
	}

	/**
	 * A procedure's file fields: each a top-level field of its input that holds a file of a declared kind (`file(k)`),
	 * an optional one, or an array of them bounded by `.max(n)`; a mutation's only, `maxFiles` files together. `null`
	 * when it takes none.
	 */
	#inputFiles(where: string, procedure: ProcedureDeclaration<SchemaShape, unknown>): InputFiles | null {
		const input = procedure.input
		if (input === null || input.type !== 'object') {
			return null
		}
		const fields: { readonly name: string; readonly kind: string; readonly count: number; readonly required: boolean }[] = []
		for (const [name, shape] of Object.entries(input.fields)) {
			const field = fileField(shape)
			if (field === 'unbounded') {
				this.#problem(where, `input field '${name}' is an array of files without a bound (allowed: z.array(file('<kind>')).max(n))`)
			} else if (field !== null) {
				fields.push({ name, ...field })
			} else if (containsFile(shape)) {
				this.#problem(
					where,
					`input field '${name}' holds a file below the top level (allowed: ${name}: file('<kind>'), z.optional(file('<kind>')) or z.array(file('<kind>')).max(n))`,
				)
			}
		}
		if (fields.length === 0) {
			return null
		}
		if (procedure.type !== 'mutation') {
			this.#problem(where, 'takes a file, which only a mutation does: a file is written, and a query writes nothing')
		}
		const count = fields.reduce((sum, field) => sum + field.count, 0)
		if (count > PROCEDURE_LIMITS.maxFiles) {
			this.#problem(where, `takes up to ${count} files, more than the ${PROCEDURE_LIMITS.maxFiles} one request may carry`)
		}
		let bytes = 0
		let largest = 0
		let scanning = true
		for (const field of fields) {
			const kind = this.#fileKind(`${where} input field '${field.name}'`, field.kind)
			if (kind !== null) {
				bytes += field.count * kind.maxBytes
				largest = Math.max(largest, kind.maxBytes)
				scanning &&= kind.scan === true
			}
		}
		return { bytes, largest, scanning, optional: fields.every((field) => !field.required) }
	}

	/**
	 * A procedure's HTTP shape (`http: { method?, query?, body? }`): `POST` with a JSON body by default. A query may be
	 * `GET`, its input then read from flat scalar URL parameters; so may a public mutation whose input holds a signed
	 * token, which answers a redirect or a schema. A POST may read a flat `query` from the URL beside its body, and take a
	 * native form's `urlencoded` body of flat scalar fields. `cache` waits for caching, a later step of this release.
	 */
	#http(
		where: string,
		procedure: ProcedureDeclaration<SchemaShape, unknown>,
		kind: 'public' | 'credentialed' | 'link',
		files: InputFiles | null = null,
	): { readonly method: 'GET' | 'POST'; readonly body: ProcedureBody | null; readonly query: SchemaShape | null; readonly cache?: EndpointCache } {
		const fallback = { method: 'POST' as const, body: files === null ? ('json' as const) : ('multipart' as const), query: null }
		const value = procedure.http
		// `http.path` says where the procedure is served, not how: declared alone, it keeps every default of the wire.
		const wire = isRecord(value) && Object.keys(value).every((key) => key === 'path') ? undefined : value
		// A query that answers a file is a GET, so `<img src>` and `<a download>` reach it.
		if (wire === undefined && procedure.type === 'query' && procedure.output.type === 'file') {
			return this.#http(where, { ...procedure, http: { method: 'GET' } }, kind, files)
		}
		if (wire === undefined) {
			return fallback
		}
		const allowed = "http: { method?: 'GET' | 'POST', query?: z.strictObject({ … }), body?: 'json' | 'urlencoded', path?: '/register' }"
		if (!isRecord(value)) {
			this.#problem(where, `http is not an object (allowed: ${allowed})`)
			return fallback
		}
		this.#keys(`${where} http`, value, ['method', 'query', 'body', 'cache', 'path'])
		const method = value['method'] ?? (value['cache'] !== undefined && procedure.type === 'query' ? 'GET' : 'POST')
		if (method !== 'GET' && method !== 'POST') {
			this.#problem(where, `http.method ${JSON.stringify(method)} is not a method (allowed: 'GET' or 'POST')`)
			return fallback
		}
		if (files !== null && value['body'] !== undefined) {
			this.#problem(where, 'takes files, so its body is multipart/form-data, which the input derives: it declares no http.body')
			return fallback
		}
		const body = value['body'] ?? (method === 'GET' ? null : files === null ? 'json' : 'multipart')
		const flat = (shape: SchemaShape | null) => shape === null || (shape.type === 'object' && Object.values(shape.fields).every(isParameter))
		if (method === 'GET') {
			if (procedure.type === 'mutation') {
				this.#getMutation(where, procedure, kind)
			}
			if (value['query'] !== undefined || value['body'] !== undefined) {
				this.#problem(where, 'is GET, which reads its input from the URL: it declares no http.query and no http.body')
			}
			if (!flat(procedure.input)) {
				this.#problem(where, 'is GET, so its input is flat scalar fields the URL carries (allowed: strings, numbers, booleans, enums, literals, null)')
			}
			const cache = this.#cache(where, value['cache'], kind === 'public' && procedure.type === 'query')
			return { method, body: null, query: null, ...(cache === null ? {} : { cache }) }
		}
		if (value['cache'] !== undefined) {
			this.#problem(where, 'declares http.cache, which only a public GET query does: every other answer is no-store')
		}
		if (body === 'multipart' && files !== null) {
			const query = value['query']
			if (query !== undefined && (!isSchemaShape(query) || query.type !== 'object' || !flat(query))) {
				this.#problem(where, 'http.query is not a strict object of flat scalar fields (allowed: z.strictObject({ t: z.string() }))')
				return { method, body, query: null }
			}
			return { method, body, query: query === undefined ? null : query }
		}
		if (body !== 'json' && body !== 'urlencoded') {
			this.#problem(where, `http.body ${JSON.stringify(body)} is not a body codec (allowed: 'json' or 'urlencoded')`)
			return fallback
		}
		if (body === 'urlencoded' && !flat(procedure.input)) {
			this.#problem(where, "takes a urlencoded body, so its input is flat scalar fields (allowed: http.body: 'json' for anything else)")
		}
		const query = value['query']
		if (query === undefined) {
			return { method, body, query: null }
		}
		if (!isSchemaShape(query) || query.type !== 'object' || !flat(query)) {
			this.#problem(where, 'http.query is not a strict object of flat scalar fields (allowed: z.strictObject({ t: z.string() }))')
			return { method, body, query: null }
		}
		this.#tokenFields(`${where} http.query`, query, true)
		return { method, body, query }
	}

	/**
	 * `http.path`: a public procedure's own literal path instead of `<prefix>/<name>`, for a caller outside the application
	 * that keeps a URL (a 0.5 form's). Recorded for `#checkOwnPaths`, which needs every mount.
	 */
	#ownPath(where: string, procedure: ProcedureDeclaration<SchemaShape, unknown>, kind: 'public' | 'credentialed' | 'link'): void {
		const path = isRecord(procedure.http) ? procedure.http['path'] : undefined
		if (path === undefined) {
			return
		}
		if (kind !== 'public') {
			this.#problem(
				where,
				'declares http.path, which only a public procedure does: its caller is outside the application, and every other caller uses the typed client',
			)
		} else if (typeof path !== 'string' || !LITERAL_PATH.test(path)) {
			this.#problem(
				where,
				`http.path ${JSON.stringify(path)} is not a literal path (allowed: '/register', segments of letters, digits and '._~-', no trailing '/')`,
			)
		} else if (path === PLATFORM_PATH_PREFIX || path.startsWith(`${PLATFORM_PATH_PREFIX}/`)) {
			this.#problem(where, `http.path '${path}' is under ${PLATFORM_PATH_PREFIX}, which the framework reserves`)
		} else {
			this.#ownPaths.push({ where, path })
		}
	}

	/**
	 * `mcp`: the procedure as a tool an agent calls. Only the declaration's form is read here; `mcpToolProblems` checks it
	 * against the finished artifact.
	 */
	#mcpTool(id: string, where: string, procedure: ProcedureDeclaration<SchemaShape, unknown>, kind: 'public' | 'credentialed' | 'link'): void {
		const tool = procedure.mcp
		if (tool === undefined) {
			return
		}
		const at = `${where} mcp`
		if (kind !== 'credentialed') {
			this.#problem(at, `is declared on a ${kind} procedure (allowed: on a procedure of a group whose callers include 'agent')`)
			return
		}
		if (!isRecord(tool) || typeof tool['name'] !== 'string' || typeof tool['description'] !== 'string') {
			this.#problem(at, "is no tool (allowed: mcp: { name: 'tasks_list', description: 'Lists the tasks of a project.' })")
			return
		}
		this.#keys(at, tool, ['name', 'description', ...(procedure.type === 'mutation' ? ['destructive', 'idempotent'] : [])])
		const hint = (field: 'destructive' | 'idempotent', fallback: boolean): boolean => {
			const value = tool[field]
			if (value === undefined || typeof value === 'boolean') return value ?? fallback
			this.#problem(at, `${field} is ${JSON.stringify(value) ?? 'no JSON value'} (allowed: true or false)`)
			return fallback
		}
		this.#mcpTools[id] = {
			name: tool['name'],
			description: tool['description'],
			...(procedure.type === 'mutation' ? { destructive: hint('destructive', true), idempotent: hint('idempotent', false) } : {}),
			...(procedure.untrusted === undefined ? {} : { untrusted: procedure.untrusted }),
		}
	}

	/**
	 * An own path lies outside every mount's prefix but the root SPA's, whose `/*` answers only what no endpoint claims:
	 * a public row never takes a path that a mount, credentialed or not, serves under its own prefix. Two endpoints on one
	 * path are `assertNoAmbiguity`'s.
	 */
	#checkOwnPaths(): void {
		for (const own of this.#ownPaths) {
			for (const [name, mount] of Object.entries(this.#contract.mounts)) {
				const prefix = mountPath(mount)
				if (prefix !== '/' && (own.path === prefix || own.path.startsWith(`${prefix}/`))) {
					this.#problem(
						own.where,
						`http.path '${own.path}' lies under mount '${name}' ('${prefix}'), which serves its paths itself (allowed: a path outside every mount's prefix, such as '/register')`,
					)
				}
			}
		}
	}

	/**
	 * A relay owns every path under its prefix, so no other mount's prefix or path, and no public procedure's `http.path`,
	 * lies at, under or above it; only the root SPA's `/*` stays, as it answers only what no endpoint claims. A public
	 * path at or under the relay is `#checkOwnPaths`'s.
	 */
	#checkRelayPrefixes(): void {
		const mounts = Object.entries(this.#contract.mounts)
		for (const [name, relay] of mounts) {
			if (relay.kind !== 'relay' || relay.prefix === '/') {
				continue
			}
			for (const [other, mount] of mounts) {
				const path = mountPath(mount)
				const relation = other === name || path === '/' ? null : relayNesting(relay.prefix, path)
				if (relation !== null) {
					this.#problem(
						`mount '${name}'`,
						`is a relay at '${relay.prefix}', which ${relation} mount '${other}' ('${path}'): a relay serves every path under its prefix (allowed: a prefix that no other mount's prefix or path lies at, under or above, such as '/upstream')`,
					)
				}
			}
			for (const own of this.#ownPaths) {
				if (relay.prefix.startsWith(`${own.path}/`)) {
					this.#problem(
						`mount '${name}'`,
						`is a relay at '${relay.prefix}', which lies under http.path '${own.path}' of ${own.where}: a relay serves every path under its prefix (allowed: a prefix outside every public path, such as '/upstream')`,
					)
				}
			}
		}
	}

	/**
	 * `http.cache` of a public GET query: `{ maxAgeSeconds }` (1 s to a year) or `'immutable'` (a year, for an input that
	 * names an immutable value, such as a file id). `null` when it declares none or after a problem.
	 */
	#cache(where: string, value: unknown, cacheable: boolean): EndpointCache | null {
		if (value === undefined) {
			return null
		}
		if (!cacheable) {
			this.#problem(where, 'declares http.cache, which only a public GET query does: every other answer is no-store')
			return null
		}
		if (value === 'immutable') {
			return value
		}
		const allowed = `allowed: http.cache: { maxAgeSeconds: 1 to ${MAX_CACHE_AGE_SECONDS} } or 'immutable'`
		if (!isRecord(value)) {
			this.#problem(where, `http.cache is neither a lifetime nor 'immutable' (${allowed})`)
			return null
		}
		this.#keys(`${where} http.cache`, value, ['maxAgeSeconds'])
		const seconds = value['maxAgeSeconds']
		if (typeof seconds !== 'number' || !Number.isSafeInteger(seconds) || seconds < 1 || seconds > MAX_CACHE_AGE_SECONDS) {
			this.#problem(where, `http.cache.maxAgeSeconds ${JSON.stringify(seconds)} is not a lifetime (${allowed})`)
			return null
		}
		return { maxAgeSeconds: seconds }
	}

	/**
	 * A mutation answers `GET` only when it is public and a verified signed token in its input names what it changes: a
	 * link scanner may follow it, and a session's top-level navigation would carry the cookie. It answers a redirect or a
	 * schema.
	 */
	#getMutation(where: string, procedure: ProcedureDeclaration<SchemaShape, unknown>, kind: 'public' | 'credentialed' | 'link'): void {
		if (kind !== 'public') {
			this.#problem(
				where,
				"is a GET mutation, which only a public procedure is: a session's top-level navigation carries its cookie (allowed: POST, or access: { public: true } with a signedToken)",
			)
			return
		}
		const fields = procedure.input?.type === 'object' ? Object.values(procedure.input.fields) : []
		if (!fields.some((field) => field.type === 'token')) {
			this.#problem(where, "is a GET mutation, so its input holds a required signedToken('<purpose>') that names what it changes")
		}
		if (procedure.attachment !== undefined || procedure.output.type === 'file') {
			this.#problem(where, 'is a GET mutation, which answers redirect() or a schema, never a file')
		}
	}

	/**
	 * A procedure's or a webhook's `limits`, each bound within `ceiling` (a procedure's by default); `defaults` for what it
	 * leaves out. A procedure with file fields admits by default its JSON input's bytes and each of its files at its
	 * kind's `maxBytes`, at most `maxFileBodyBytes` in all.
	 */
	#limits(
		where: string,
		value: unknown,
		base: { readonly maxBytes: number; readonly timeoutMs: number },
		files: InputFiles | null = null,
		ceiling: number = files === null ? PROCEDURE_LIMITS.maxMaxBytes : PROCEDURE_LIMITS.maxFileBodyBytes,
	): { readonly maxBytes: number; readonly timeoutMs: number } {
		const defaults = { maxBytes: base.maxBytes + (files?.bytes ?? 0), timeoutMs: base.timeoutMs }
		if (defaults.maxBytes > ceiling && (!isRecord(value) || value['maxBytes'] === undefined)) {
			this.#problem(
				where,
				`takes files of up to ${
					files?.bytes ?? 0
				} bytes together, more than the ${ceiling} bytes a request may carry: take fewer or smaller files, or declare limits.maxBytes`,
			)
		}
		if (value === undefined) {
			return { ...defaults, maxBytes: Math.min(defaults.maxBytes, ceiling) }
		}
		if (!isRecord(value)) {
			this.#problem(where, 'limits is not an object (allowed: limits: { maxBytes?, timeoutMs? })')
			return defaults
		}
		this.#keys(`${where} limits`, value, ['maxBytes', 'timeoutMs'])
		return {
			maxBytes: this.#bounded(where, 'limits.maxBytes', value['maxBytes'], Math.min(defaults.maxBytes, ceiling), ceiling, 'bytes'),
			timeoutMs: this.#bounded(where, 'limits.timeoutMs', value['timeoutMs'], defaults.timeoutMs, PROCEDURE_LIMITS.maxTimeoutMs, 'ms'),
		}
	}

	/** A declared whole number from 1 to `ceiling`, or `fallback` when it is absent or refused. */
	/** A declared whole number from `floor` (1 unless named) to `ceiling`, or `fallback` when it is not declared. */
	#bounded(where: string, field: string, value: unknown, fallback: number, ceiling: number, unit: string, floor = 1): number {
		if (value === undefined) {
			return fallback
		}
		if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < floor || value > ceiling) {
			this.#problem(where, `${field} ${JSON.stringify(value)} is not a whole number of ${unit} from ${floor} to ${ceiling}`)
			return fallback
		}
		return value
	}

	#admission(
		id: string,
		procedure: ProcedureDeclaration<SchemaShape, unknown>,
		kind: 'public' | 'credentialed' | 'link',
		files: InputFiles | null = null,
	): { readonly origins: AdmissionOrigins; readonly rate: AdmissionRate; readonly challenge: ProcedureChallenge | null } {
		const where = `procedure '${id}'`
		const admitted = this.#declaredAdmission(id, procedure, kind, files)
		if (kind === 'public' && files !== null) {
			const missing = [
				...(admitted.rate.bytesPerHour === null ? ['admission.rate.bytesPerHour'] : []),
				...(admitted.challenge === null ? ['admission.challenge'] : []),
			]
			if (missing.length > 0) {
				this.#problem(where, `is public and takes files, so it declares ${missing.join(' and ')}: an anonymous upload is budgeted and challenged`)
			}
			if (!files.scanning) {
				this.#problem(
					where,
					"is public and takes files, so each of its file kinds scans (scan: true): an anonymous visitor's file waits for a clean verdict",
				)
			}
		}
		return admitted
	}

	#declaredAdmission(
		id: string,
		procedure: ProcedureDeclaration<SchemaShape, unknown>,
		kind: 'public' | 'credentialed' | 'link',
		files: InputFiles | null,
	): { readonly origins: AdmissionOrigins; readonly rate: AdmissionRate; readonly challenge: ProcedureChallenge | null } {
		const where = `procedure '${id}'`
		const rate: Record<keyof AdmissionRate, number | null> = kind === 'public' && procedure.type === 'mutation'
			? { perClient: PUBLIC_MUTATION_RATE.perClient, perCaller: null, perEndpoint: PUBLIC_MUTATION_RATE.perEndpoint, bytesPerHour: null }
			: { perClient: null, perCaller: null, perEndpoint: null, bytesPerHour: null }
		const declared = procedure.admission
		if (declared === undefined) {
			return { origins: 'same-origin', rate, challenge: null }
		}
		const allowed =
			"admission: { origins?: 'same-origin' | 'listed' | 'any', rate?: { perClient?, perCaller?, perEndpoint?, bytesPerHour? }, challenge? }"
		if (!isRecord(declared)) {
			this.#problem(where, `admission is not an object (allowed: ${allowed})`)
			return { origins: 'same-origin', rate, challenge: null }
		}
		this.#keys(`${where} admission`, declared, ['origins', 'rate', 'challenge'])
		const origins = this.#origins(where, declared['origins'], kind)
		const declaredRate = declared['rate']
		if (declaredRate !== undefined && !isRecord(declaredRate)) {
			this.#problem(where, `admission.rate is not an object of buckets (allowed: ${allowed})`)
		}
		for (const [bucket, value] of Object.entries(isRecord(declaredRate) ? declaredRate : {})) {
			if (!Object.hasOwn(rate, bucket)) {
				this.#problem(where, `admission.rate.${bucket} is not a bucket (allowed: perClient, perCaller, perEndpoint, bytesPerHour)`)
				continue
			}
			const field = bucket === 'perClient' || bucket === 'perCaller' || bucket === 'perEndpoint' || bucket === 'bytesPerHour' ? bucket : null
			if (field === null) continue
			if (field === 'perClient' && kind !== 'public') {
				this.#problem(where, 'admission.rate.perClient counts by the client address, which only a public procedure does (allowed: perCaller)')
			} else if (field === 'perCaller' && kind === 'public') {
				this.#problem(where, 'admission.rate.perCaller counts by the caller, and a public procedure has none (allowed: perClient)')
			} else if (field === 'bytesPerHour' && files === null) {
				this.#problem(where, 'admission.rate.bytesPerHour bounds the bytes of file fields, and the input declares none')
			} else if (field === 'bytesPerHour' && typeof value === 'number' && value < (files?.largest ?? 0)) {
				this.#problem(where, `admission.rate.bytesPerHour ${value} is less than the ${files?.largest ?? 0} bytes one of its files may hold`)
			}
			const [ceiling, unit] = field === 'bytesPerHour'
				? [PROCEDURE_LIMITS.maxBytesPerHour, 'bytes per hour']
				: [PROCEDURE_LIMITS.maxPerMinute, 'calls per minute']
			rate[field] = value === null ? null : this.#bounded(where, `admission.rate.${field}`, value, rate[field] ?? 1, ceiling, unit)
		}
		const challenge = declared['challenge']
		if (challenge === undefined) {
			return { origins, rate, challenge: null }
		}
		if (kind !== 'public' || !isRecord(challenge)) {
			this.#problem(where, kind === 'public' ? 'admission.challenge is not an object' : 'admission.challenge belongs to a public procedure only')
			return { origins, rate, challenge: null }
		}
		const fields = procedure.input?.type === 'object' ? procedure.input.fields : {}
		return { origins, rate, challenge: this.#challenge(id, where, challenge, fields) ?? null }
	}

	#origins(where: string, value: unknown, kind: 'public' | 'credentialed' | 'link'): AdmissionOrigins {
		if (value === undefined || value === 'same-origin') {
			return 'same-origin'
		}
		if ((value === 'listed' && kind !== 'link') || (value === 'any' && kind === 'public')) {
			return value
		}
		const allowed = kind === 'public' ? "'same-origin', 'listed' or 'any'" : kind === 'link' ? "'same-origin'" : "'same-origin' or 'listed'"
		this.#problem(where, `admission.origins ${JSON.stringify(value)} is not an origin rule here (allowed: ${allowed})`)
		return 'same-origin'
	}

	/**
	 * A procedure's answer: its output schema, or for an `attachment()` the file it encodes from the rows. A column is a
	 * scalar cell, the name is fixed and safe in a header, and each limit is within `ATTACHMENT_LIMITS`.
	 */
	#output(where: string, procedure: ProcedureDeclaration<SchemaShape, unknown>): OutputShape {
		if (procedure.redirect !== undefined) {
			return this.#redirect(where, procedure.redirect.origins)
		}
		if (procedure.output.type === 'file') {
			this.#fileKind(`${where} output`, procedure.output.kind)
			return procedure.output
		}
		if (containsFile(procedure.output)) {
			this.#problem(where, "answers JSON with a file inside, which JSON cannot carry (allowed: output: file('<kind>'), or the file's reference fields)")
		}
		const attachment = procedure.attachment
		if (attachment === undefined) {
			return procedure.output
		}
		const at = `${where} attachment`
		this.#options(at, 'attachment', attachment.unknownOptions)
		const format: AttachmentFormat = attachment.format === 'xlsx' ? 'xlsx' : 'csv'
		if (attachment.format !== format) {
			this.#problem(at, `format '${attachment.format}' is not a file format the framework encodes (allowed: 'csv', 'xlsx')`)
		}
		const filename = ATTACHMENT_FILENAMES[format]
		if (!filename.test(attachment.filename)) {
			this.#problem(at, `filename '${attachment.filename}' is not a file name (allowed: ${filename.source})`)
		}
		const maxBytes = this.#attachmentLimit(at, 'maxBytes', attachment.maxBytes, ATTACHMENT_LIMITS.maxBytes)
		const maxRows = this.#attachmentLimit(at, 'maxRows', attachment.maxRows ?? ATTACHMENT_LIMITS.defaultMaxRows, ATTACHMENT_LIMITS.maxRows)
		const items = procedure.output.type === 'array' ? procedure.output.items : null
		if (items?.type !== 'object') {
			this.#problem(at, 'the row is not an object (allowed: row: z.strictObject({ … }))')
			return procedure.output
		}
		const columns = Object.entries(items.fields).map(([name, shape]) => ({ name, shape }))
		if (columns.length === 0) {
			this.#problem(at, 'the row has no field, so the file would have no column')
		}
		for (const column of columns) {
			if (!isCell(column.shape)) {
				this.#problem(at, `column '${column.name}' is not a cell (allowed: a string, number, boolean, enum or literal, optional or nullable)`)
			}
		}
		return { type: 'attachment', format, filename: attachment.filename, maxBytes, maxRows, columns }
	}

	/** A redirect's listed origins: exact `https://` origins, each once; the application's own needs none. */
	#redirect(where: string, origins: readonly string[]): OutputShape {
		this.#unique(where, 'redirect origins', origins)
		for (const origin of origins) {
			if (!isPolicyOrigin(origin)) {
				this.#problem(where, `redirect origin '${origin}' is not an exact https origin (allowed: 'https://shop.example')`)
			}
		}
		return { type: 'redirect', origins: [...origins] }
	}

	#attachmentLimit(where: string, field: string, value: number, ceiling: number): number {
		if (!Number.isInteger(value) || value < 1 || value > ceiling) {
			this.#problem(where, `${field} ${value} is not a whole number from 1 to ${ceiling}`)
		}
		return value
	}

	#procedureSchemas(where: string, procedure: ProcedureDeclaration<SchemaShape, unknown>): void {
		this.#options(where, 'procedure', procedure.unknownOptions)
		if (procedure.type !== 'query' && procedure.type !== 'mutation') {
			this.#problem(where, `is not a procedure (allowed: c.query or c.mutation)`)
		}
		if (procedure.input !== null) {
			this.#objectSchema(`${where} input`, procedure.input)
		}
	}

	#anonymous(
		name: string,
		kind: 'health' | 'webhook',
		method: 'GET' | 'POST',
		path: string,
		admission: BodyAdmission | null,
		input: SchemaShape | null,
		extra: Pick<EndpointRow, 'authorization'> = {},
	): void {
		this.#row({
			id: name,
			source: { kind: 'mount', name },
			kind,
			method,
			path,
			callers: [],
			requirement: null,
			admission,
			input,
			output: null,
			...extra,
		})
	}

	/** A row that answers a stored file carries the file-response profile, which its digest covers. */
	#row(row: EndpointRow): void {
		const where = `endpoint '${row.id}'`
		// A token travels only as a top-level field of a procedure's own input, never into an export's consumer.
		const carries = (row.kind === 'query' || row.kind === 'mutation' || row.kind === 'public') && row.source.kind === 'mount'
		if (row.input !== null) {
			this.#tokenFields(`${where} input`, row.input, carries)
		}
		if (row.output !== null && isSchemaOutput(row.output)) {
			this.#tokenFields(`${where} output`, row.output, false)
		}
		// A file of an inline kind is shown (`inline-file`), any other downloaded; the proxy reads which from the row.
		this.#endpoints.push(
			row.output?.type === 'file'
				? {
					...row,
					response: Object.hasOwn(this.#fileKinds, row.output.kind) && this.#fileKinds[row.output.kind]?.inline === true ? 'inline-file' : 'file',
				}
				: row,
		)
	}

	/**
	 * Every signed token field of `shape`: a declared purpose, and, where `topLevel` allows it, a field of the object
	 * itself (optional or not); anywhere else a token is refused, since the framework verifies only those.
	 */
	#tokenFields(where: string, shape: SchemaShape, topLevel: boolean): void {
		const visit = (at: SchemaShape, top: boolean): void => {
			switch (at.type) {
				case 'token':
					if (!top) {
						this.#problem(
							where,
							`carries signedToken('${at.purpose}') where the framework does not verify it (allowed: a top-level field of a procedure's input or http.query)`,
						)
					}
					this.#knownPurpose(where, at.purpose)
					return
				case 'object':
					for (const field of Object.values(at.fields)) visit(field, top && at === shape)
					return
				case 'optional':
					visit(at.inner, top)
					return
				case 'nullable':
				case 'array':
					visit(at.type === 'array' ? at.items : at.inner, false)
					return
				case 'tuple':
					for (const item of [...at.items, ...(at.rest === null ? [] : [at.rest])]) visit(item, false)
					return
				case 'record':
					visit(at.value, false)
					return
				case 'union':
					for (const option of at.options) visit(option, false)
					return
				default:
					return
			}
		}
		visit(shape, topLevel)
	}

	#knownPurpose(where: string, purpose: string): void {
		const tokens = this.#contract.tokens ?? {}
		if (!Object.hasOwn(tokens, purpose)) {
			this.#problem(
				where,
				`signedToken('${purpose}') names no token purpose of defineApp's options${
					suggestion(purpose, Object.keys(tokens))
				} (allowed: tokens: { ${purpose}: token(Claims, { maxDays }) })`,
			)
		}
	}

	/**
	 * The token purposes: each a name, its claims a strict object that carries no token, its `maxDays` a whole number of
	 * days up to `TOKEN_MAX_DAYS`.
	 */
	#tokens(): Record<string, TokenPurposeArtifact> {
		const tokens: Record<string, TokenPurposeArtifact> = {}
		for (const [purpose, declared] of Object.entries(this.#contract.tokens ?? {})) {
			const where = `token '${purpose}'`
			if (!this.#name(where, purpose)) {
				continue
			}
			if (!isRecord(declared) || !hasExactKeys(declared, ['claims', 'maxDays'])) {
				this.#problem(where, 'is not built with token(Claims, { maxDays })')
				continue
			}
			this.#objectSchema(`${where} claims`, declared.claims)
			this.#tokenFields(`${where} claims`, declared.claims, false)
			const maxDays = this.#bounded(where, 'maxDays', declared.maxDays, 1, TOKEN_MAX_DAYS, 'days')
			tokens[purpose] = { claims: declared.claims, maxDays }
		}
		return tokens
	}

	#reserve(prefix: string | null): void {
		if (prefix !== null && !this.#reservedPrefixes.includes(prefix)) {
			this.#reservedPrefixes.push(prefix)
		}
	}

	// ── Requirements ────────────────────────────────────────────────────────────────────────────

	#requirement(where: string, procedure: ProcedureDeclaration<SchemaShape>): EndpointRequirement | null {
		const access: AccessDeclaration = procedure.access
		if ('capabilities' in access) {
			return this.#capabilities(where, procedure, access)
		}
		if ('anyOf' in access) {
			return this.#anyOf(where, access)
		}
		const form = accessForm(access)
		if (form === null) {
			this.#problem(
				where,
				`access ${
					JSON.stringify(access)
				} is not one access form (allowed: { member: true }, { action, over }, { action, in, from }, { action, on, from }, { action, creates }, { action, app: true })`,
			)
			return null
		}
		if (form.form === 'member') {
			return { kind: 'member' }
		}
		this.#knownAction(where, form.action)
		if (form.access.form !== 'app') {
			this.#knownDimension(where, form.access.dimension)
		}
		if ('from' in access) {
			this.#fromField(where, procedure.input, access.from)
		}
		if (form.access.form === 'creates') {
			if (procedure.type !== 'mutation') {
				this.#problem(where, `creates a '${form.access.dimension}' in a query (allowed: c.mutation)`)
			}
			const created = this.#contract.dimensions[form.access.dimension]
			if (created?.creator === undefined) {
				this.#problem(where, `creates a '${form.access.dimension}', which declares no creator role`)
			}
			if (created?.in !== undefined) {
				this.#problem(
					where,
					`creates a '${form.access.dimension}', which lies in '${created.in}' (allowed: a dimension without in; a contained value is a row a store inserts)`,
				)
			}
		}
		return { kind: 'action', action: form.action, access: form.access }
	}

	/**
	 * Several capabilities, each an action `over` a dimension or `on` or `in` the value an input field names: at least two,
	 * by names the handler reads (`ctx.capabilities.<name>`). Several fields may name one value.
	 */
	#capabilities(
		where: string,
		procedure: ProcedureDeclaration<SchemaShape>,
		access: { readonly capabilities: Readonly<Record<string, CapabilityDeclaration>> },
	): EndpointRequirement | null {
		const allowed = '{ capabilities: { <name>: { action, over } | { action, in, from } | { action, on, from }, … } }, at least two'
		if (!hasExactKeys(access, ['capabilities']) || !isRecord(access.capabilities) || Object.keys(access.capabilities).length < 2) {
			this.#problem(where, `access ${JSON.stringify(access)} is not several capabilities (allowed: ${allowed})`)
			return null
		}
		const capabilities: Record<string, CapabilityRequirement> = {}
		for (const [name, declared] of Object.entries(access.capabilities)) {
			const at = `${where} capability '${name}'`
			const form = accessForm(declared)
			if (!this.#name(at, name) || form === null || form.form !== 'action' || !isCapabilityForm(form.access)) {
				if (form !== null) this.#problem(at, `is not one capability (allowed: { action, over }, { action, in, from }, { action, on, from })`)
				else {this.#problem(
						at,
						`${JSON.stringify(declared)} is not one access form (allowed: { action, over }, { action, in, from }, { action, on, from })`,
					)}
				continue
			}
			this.#knownAction(at, form.action)
			this.#knownDimension(at, form.access.dimension)
			if (form.access.form !== 'over') {
				this.#fromField(at, procedure.input, form.access.from)
			}
			capabilities[name] = { action: form.action, access: form.access }
		}
		return { kind: 'capabilities', capabilities }
	}

	/**
	 * Any one of two to `MAX_ANY_OF` distinct actions of the vocabulary, each held as a global grant, with nothing beside
	 * `app: true`: no `creates`, no `capabilities`, no scoped form. Sorted, so the order in the source keeps the digest.
	 */
	#anyOf(where: string, access: { readonly anyOf: readonly string[]; readonly app: true }): EndpointRequirement | null {
		const allowed = `{ anyOf: ['<action>', …], app: true }, two to ${MAX_ANY_OF} distinct actions`
		const listed: unknown = access.anyOf
		if (!hasExactKeys(access, ['anyOf', 'app']) || access.app !== true || !Array.isArray(listed)) {
			this.#problem(where, `access ${JSON.stringify(access)} is not the anyOf form (allowed: ${allowed}; it takes no other key)`)
			return null
		}
		const actions: string[] = listed.filter((action) => typeof action === 'string')
		if (actions.length !== listed.length || actions.length < 2 || actions.length > MAX_ANY_OF) {
			this.#problem(where, `access.anyOf lists ${listed.length === 1 ? 'one action' : `${listed.length} actions`} (allowed: ${allowed})`)
			return null
		}
		this.#unique(where, 'access.anyOf', actions)
		for (const action of actions) {
			this.#knownAction(where, action)
		}
		const [first, second, ...rest] = [...actions].sort()
		if (first === undefined || second === undefined) {
			return null
		}
		return { kind: 'anyOf', actions: [first, second, ...rest], access: { form: 'app' } }
	}

	#linkRequirement(where: string, access: LinkAccessDeclaration, mount: LinkMountDeclaration<SchemaShape>): EndpointRequirement | null {
		if (!hasExactKeys(access, ['action'])) {
			this.#problem(where, `access ${JSON.stringify(access)} is not a link access (allowed: { action: <one of the link's grants> })`)
			return null
		}
		if (!mount.grants.includes(access.action)) {
			this.#problem(where, `needs '${access.action}', which the link does not grant (grants: ${mount.grants.join(', ')})`)
		}
		return { kind: 'action', action: access.action, access: { form: 'on', dimension: mount.dimension, from: null } }
	}

	/** `'public'` is the anonymous `public-spa` row: no requirement at all. */
	#spaRequirement(where: string, access: SpaAccessDeclaration): EndpointRequirement | 'public' | null {
		if (hasExactKeys(access, ['public']) && 'public' in access && access.public === true) {
			return 'public'
		}
		if (hasExactKeys(access, ['member']) && 'member' in access && access.member === true) {
			return { kind: 'member' }
		}
		if (hasExactKeys(access, ['action', 'over']) && 'over' in access) {
			this.#knownAction(where, access.action)
			this.#knownDimension(where, access.over)
			return { kind: 'action', action: access.action, access: { form: 'over', dimension: access.over } }
		}
		if (hasExactKeys(access, ['action', 'app']) && 'app' in access && access.app === true) {
			this.#knownAction(where, access.action)
			return { kind: 'action', action: access.action, access: { form: 'app' } }
		}
		this.#problem(
			where,
			`access ${JSON.stringify(access)} is not an SPA access (allowed: { member: true }, { action, over }, { action, app: true } or { public: true })`,
		)
		return null
	}

	/** `from` must name a required string field of the input, which the framework removes before the handler. */
	#fromField(where: string, input: SchemaShape | null, from: string): void {
		const field = input?.type === 'object' ? input.fields[from] : undefined
		if (field === undefined || !isRequiredString(field)) {
			this.#problem(where, `access.from '${from}' is not a required string field of the input (allowed: a string, a string literal or an enum)`)
		}
	}

	#scopeBinding(where: string, field: string, value: string): ScopeBinding | null {
		if (value === APP_SCOPE) {
			return { kind: 'app' }
		}
		if (!Object.hasOwn(this.#contract.dimensions, value)) {
			this.#problem(where, `${field} '${value}' is neither '${APP_SCOPE}' nor a dimension of the contract`)
			return null
		}
		return { kind: 'dimension', dimension: value }
	}

	// ── Sections ────────────────────────────────────────────────────────────────────────────────

	/** The media types, the scan and the inline serving of a file kind: exact types, a scan that can vouch for each file. */
	#fileTypes(where: string, declared: Pick<FileKindDeclaration, 'types' | 'maxBytes' | 'scan' | 'inline'>): void {
		this.#unique(where, 'types', declared.types)
		for (const type of declared.types) {
			if (!MIME_TYPE.test(type)) {
				this.#problem(where, `'${type}' is not an exact media type (allowed: 'image/png'; no wildcards or parameters)`)
			}
		}
		if (declared.types.length === 0) {
			this.#problem(where, 'admits no media type (allowed: types: [<exact media types>])')
		}
		if (declared.scan !== undefined && typeof declared.scan !== 'boolean') {
			this.#problem(where, 'scan is true or false')
		}
		if (declared.inline !== undefined && typeof declared.inline !== 'boolean') {
			this.#problem(where, 'inline is true or false')
		}
		const shown = inlineFileTypes('inline-file')
		for (const type of declared.inline === true ? declared.types.filter((candidate) => !shown.includes(candidate)) : []) {
			this.#problem(
				where,
				`is served inline and admits '${type}', which a browser could run or render as a page (allowed: ${
					shown.join(', ')
				}; or leave out inline, so each file is an attachment)`,
			)
		}
		for (const type of declared.scan === true ? declared.types.filter((candidate) => FILE_LIMITS.unscannedTypes.includes(candidate)) : []) {
			this.#problem(
				where,
				`scans its files and admits '${type}', an archive the framework does not open, so no scan can vouch for its contents (allowed: application/zip, which the framework checks entry by entry)`,
			)
		}
		if (declared.scan === true && declared.maxBytes > FILE_LIMITS.maxScannedBytes) {
			this.#problem(
				where,
				`scans its files and admits ${declared.maxBytes} bytes per file; the scanner gives a clean verdict to at most ${FILE_LIMITS.maxScannedBytes} (allowed: maxBytes: ${FILE_LIMITS.maxScannedBytes} or less)`,
			)
		}
	}

	/** The file kinds (`c.files({ types, maxBytes, scan?, inline? })`), before the mounts that name them. */
	#readFileKinds(): Record<string, FileKindArtifact> {
		const kinds: Record<string, FileKindArtifact> = {}
		for (const [name, declared] of Object.entries(this.#contract.files)) {
			const where = `files '${name}'`
			if (name.startsWith(RESERVED_FILE_KIND_PREFIX)) {
				this.#problem(where, `is a file kind name the framework reserves (${RESERVED_FILE_KIND_PREFIX}*)`)
				continue
			}
			if (!this.#name(where, name) || !this.#kind(where, declared, 'file-kind', 'c.files({ types, maxBytes, scan? })')) {
				continue
			}
			if (declared.unknownOptions?.includes('owner') === true) {
				this.#problem(
					where,
					"is a file collection (owner, read, write, delete), which no longer exists: declare the kind c.files({ types, maxBytes, scan? }) and a table with a file column of it (files: { <column>: '<kind>' })",
				)
				continue
			}
			this.#options(where, 'fileKind', declared.unknownOptions)
			this.#positiveInteger(`${where} maxBytes`, declared.maxBytes)
			if (declared.maxBytes > PROCEDURE_LIMITS.maxFileBodyBytes) {
				this.#problem(
					where,
					`admits ${declared.maxBytes} bytes per file, more than the ${PROCEDURE_LIMITS.maxFileBodyBytes} bytes a request may carry (allowed: maxBytes: ${PROCEDURE_LIMITS.maxFileBodyBytes} or less)`,
				)
			}
			this.#fileTypes(where, declared)
			kinds[name] = {
				types: [...declared.types],
				maxBytes: declared.maxBytes,
				...(declared.scan === true ? { scan: true } : {}),
				...(declared.inline === true ? { inline: true } : {}),
			}
		}
		return kinds
	}

	/** A file kind the contract declares, by the name a file field, a file output or a file column gives. */
	#fileKind(where: string, kind: string): FileKindArtifact | null {
		const found = Object.hasOwn(this.#fileKinds, kind) ? this.#fileKinds[kind] : undefined
		if (found === undefined) {
			const declared = Object.keys(this.#fileKinds)
			this.#problem(
				where,
				`names the file kind '${kind}', which the contract does not declare (allowed: ${
					declared.length === 0 ? 'files: { <kind>: c.files({ types, maxBytes }) }' : declared.join(', ')
				})`,
			)
			return null
		}
		return found
	}

	#jobs(): Record<string, JobArtifact> {
		const jobs: Record<string, JobArtifact> = {}
		for (const [name, job] of Object.entries(this.#contract.jobs)) {
			const where = `job '${name}'`
			if (!this.#name(where, name) || !this.#kind(where, job, 'cron', "c.cron('<schedule>', { … })")) {
				continue
			}
			this.#job(where, job)
			this.#declare(where, `${JOB_SITE_PREFIX}${name}`, job.declared, { kind: 'job', readOnly: false, actions: job.actions })
			jobs[name] = {
				schedule: job.schedule,
				actions: [...job.actions],
				scope: { kind: 'app' },
				timeoutMs: this.#jobLimits(where, job.limits),
				retries: job.retries ?? CONTRACT_DEFAULTS.jobRetries,
			}
		}
		return jobs
	}

	/** A job's `limits`: its attempt's time only, since a job reads no body. */
	#jobLimits(where: string, value: unknown): number {
		if (value === undefined) {
			return JOB_LIMITS.timeoutMs
		}
		if (!isRecord(value)) {
			this.#problem(where, 'limits is not an object (allowed: limits: { timeoutMs? })')
			return JOB_LIMITS.timeoutMs
		}
		if (value['maxBytes'] !== undefined) {
			this.#problem(where, 'declares limits.maxBytes, and a job reads no body (allowed: limits: { timeoutMs? })')
		}
		this.#keys(`${where} limits`, value, ['maxBytes', 'timeoutMs'])
		return this.#bounded(where, 'limits.timeoutMs', value['timeoutMs'], JOB_LIMITS.timeoutMs, JOB_LIMITS.maxTimeoutMs, 'ms')
	}

	/** A job acts for the whole application: it holds its actions globally. */
	#job(where: string, job: CronDeclaration): void {
		this.#options(where, 'cron', job.unknownOptions)
		const fields = job.schedule.split(' ')
		if (fields.length !== 5 || !fields.every((field) => CRON_FIELD.test(field))) {
			this.#problem(where, `schedule '${job.schedule}' is not five cron fields separated by single spaces (allowed: '0 3 * * *')`)
		}
		this.#actionList(where, job.actions)
		if (job.retries !== undefined && (!Number.isInteger(job.retries) || job.retries < 0)) {
			this.#problem(where, `retries ${job.retries} is not a whole number of at least 0`)
		}
	}

	#exports(): Record<string, ExportArtifact> {
		const exports: Record<string, ExportArtifact> = {}
		for (const [name, declaration] of Object.entries(this.#contract.exports)) {
			const where = `export '${name}'`
			if (!this.#name(where, name) || !this.#kind(where, declaration, 'export', 'c.export({ … })')) {
				continue
			}
			const callers = this.#consumers(where, declaration)
			exports[name] = { version: declaration.version, consumers: [...declaration.consumers], audience: declaration.audience }
			if (callers === null) {
				continue
			}
			const source: EndpointSource = { kind: 'export', name }
			const base = exportBase(name, declaration.version)
			for (const [path, procedure] of procedures(declaration.procedures)) {
				const id = `${base}.${path}`
				if (procedure.type !== 'query') {
					this.#problem(`procedure '${id}'`, 'an export serves queries only (allowed: c.query)')
				}
				if (!('action' in procedure.access)) {
					// The consumer's key holds exactly the export's actions, so a `member` procedure would have none to hold.
					this.#problem(`procedure '${id}'`, 'an export procedure names its action (allowed: { action, over })')
				} else if ('app' in procedure.access) {
					this.#problem(
						`procedure '${id}'`,
						'an export procedure reads in one dimension (allowed: { action, over }, { action, in, from }, { action, on, from })',
					)
				}
				if (procedure.attachment !== undefined) {
					this.#problem(`procedure '${id}'`, 'an export answers its consumers JSON; an attachment() is for an RPC or a link procedure')
				}
				this.#readAction(`procedure '${id}'`, procedure.access)
				this.#procedure(source, id, joinPath(CONNECT_PREFIX, id), callers, procedure)
				this.#declare(`procedure '${id}'`, id, procedure.declared, { kind: 'export', readOnly: true })
			}
			const requirement = this.#descriptionRequirement(where, base)
			if (requirement !== null) {
				// The description a consumer vendors, behind the callers and the action of the procedures it describes.
				this.#row({
					id: base,
					source,
					kind: 'query',
					method: 'POST',
					path: joinPath(CONNECT_PREFIX, base),
					callers,
					requirement,
					admission: JSON_ADMISSION,
					input: null,
					output: null,
				})
			}
		}
		return exports
	}

	/**
	 * The requirement of an export's description: the one requirement its procedures share. A description shows every
	 * procedure, so it needs what each procedure needs; v1 exports declare one action, in one dimension, for all of them.
	 */
	#descriptionRequirement(where: string, base: string): EndpointRequirement | null {
		const requirements = this.#endpoints.filter((row) => row.id.startsWith(`${base}.`)).map((row) => row.requirement)
		const [first] = requirements
		if (first === undefined || first === null) {
			this.#problem(where, 'exports no procedure (allowed: procedures: { <name>: c.query({ … }) })')
			return null
		}
		const dimensionOf = (requirement: EndpointRequirement): string | null =>
			requirement.kind === 'action' && requirement.access.form !== 'app' ? requirement.access.dimension : null
		const dimension = dimensionOf(first)
		if (first.kind === 'action' && dimension === null) {
			// `#exports` refused the app form already: a description needs one dimension.
			return null
		}
		if (first.kind === 'capabilities' || first.kind === 'anyOf') {
			// `#exports` refused several capabilities and `anyOf` already: a consumer's key holds one action.
			return null
		}
		const description: EndpointRequirement = first.kind === 'member' || dimension === null
			? first
			: { kind: 'action', action: first.action, access: { form: 'over', dimension } }
		const same = requirements.every((requirement) =>
			requirement !== null && requirement.kind !== 'capabilities' && requirement.kind !== 'anyOf' && (requirement.kind === 'member'
				? description.kind === 'member'
				: description.kind === 'action' && requirement.action === description.action && dimensionOf(requirement) === dimension)
		)
		if (!same) {
			this.#problem(where, 'its procedures need different actions or dimensions (allowed: one action in one dimension for every procedure of an export)')
			return null
		}
		return description
	}

	/** An export runs read-only, so its action may not be one a table writes with, nor one that manages members. */
	#readAction(where: string, access: AccessDeclaration): void {
		if (!('action' in access)) {
			return
		}
		for (const [table, policy] of Object.entries(this.#tables)) {
			const { insert, update, delete: remove } = policy.actions
			if (access.action === insert || access.action === update || access.action === remove) {
				this.#problem(where, `'${access.action}' writes table '${table}'; an export reads only (allowed: a read action)`)
			}
		}
		for (const [dimension, declared] of Object.entries(this.#contract.dimensions)) {
			if (declared.members?.manage === access.action) {
				this.#problem(where, `'${access.action}' manages the members of '${dimension}'; an export reads only (allowed: a read action)`)
			}
		}
	}

	#consumers(where: string, declaration: ExportDeclaration<SchemaShape>): readonly [Caller, ...Caller[]] | null {
		this.#options(where, 'export', declaration.unknownOptions)
		this.#positiveInteger(`${where} version`, declaration.version)
		if (declaration.audience !== AUDIENCE) {
			this.#problem(where, `audience '${declaration.audience}' is not supported (allowed: '${AUDIENCE}')`)
		}
		this.#unique(where, 'consumers', declaration.consumers)
		for (const consumer of declaration.consumers) {
			if (!APP_ID.test(consumer) || consumer === this.#contract.app) {
				this.#problem(where, `consumer '${consumer}' is not another application's id`)
			}
		}
		if (declaration.consumers.length === 0) {
			this.#problem(where, 'names no consumer (allowed: consumers: [<application ids>]; there is no wildcard)')
			return null
		}
		const [first, ...rest] = declaration.consumers.map((consumer): Caller => `app:${consumer}`)
		return first === undefined ? null : [first, ...rest]
	}

	#imports(): Record<string, ImportArtifact> {
		const imports: Record<string, ImportArtifact> = {}
		const procedureIds = new Set(
			this.#endpoints.filter((row) => row.source.kind === 'mount' && (row.kind === 'query' || row.kind === 'mutation')).map((row) => row.id),
		)
		for (const [name, declaration] of Object.entries(this.#contract.imports)) {
			const where = `import '${name}'`
			if (!this.#name(where, name)) {
				continue
			}
			this.#import(where, name, declaration, procedureIds)
			imports[name] = {
				app: declaration.app,
				export: declaration.export,
				version: declaration.version,
				digest: declaration.digest,
				procedures: [...declaration.procedures],
				usedBy: [...declaration.usedBy],
				timeoutMs: declaration.timeoutMs ?? CONTRACT_DEFAULTS.importTimeoutMs,
			}
		}
		return imports
	}

	#import(where: string, name: string, declaration: ImportDeclaration, procedureIds: ReadonlySet<string>): void {
		this.#keys(where, declaration, IMPORT_FIELDS)
		if (!APP_ID.test(declaration.app) || declaration.app === this.#contract.app) {
			this.#problem(where, `app '${declaration.app}' is not another application's id`)
		}
		this.#name(`${where} export`, declaration.export)
		this.#positiveInteger(`${where} version`, declaration.version)
		if (!DIGEST.test(declaration.digest)) {
			this.#problem(where, `digest '${declaration.digest}' is not the snapshot's digest (allowed: 'sha256:<hex>', as fabrika connect add writes it)`)
		}
		if (declaration.procedures.length === 0) {
			this.#problem(where, 'imports no procedure (allowed: procedures: [<names of the export>])')
		}
		this.#unique(where, 'procedures', declaration.procedures)
		if (declaration.usedBy.length === 0) {
			this.#problem(where, 'is used by no endpoint (allowed: usedBy: [<procedure ids of this contract>])')
		}
		this.#unique(where, 'usedBy', declaration.usedBy)
		for (const id of declaration.usedBy) {
			if (!procedureIds.has(id)) {
				this.#problem(where, `usedBy '${id}' is not a procedure of this contract (allowed: an id such as 'api.products.show')`)
			}
		}
		for (const id of this.#connected.get(name) ?? []) {
			if (!declaration.usedBy.includes(id)) {
				this.#problem(where, `is not used by '${id}', which declares connect: ['${name}'] (allowed: usedBy naming every endpoint that connects)`)
			}
		}
		if (declaration.timeoutMs !== undefined) {
			this.#positiveInteger(`${where} timeoutMs`, declaration.timeoutMs)
			if (declaration.timeoutMs > CONNECT_LIMITS.maxTimeoutMs) {
				this.#problem(where, `timeoutMs ${declaration.timeoutMs} is above the ${CONNECT_LIMITS.maxTimeoutMs} ms every connector call is bounded by`)
			}
		}
	}

	#csp(declaration: CspDeclaration): CspExtensions {
		this.#keys('csp', declaration, CSP_FIELDS)
		const scriptSrc = this.#cspSources('csp scriptSrc', this.#withChallengeOrigins('scriptSrc', declaration.scriptSrc ?? []))
		const frameSrc = this.#cspSources('csp frameSrc', this.#withChallengeOrigins('frameSrc', declaration.frameSrc ?? []))
		const styleSrc = this.#cspSources('csp styleSrc', declaration.styleSrc ?? [])
		const fontSrc = this.#cspSources('csp fontSrc', declaration.fontSrc ?? [])
		const camera = this.#cspFeature('csp camera', declaration.camera)
		const wasm = this.#cspFeature('csp wasm', declaration.wasm)
		return {
			connectSrc: this.#cspSources('csp connectSrc', declaration.connectSrc ?? []),
			imgSrc: this.#cspSources('csp imgSrc', declaration.imgSrc ?? []),
			frameAncestors: this.#cspSources('csp frameAncestors', declaration.frameAncestors ?? []),
			...(scriptSrc.length === 0 ? {} : { scriptSrc }),
			...(frameSrc.length === 0 ? {} : { frameSrc }),
			...(styleSrc.length === 0 ? {} : { styleSrc }),
			...(fontSrc.length === 0 ? {} : { fontSrc }),
			...this.#challengeWorkers(),
			...(camera === undefined ? {} : { camera }),
			...(wasm === undefined ? {} : { wasm }),
		}
	}

	/** A browser capability the contract opts into: `{ purpose }`, which the approval shows. */
	#cspFeature(where: string, declared: CspFeature | undefined): CspFeature | undefined {
		if (declared === undefined) {
			return undefined
		}
		if (typeof declared !== 'object' || declared === null) {
			this.#problem(where, `${JSON.stringify(declared) ?? 'a value'} is not a declaration (allowed: { purpose: '…' })`)
			return undefined
		}
		this.#keys(where, declared, ['purpose'])
		this.#nonEmpty(`${where} purpose`, declared.purpose)
		return { purpose: declared.purpose }
	}

	/** `blob:` for workers, when a challenge provider's widget starts its own; the contract never declares it. */
	#challengeWorkers(): Pick<CspExtensions, 'workerSrc'> {
		const providers = [...new Set(this.#challenges.map((challenge) => challenge.provider))].sort()
		const needing = providers.filter((provider) => CHALLENGE_ORIGINS[provider].workerSrc.length > 0)
		if (needing.length === 0) {
			return {}
		}
		const sites = this.#challenges.filter((challenge) => needing.includes(challenge.provider)).map((challenge) => `'${challenge.site}'`).sort()
		const purpose = `the workers of the ${needing.join(' and ')} challenge of ${sites.join(', ')}`
		return { workerSrc: [{ origin: WORKER_BLOB_SOURCE, purpose }] }
	}

	/** The declared sources, plus each fixed origin a challenge provider loads that the contract does not name itself. */
	#withChallengeOrigins(directive: 'scriptSrc' | 'frameSrc', declared: readonly CspSource[]): CspSource[] {
		const sources = [...declared]
		for (const provider of new Set(this.#challenges.map((challenge) => challenge.provider))) {
			const sites = this.#challenges.filter((challenge) => challenge.provider === provider).map((challenge) => challenge.site).sort()
			for (const origin of CHALLENGE_ORIGINS[provider][directive]) {
				if (!sources.some((source) => source.origin === origin)) {
					sources.push({ origin, purpose: `the ${provider} challenge of ${sites.map((site) => `'${site}'`).join(', ')}` })
				}
			}
		}
		return sources
	}

	#cspSources(where: string, sources: readonly CspSource[]): CspSource[] {
		if (sources.length > MAX_CSP_ORIGINS) {
			this.#problem(where, `${sources.length} origins exceed the limit of ${MAX_CSP_ORIGINS}`)
		}
		for (const source of sources) {
			this.#keys(where, source, ['origin', 'purpose'])
			if (!isPolicyOrigin(source.origin)) {
				this.#problem(where, `'${source.origin}' is not an https origin (allowed: 'https://maps.example.com', no path or wildcard)`)
			}
			this.#nonEmpty(`${where} '${source.origin}' purpose`, source.purpose)
		}
		this.#unique(where, 'origins', sources.map((source) => source.origin))
		return sources.map((source) => ({ origin: source.origin, purpose: source.purpose }))
	}

	/** An RPC mount's promise to its callers; `unchecked` when it makes none. */
	#compatibility(where: string, value: unknown): 'backward' | 'unchecked' {
		if (value === undefined || value === 'unchecked' || value === 'backward') {
			return value ?? 'unchecked'
		}
		this.#problem(where, `compatibility ${JSON.stringify(value)} is not a promise (allowed: compatibility: 'backward' or 'unchecked')`)
		return 'unchecked'
	}

	// ── Declared reach ──────────────────────────────────────────────────────────────────────────

	/**
	 * What a site of the staged kit declares off the paved road, parsed: the static reader copies it from source
	 * unchecked. A site that declares anything is recorded under `site`; a read-only site declares only `'read'`.
	 */
	#declare(where: string, site: string, value: unknown, place: DeclaringSite): void {
		if (value === undefined) {
			return
		}
		this.#kit = true
		if (!isRecord(value)) {
			this.#problem(where, `declares its reach as something other than an object (allowed: ${DECLARED_ALLOWED})`)
			return
		}
		for (const key of Object.keys(value)) {
			if (!DECLARED_FIELDS.some((field) => field === key)) {
				this.#problem(where, `'${key}' is not a declared field (allowed: ${DECLARED_ALLOWED})`)
			}
		}
		const workload = place.kind === 'rpc' ? place.actions : null
		if (workload !== null) {
			for (const field of ['sql', 'unscoped', 'connect', 'issues', 'binds'] as const) {
				if (value[field] !== undefined) {
					this.#problem(where, `is public and declares ${field}: a public procedure reaches its actions only (allowed: kicks, signs)`)
				}
			}
		}
		const mailer = this.#mailer(where, value['mailer'], place)
		const kicks = this.#kicks(where, value['kicks'], place)
		const binds = this.#binds(where, value['binds'], place)
		const signs = this.#signs(where, value['signs'], place)
		const egress = this.#egress(where, value['egress'], place)
		const clientCertificates = this.#clientCertificates(where, value['clientCertificates'], egress, value['egress'] !== undefined)
		const services = this.#siteServices(where, site, value['services'], place)
		const signsOut = this.#signsOut(where, value['signsOut'])
		const reach: DeclaredReach = {
			sql: this.#sqlMode(where, value['sql'], place.readOnly),
			unscoped: this.#unscoped(where, value['unscoped'], place.readOnly),
			connect: place.kind === 'rpc' ? this.#connect(where, site, value['connect']) : [],
			issues: place.kind === 'rpc'
				? this.#issues(where, value['issues'], place.access)
				: place.kind === 'job'
				? this.#jobIssues(where, value['issues'], place.actions)
				: null,
			...(mailer === undefined ? {} : { mailer }),
			...(workload === null || workload.length === 0 ? {} : { actions: workload }),
			...(kicks.length === 0 ? {} : { kicks }),
			...(binds === undefined ? {} : { binds }),
			...(signs.length === 0 ? {} : { signs }),
			...(egress === null ? {} : { egress }),
			...(clientCertificates === null ? {} : { clientCertificates }),
			...(services.length === 0 ? {} : { services }),
			...(signsOut === undefined ? {} : { signsOut }),
		}
		if (place.kind !== 'rpc') {
			this.#rpcOnly(where, 'connect', value['connect'])
		}
		if (place.kind !== 'rpc' && place.kind !== 'job' && value['issues'] !== undefined) {
			this.#problem(where, 'declares issues, which only an endpoint of an RPC mount or a cron job declares')
		}
		if (
			reach.sql !== null || Object.keys(reach.unscoped).length > 0 || reach.connect.length > 0 || reach.issues !== null
			|| reach.mailer !== undefined || reach.actions !== undefined || reach.kicks !== undefined || reach.binds !== undefined
			|| reach.signs !== undefined || reach.egress !== undefined || reach.clientCertificates !== undefined || reach.services !== undefined
			|| reach.signsOut !== undefined
		) {
			this.#declared[site] = reach
		}
	}

	/**
	 * A relay's site in `declared`, always recorded: its workload's actions, and what its handler calls out to. A relay
	 * declares nothing else off the road: its handler has no data, and its steps reach only their actions.
	 */
	#declareRelay(where: string, site: string, value: unknown, actions: readonly string[]): void {
		this.#kit = true
		const place: DeclaringSite = { kind: 'relay', readOnly: false }
		let egress: DeclaredEgress | null = null
		let clientCertificates: Readonly<Record<string, ClientCertificateVariables>> | null = null
		if (value !== undefined && !isRecord(value)) {
			this.#problem(
				where,
				"declares its reach as something other than an object (allowed: egress: ['https://<host>' | 'https://*.<domain>'], clientCertificates)",
			)
		} else if (value !== undefined) {
			for (const key of Object.keys(value)) {
				if (key === 'egress' || key === 'clientCertificates') continue
				this.#problem(
					where,
					DECLARED_FIELDS.some((field) => field === key)
						? `declares ${key}, which a relay never does: its handler reaches only its egress, and its steps only its actions`
						: `'${key}' is not a declared field of a relay (allowed: egress, clientCertificates)`,
				)
			}
			egress = this.#egress(where, value['egress'], place)
			clientCertificates = this.#clientCertificates(where, value['clientCertificates'], egress, value['egress'] !== undefined)
		}
		this.#declared[site] = {
			sql: null,
			unscoped: {},
			connect: [],
			issues: null,
			...(actions.length === 0 ? {} : { actions: [...actions] }),
			...(egress === null ? {} : { egress }),
			...(clientCertificates === null ? {} : { clientCertificates }),
		}
	}

	/** The site's sign-out reach; `signOutProblems` then checks which site may carry it. */
	#signsOut(where: string, value: unknown): SignOutReach | undefined {
		const reach = SIGN_OUT_REACHES.find((known) => known === value)
		if (value !== undefined && reach === undefined) {
			this.#problem(where, `signsOut ${JSON.stringify(value)} is no reach ${SIGNS_OUT_ALLOWED}`)
		}
		return reach
	}

	#sqlMode(where: string, value: unknown, readOnly: boolean): DeclaredReach['sql'] {
		if (value === undefined) {
			return null
		}
		if (value !== 'read' && value !== 'write') {
			this.#problem(where, `sql ${JSON.stringify(value)} is not a mode (allowed: sql: 'read' or 'write')`)
			return null
		}
		if (readOnly && value === 'write') {
			this.#problem(where, "declares sql: 'write', and it runs read-only (allowed: sql: 'read')")
		}
		return value
	}

	#unscoped(where: string, value: unknown, readOnly: boolean): DeclaredReach['unscoped'] {
		if (value === undefined) {
			return {}
		}
		if (!isRecord(value)) {
			this.#problem(where, "unscoped is not an object of tables (allowed: unscoped: { <table>: 'read' | 'write' })")
			return {}
		}
		const unscoped: Record<string, 'read' | 'write'> = {}
		for (const [table, mode] of Object.entries(value)) {
			if (table.startsWith(FRAMEWORK_TABLE_PREFIX)) {
				this.#problem(where, `unscoped '${table}' is a table the framework keeps; ${FRAMEWORK_TABLE_PREFIX}* is reserved`)
			} else if (!Object.hasOwn(this.#tables, table)) {
				this.#problem(where, `unscoped '${table}' is not a table of src/db/tables.ts${suggestion(table, Object.keys(this.#tables))}`)
			}
			if (mode !== 'read' && mode !== 'write') {
				this.#problem(where, `unscoped '${table}' has the mode ${JSON.stringify(mode)} (allowed: 'read' or 'write')`)
				continue
			}
			if (readOnly && mode === 'write') {
				this.#problem(where, `declares unscoped '${table}': 'write', and it runs read-only (allowed: 'read')`)
			}
			const policy = Object.hasOwn(this.#tables, table) ? this.#tables[table] : undefined
			if (mode === 'write' && policy?.confers !== undefined) {
				this.#problem(where, `declares unscoped '${table}': 'write', and its rows confer a relation: write them through a capability`)
			}
			if (mode === 'write' && policy?.view === true) {
				this.#problem(where, `declares unscoped '${table}': 'write', and no site writes a view: its rows come from the tables it reads (allowed: 'read')`)
			} else if (mode === 'write' && policy?.scope.mode === 'reference') {
				this.#problem(
					where,
					`declares unscoped '${table}': 'write', and no site writes a reference table: its rows come from a migration (allowed: 'read')`,
				)
			}
			unscoped[table] = mode
		}
		return unscoped
	}

	#connect(where: string, site: string, value: unknown): string[] {
		if (value === undefined) {
			return []
		}
		if (!Array.isArray(value) || !value.every((name) => typeof name === 'string')) {
			this.#problem(where, "connect is not a list of import names (allowed: connect: ['<import>'])")
			return []
		}
		const names: string[] = value.filter((name) => typeof name === 'string')
		this.#unique(where, 'connect', names)
		for (const name of names) {
			if (!Object.hasOwn(this.#contract.imports, name)) {
				this.#problem(where, `connect '${name}' is not an import of the application${suggestion(name, Object.keys(this.#contract.imports))}`)
			}
			this.#connected.set(name, [...(this.#connected.get(name) ?? []), site])
		}
		return names
	}

	/** The link mount `issues` names, or null after a problem; `undefined` when the site declares none. */
	#issuedMount(where: string, value: unknown): { readonly name: string; readonly mount: LinkMountDeclaration<SchemaShape> | null } | null | undefined {
		if (value === undefined) {
			return undefined
		}
		if (typeof value !== 'string') {
			this.#problem(where, "issues is not a link mount's name (allowed: issues: '<link mount>')")
			return null
		}
		const mount = Object.hasOwn(this.#contract.mounts, value) ? this.#contract.mounts[value] : undefined
		if (mount?.kind !== 'link') {
			this.#problem(where, `issues '${value}', which is not a link mount of the contract`)
			return { name: value, mount: null }
		}
		return { name: value, mount }
	}

	/**
	 * A job issues the links of a mount when its actions hold the mount's `issuedBy` and every grant: IAM checks the same
	 * against the job's declaration, app-wide, so the job issues for any object of the mount's dimension.
	 */
	#jobIssues(where: string, value: unknown, actions: readonly string[]): string | null {
		const issued = this.#issuedMount(where, value)
		if (issued === undefined || issued === null) {
			return null
		}
		const { name, mount } = issued
		const missing = mount === null ? [] : [mount.issuedBy, ...mount.grants].filter((action) => !actions.includes(action))
		if (missing.length > 0) {
			this.#problem(where, `issues '${name}', whose links need ${missing.map((action) => `'${action}'`).join(', ')} among the job's actions`)
		}
		return name
	}

	/** `issues` names a link mount whose links this endpoint's own capability can issue: its action on its dimension. */
	#issues(where: string, value: unknown, access: AccessDeclaration): string | null {
		const issued = this.#issuedMount(where, value)
		if (issued === undefined || issued === null) {
			return null
		}
		const { name, mount } = issued
		if (mount === null) {
			return name
		}
		const target = 'on' in access ? access.on : 'in' in access ? access.in : null
		if (target !== mount.dimension || !('action' in access) || access.action !== mount.issuedBy) {
			this.#problem(
				where,
				`issues '${name}', whose links a '${mount.issuedBy}' capability on a '${mount.dimension}' issues (allowed: access: { action: '${mount.issuedBy}', on: '${mount.dimension}', from })`,
			)
		}
		return name
	}

	/**
	 * The webhook whose bindings a credentialed mutation of an RPC mount creates and removes: a webhook of this contract.
	 * `undefined` when it declares none or after a problem.
	 */
	#binds(where: string, value: unknown, place: DeclaringSite): string | undefined {
		if (value === undefined) {
			return undefined
		}
		if (place.kind !== 'rpc' || place.readOnly || place.actions !== null) {
			// A public procedure is refused with the other reach it may not declare.
			if (place.kind !== 'rpc' || place.actions === null) {
				this.#problem(where, 'declares binds, which only a credentialed mutation of an RPC mount declares')
			}
			return undefined
		}
		const mounts = this.#contract.mounts
		const webhook = typeof value === 'string' && Object.hasOwn(mounts, value) ? mounts[value] : undefined
		if (typeof value !== 'string' || webhook?.kind !== 'webhook') {
			const names = Object.entries(mounts).filter(([, mount]) => mount.kind === 'webhook').map(([name]) => name)
			this.#problem(
				where,
				`binds ${JSON.stringify(value)} is not a webhook of the contract (webhooks: ${names.length === 0 ? 'none' : names.join(', ')})${
					typeof value === 'string' ? suggestion(value, names) : ''
				}`,
			)
			return undefined
		}
		return value
	}

	/**
	 * The token purposes a site signs (`ctx.tokens.sign`): a procedure of an RPC mount, a webhook or a job, never an export
	 * or a link procedure. Each names a purpose of `defineApp`'s options, once; `[]` when it declares none or after a problem.
	 */
	#signs(where: string, value: unknown, place: DeclaringSite): string[] {
		if (value === undefined) {
			return []
		}
		if (place.kind === 'export' || place.kind === 'link') {
			this.#problem(
				where,
				`declares signs, which ${
					place.kind === 'export' ? 'an export procedure' : 'a link procedure'
				} never does: a procedure of an RPC mount, a webhook or a job signs`,
			)
			return []
		}
		if (!Array.isArray(value) || value.length === 0 || !value.every((purpose) => typeof purpose === 'string')) {
			this.#problem(where, "signs is not a list of token purposes (allowed: signs: ['<token purpose>'])")
			return []
		}
		const purposes: string[] = value.filter((purpose) => typeof purpose === 'string')
		this.#unique(where, 'signs', purposes)
		for (const purpose of purposes) {
			this.#knownPurpose(where, purpose)
		}
		return [...new Set(purposes)].sort()
	}

	/**
	 * The HTTPS origins a site's code calls: a credentialed procedure of an RPC mount, a webhook or a job, never a public,
	 * export or link procedure. Each is an exact origin or a one-label pattern (`parseEgressEntry`), once. Or `'public'`,
	 * every public host (ADR-0075), which only a cron job declares: it calls outside any transaction, and its schedule,
	 * not a caller, decides when. `null` when it declares none or after a problem.
	 */
	// ── Private services ────────────────────────────────────────────────────────────────────────

	/** The contract's `services` section, parsed (ADR-0097): each service within `serviceProblem`'s bounds, at most `MAX_SERVICES`. */
	#readServices(): Record<string, ServiceArtifact> {
		const value = this.#contract.services
		if (value === undefined) {
			return {}
		}
		if (!isRecord(value)) {
			this.#problem('services', `is not an object of services (allowed: ${SERVICE_ALLOWED})`)
			return {}
		}
		const names = Object.keys(value)
		if (names.length > MAX_SERVICES) {
			this.#problem('services', `declares ${names.length} services (allowed: at most ${MAX_SERVICES} in this version)`)
		}
		const services: Record<string, ServiceArtifact> = {}
		for (const [name, declared] of Object.entries(value)) {
			const service = this.#service(`service '${name}'`, declared)
			if (service === null) {
				continue
			}
			const problem = serviceProblem(name, service)
			if (problem === null) {
				services[name] = { ...service, egress: [...service.egress].sort() }
			} else {
				this.#problem(`service '${name}'`, problem)
			}
		}
		return services
	}

	/** One service as written, with each optional field normalized, or `null` after a problem with its form. */
	#service(where: string, value: unknown): ServiceArtifact | null {
		if (!isRecord(value)) {
			this.#problem(where, `is not an object (allowed: ${SERVICE_ALLOWED})`)
			return null
		}
		for (const key of Object.keys(value)) {
			if (!SERVICE_FIELDS.some((field) => field === key)) {
				this.#problem(where, `'${key}' is not a service field (allowed: ${SERVICE_FIELDS.join(', ')})`)
			}
		}
		const { image, port, vcpu, memoryMib, maxInstances, egress } = value
		const strings = egress === undefined ? [] : Array.isArray(egress) ? egress.filter((origin) => typeof origin === 'string') : null
		if (typeof image !== 'string') {
			this.#problem(where, "has no image (allowed: image: 'docker.io/<namespace>/<repository>@sha256:<digest>')")
		} else if (typeof port !== 'number' || typeof maxInstances !== 'number') {
			this.#problem(where, 'needs a port and maxInstances, each a number')
		} else if ((vcpu !== undefined && typeof vcpu !== 'number') || (memoryMib !== undefined && typeof memoryMib !== 'number')) {
			this.#problem(where, 'has a vcpu or memoryMib that is not a number')
		} else if (strings === null || (Array.isArray(egress) && strings.length !== egress.length)) {
			this.#problem(where, "has an egress that is not a list of origins (allowed: egress: ['https://api.example.com'])")
		} else {
			return {
				image,
				port,
				vcpu: typeof vcpu === 'number' ? vcpu : null,
				memoryMib: typeof memoryMib === 'number' ? memoryMib : null,
				maxInstances,
				egress: strings,
			}
		}
		return null
	}

	/**
	 * The services a site calls (`ctx.services`), each one the contract declares. Only a site that runs as the
	 * application calls one: a credentialed procedure, a webhook or a job, never a public, link or export procedure.
	 */
	#siteServices(where: string, site: string, value: unknown, place: DeclaringSite): string[] {
		if (value === undefined) {
			return []
		}
		const refusedBy = place.kind === 'export'
			? 'an export procedure'
			: place.kind === 'link'
			? 'a link procedure'
			: place.kind === 'rpc' && place.actions !== null
			? 'a public procedure'
			: null
		if (refusedBy !== null) {
			this.#problem(where, `declares services, which ${refusedBy} never does: a credentialed procedure, a webhook or a job calls a service`)
			return []
		}
		if (!Array.isArray(value) || value.length === 0 || !value.every((name) => typeof name === 'string')) {
			this.#problem(where, "services is not a list of service names (allowed: services: ['<service>'])")
			return []
		}
		const names: string[] = value.filter((name) => typeof name === 'string')
		this.#unique(where, 'services', names)
		const declared = isRecord(this.#contract.services) ? Object.keys(this.#contract.services) : []
		for (const name of names) {
			if (!declared.includes(name)) {
				this.#problem(where, `services '${name}' is not a service of the contract${suggestion(name, declared)}`)
			}
			this.#calling.set(name, [...(this.#calling.get(name) ?? []), site])
		}
		return [...new Set(names)].sort()
	}

	/** Every declared service is called by a site of the staged kit; a `defineContract` contract declares none. */
	#checkServicesCalled(): void {
		for (const name of Object.keys(this.#services)) {
			if (!this.#kit) {
				this.#problem(
					`service '${name}'`,
					'is declared by a contract without the staged kit, whose sites cannot call it (allowed: app.contract of defineApp)',
				)
			} else if (!this.#calling.has(name)) {
				this.#problem(`service '${name}'`, "is called by no site (allowed: services: ['" + name + "'] on the procedure, webhook or job that calls it)")
			}
		}
	}

	#egress(where: string, value: unknown, place: DeclaringSite): DeclaredEgress | null {
		if (value === undefined) {
			return null
		}
		const refusedBy = place.kind === 'export'
			? 'an export procedure'
			: place.kind === 'link'
			? 'a link procedure'
			: place.kind === 'rpc' && place.actions !== null
			? 'a public procedure'
			: null
		if (refusedBy !== null) {
			this.#problem(where, `declares egress, which ${refusedBy} never does: a credentialed procedure, a webhook or a job calls out`)
			return null
		}
		if (value === PUBLIC_EGRESS) {
			if (place.kind !== 'job') {
				this.#problem(
					where,
					`declares egress: '${PUBLIC_EGRESS}', which only a cron job declares: a procedure or a webhook names its origins (allowed: egress: ['https://api.example.com'])`,
				)
				return null
			}
			return PUBLIC_EGRESS
		}
		if (!Array.isArray(value) || value.length === 0 || !value.every((origin) => typeof origin === 'string')) {
			this.#problem(
				where,
				place.kind === 'job'
					? "egress is not a list of origins or 'public' (allowed: egress: ['https://api.example.com'] or egress: 'public')"
					: "egress is not a list of origins (allowed: egress: ['https://api.example.com'])",
			)
			return null
		}
		const origins: string[] = value.filter((origin) => typeof origin === 'string')
		if (origins.length > MAX_EGRESS_ORIGINS) {
			this.#problem(
				where,
				`${origins.length} egress origins exceed the limit of ${MAX_EGRESS_ORIGINS}${
					place.kind === 'job' ? " (a cron job that calls the websites its operators name declares egress: 'public')" : ''
				}`,
			)
		}
		for (const origin of origins) {
			const parsed = parseEgressEntry(origin)
			if (!parsed.ok) {
				this.#problem(where, `egress '${origin}' ${parsed.problem} (allowed: 'https://api.example.com' or 'https://*.example.com')`)
			}
		}
		this.#unique(where, 'egress', origins)
		return [...new Set(origins)].sort()
	}

	/**
	 * The client certificate a site presents to an exact origin of its `egress` (ADR-0093), keyed by that origin: the
	 * application variables that hold its certificate, key, and optionally the key's passphrase and the origin's own CA,
	 * never their values. `null` when it declares none or after a problem; when the site's own `egress` was refused
	 * (`egressDeclared` with no `egress`), that problem is not repeated here.
	 */
	#clientCertificates(
		where: string,
		value: unknown,
		egress: DeclaredEgress | null,
		egressDeclared: boolean,
	): Readonly<Record<string, ClientCertificateVariables>> | null {
		if (value === undefined) {
			return null
		}
		const allowed = "clientCertificates: { 'https://<host>': { cert: '<VARIABLE>', key: '<VARIABLE>', passphrase?: '<VARIABLE>', ca?: '<VARIABLE>' } }"
		if (!isRecord(value) || Object.keys(value).length === 0) {
			this.#problem(where, `clientCertificates is not an object of origins (allowed: ${allowed})`)
			return null
		}
		if (egress === PUBLIC_EGRESS) {
			this.#problem(
				where,
				"declares clientCertificates beside egress: 'public', which presents no client certificate (allowed: an exact origin it lists)",
			)
			return null
		}
		if (egress === null && egressDeclared) {
			return null
		}
		const certificates: Record<string, ClientCertificateVariables> = {}
		for (const [origin, variables] of Object.entries(value)) {
			const at = `${where} clientCertificates '${origin}'`
			if (!isRecord(variables)) {
				this.#problem(where, `clientCertificates '${origin}' is not an object of application variables (allowed: ${allowed})`)
				continue
			}
			this.#keys(at, variables, CLIENT_CERTIFICATE_FIELDS)
			const field = (name: string): string | undefined | null => {
				const variable: unknown = variables[name]
				return variable === undefined || typeof variable === 'string' ? variable : null
			}
			const cert = field('cert')
			const key = field('key')
			const passphrase = field('passphrase')
			const ca = field('ca')
			if (typeof cert !== 'string' || typeof key !== 'string' || passphrase === null || ca === null) {
				this.#problem(where, `clientCertificates '${origin}' needs cert and key, each the name of an application variable (allowed: ${allowed})`)
				continue
			}
			const declared: ClientCertificateVariables = {
				cert,
				key,
				...(passphrase === undefined ? {} : { passphrase }),
				...(ca === undefined ? {} : { ca }),
			}
			const problem = clientCertificateProblem(egress ?? undefined, origin, declared)
			if (problem !== null) {
				this.#problem(where, `clientCertificates ${problem}`)
				continue
			}
			// The runtime scrubs an application variable from reports and logs by its name alone.
			const unscrubbed = [key, passphrase].find((variable) => variable !== undefined && !isSecretVariableName(variable))
			if (unscrubbed !== undefined) {
				this.#problem(
					where,
					`clientCertificates '${origin}' keeps its key or passphrase in ${unscrubbed}, a name the runtime does not scrub from reports and logs (name it as a secret, such as PARTNER_TLS_KEY or PARTNER_TLS_PASSPHRASE)`,
				)
				continue
			}
			certificates[origin] = declared
		}
		return Object.keys(certificates).length === 0 ? null : certificates
	}

	/**
	 * The cron jobs a site may kick (`ctx.kick`): a mutation of an RPC or link mount, a webhook or a job, never a site
	 * that runs read-only. Each names a cron job of the contract, once; `[]` when it declares none or after a problem.
	 */
	#kicks(where: string, value: unknown, place: DeclaringSite): string[] {
		if (value === undefined) {
			return []
		}
		if (place.kind === 'export' || place.readOnly) {
			this.#problem(where, 'declares kicks, and it runs read-only: only a mutation, a webhook or a job kicks a job')
			return []
		}
		if (!Array.isArray(value) || value.length === 0 || !value.every((name) => typeof name === 'string')) {
			this.#problem(where, "kicks is not a list of cron jobs (allowed: kicks: ['<cron job>'])")
			return []
		}
		const names: string[] = value.filter((name) => typeof name === 'string')
		this.#unique(where, 'kicks', names)
		for (const name of names) {
			this.#kickedJob(where, name)
		}
		return [...new Set(names)]
	}

	/**
	 * The kick edges between jobs are acyclic: a job never kicks itself, directly or around a cycle, so one run never
	 * starts an unbounded chain of runs.
	 */
	#checkKickCycles(): void {
		const edges = new Map<string, readonly string[]>()
		for (const [site, reach] of Object.entries(this.#declared)) {
			if (site.startsWith(JOB_SITE_PREFIX) && reach.kicks !== undefined) {
				edges.set(site.slice(JOB_SITE_PREFIX.length), reach.kicks)
			}
		}
		const done = new Set<string>()
		const visit = (job: string, path: readonly string[]): void => {
			if (path.includes(job)) {
				this.#problem(`job '${job}'`, `kicks itself around the cycle ${[...path.slice(path.indexOf(job)), job].join(' → ')}`)
				return
			}
			if (done.has(job)) return
			for (const next of edges.get(job) ?? []) {
				visit(next, [...path, job])
			}
			done.add(job)
		}
		for (const job of [...edges.keys()].sort()) {
			visit(job, [])
		}
	}

	/** The mail transport a cron job reaches; `undefined` when it declares none or after a problem. */
	#mailer(where: string, value: unknown, place: DeclaringSite): JobMailer | undefined {
		if (value === undefined) {
			return undefined
		}
		if (place.kind !== 'job') {
			this.#problem(where, 'declares mailer, which only a cron job declares')
			return undefined
		}
		const mailer = JOB_MAILERS.find((transport) => transport === value)
		if (mailer === undefined) {
			this.#problem(where, `mailer ${JSON.stringify(value)} is not a transport (allowed: mailer: 'installation' or 'own')`)
		}
		return mailer
	}

	/** `connect` calls another application on behalf of a person, so only an RPC endpoint declares it. */
	#rpcOnly(where: string, field: 'connect', value: unknown): void {
		if (value !== undefined) {
			this.#problem(where, `declares ${field}, which only an endpoint of an RPC mount declares`)
		}
	}

	// ── Table policies ──────────────────────────────────────────────────────────────────────────

	#checkTables(): Record<string, TablePolicyArtifact> {
		const owners = new Map<string, string>()
		const tables: Record<string, TablePolicyArtifact> = {}
		for (const [name, table] of Object.entries(this.#tables)) {
			const where = `table '${name}'`
			const { read, insert, update, delete: remove, appRead = [], appCount = [] } = table.actions
			const readAny = read === READ_ANY
			if (readAny && table.scope.mode !== 'app') {
				this.#problem(where, `is read with '${READ_ANY}', which only an application table is; name its read actions`)
			}
			for (const action of [readAny ? null : read, insert, update, remove].flatMap(tableActions).concat(appRead, appCount)) {
				this.#knownAction(where, action)
			}
			const scope = table.scope
			if (scope.mode === 'dimension') {
				const dimension = this.#contract.dimensions[scope.dimension]
				if (dimension === undefined) {
					this.#problem(where, `is scoped by '${scope.dimension}', which is not a dimension of the contract`)
				} else if ((dimension.in ?? null) !== (scope.container?.dimension ?? null)) {
					this.#problem(
						where,
						`lies in '${scope.container?.dimension ?? 'nothing'}', but the contract puts '${scope.dimension}' in '${dimension.in ?? 'nothing'}'`,
					)
				}
				const owner = owners.get(scope.dimension)
				if (owner !== undefined) {
					this.#problem(where, `dimension '${scope.dimension}' is already owned by table '${owner}'`)
				}
				owners.set(scope.dimension, name)
			} else if (scope.mode === 'child') {
				if (this.#tables[scope.parent]?.scope.mode !== 'dimension') {
					this.#problem(where, `its parent '${scope.parent}' is not a table with a dimension scope`)
				}
			} else if (scope.mode === 'inbox') {
				this.#problem(
					where,
					`is a form inbox, and no form fills one any more: make it an application table (scope: { app: '<why>' }) a public procedure inserts into`,
				)
			}
			for (const [column, kind] of Object.entries(table.files ?? {})) {
				this.#fileKind(`${where} files.${column}`, kind)
			}
			tables[name] = table
		}
		return tables
	}

	// ── Shared checks ───────────────────────────────────────────────────────────────────────────

	#problem(where: string, problem: string): void {
		this.#problems.add(where, problem)
	}

	#options(where: string, builder: Builder, unknown: readonly string[] | undefined): void {
		const fields = BUILDER_FIELDS[builder]
		const call = builder === 'procedure'
			? 'c.query and c.mutation'
			: builder === 'attachment'
			? 'attachment()'
			: builder === 'relay' || builder === 'step'
			? `app.${builder}`
			: `c.${builder}`
		for (const key of unknown ?? []) {
			if (fields.owned.includes(key)) {
				this.#problem(where, `'${key}' is set by ${call} itself and cannot be an option; remove it`)
			} else {
				this.#problem(where, `'${key}' is not an option of ${call} (allowed: ${fields.options.join(', ')})`)
			}
		}
	}

	#keys(where: string, value: object, allowed: readonly string[]): void {
		for (const key of Object.keys(value)) {
			if (!allowed.includes(key)) {
				this.#problem(where, `'${key}' is not a field here (allowed: ${allowed.join(', ')})`)
			}
		}
	}

	#callers(where: string, callers: readonly string[]): void {
		this.#unique(where, 'callers', callers)
		for (const caller of callers) {
			if (caller.startsWith('app:')) {
				this.#problem(where, `'${caller}' reaches only an export; declare an export with consumers: ['${caller.slice('app:'.length)}'] instead`)
			} else if (caller !== 'human' && caller !== 'machine' && caller !== 'agent') {
				this.#problem(where, `'${caller}' is not a caller of an RPC mount (allowed: 'human', 'machine' or 'agent')`)
			}
		}
	}

	#name(where: string, name: string): boolean {
		if (NAME.test(name)) {
			return true
		}
		this.#problem(where, `is not a name (allowed: ${NAME.source}; a '.' joins names into ids and paths)`)
		return false
	}

	#kind<K extends string>(where: string, value: { readonly kind: string }, kind: K, allowed: string): boolean {
		if (value.kind === kind) {
			return true
		}
		this.#problem(where, `is not built with ${allowed}`)
		return false
	}

	#knownAction(where: string, action: string): void {
		if (!Object.hasOwn(this.#contract.actions, action)) {
			this.#problem(where, `'${action}' is not an action of the contract${suggestion(action, Object.keys(this.#contract.actions))}`)
		}
	}

	#knownDimension(where: string, dimension: string): void {
		if (!Object.hasOwn(this.#contract.dimensions, dimension)) {
			this.#problem(where, `'${dimension}' is not a dimension of the contract${suggestion(dimension, Object.keys(this.#contract.dimensions))}`)
		}
	}

	#actionList(where: string, actions: readonly string[]): void {
		if (actions.length === 0) {
			this.#problem(where, 'names no action (allowed: actions: [<exact actions>])')
		}
		this.#unique(where, 'actions', actions)
		for (const action of actions) {
			this.#knownAction(where, action)
		}
	}

	#prefix(where: string, path: string): void {
		if (!LITERAL_PATH.test(path)) {
			this.#problem(where, `'${path}' is not a literal path (allowed: '/api', segments of letters, digits and '._~-', no trailing '/')`)
		} else if (path === PLATFORM_PATH_PREFIX || path.startsWith(`${PLATFORM_PATH_PREFIX}/`)) {
			this.#problem(where, `'${path}' is under ${PLATFORM_PATH_PREFIX}, which the framework reserves`)
		}
	}

	#objectSchema(where: string, schema: SchemaShape): void {
		if (schema.type !== 'object') {
			this.#problem(where, `is a ${schema.type} schema (allowed: z.strictObject({ … }))`)
		}
	}

	#bodyLimit(where: string, maxBytes: number | undefined, fallback: number): BodyAdmission {
		if (maxBytes !== undefined) {
			this.#positiveInteger(`${where} maxBytes`, maxBytes)
		}
		return { contentTypes: ['application/json'], maxBytes: maxBytes ?? fallback }
	}

	#positiveInteger(where: string, value: number): void {
		if (!Number.isSafeInteger(value) || value < 1) {
			this.#problem(where, `${value} is not a positive whole number`)
		}
	}

	#nonEmpty(where: string, value: string): void {
		if (value.trim() === '') {
			this.#problem(where, 'is empty')
		}
	}

	#unique(where: string, field: string, values: readonly string[]): void {
		const seen = new Set<string>()
		for (const value of values) {
			if (seen.has(value)) {
				this.#problem(where, `${field} lists '${value}' twice`)
			}
			seen.add(value)
		}
	}
}

/** Where a declaration stands: what kind of site, whether it runs read-only, and an RPC endpoint's access form. */
const SERVICE_FIELDS = ['image', 'port', 'vcpu', 'memoryMib', 'maxInstances', 'egress'] as const
const SERVICE_ALLOWED = "services: { <name>: { image: '<registry>/<repository>@sha256:<digest>', port, maxInstances, vcpu?, memoryMib?, egress? } }"

type DeclaringSite =
	/** `actions` are a public procedure's workload actions; `null` for a credentialed procedure. */
	| { readonly kind: 'rpc'; readonly readOnly: boolean; readonly access: AccessDeclaration; readonly actions: readonly string[] | null }
	| { readonly kind: 'job'; readonly readOnly: boolean; readonly actions: readonly string[] }
	| { readonly kind: 'link' | 'export' | 'webhook' | 'relay'; readonly readOnly: boolean }

/** The policies of a contract without `realtime`, which tells no page of a change and keeps the digest it had. */
function untold(tables: Readonly<Record<string, TablePolicyArtifact>>): Record<string, TablePolicyArtifact> {
	return Object.fromEntries(Object.entries(tables).map(([name, { live: _, ...policy }]) => [name, policy]))
}

/** The prefix a mount serves under, or a health or webhook mount's own path. */
function mountPath(mount: MountDeclaration<SchemaShape>): string {
	return mount.kind === 'health' || mount.kind === 'webhook' ? mount.path : mount.prefix
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** What a procedure's row takes from its rules: the body limit and the origin rule. */
/** A procedure's body codec: `multipart` is derived from its file fields, never declared. */
type ProcedureBody = 'json' | 'urlencoded' | 'multipart'

interface ProcedureRules {
	readonly method: 'GET' | 'POST'
	/** `null` for a GET, which takes no body. */
	readonly body: ProcedureBody | null
	readonly maxBytes: number
	readonly origins: AdmissionOrigins
	/** A multipart procedure whose every file field may be left empty also takes a JSON body. */
	readonly filesOptional?: boolean
	/** A public GET query's `http.cache`. */
	readonly cache?: EndpointCache
}

/** What a procedure's file fields add to its body: their bytes together, the largest one, and whether every kind scans. */
interface InputFiles {
	readonly bytes: number
	readonly largest: number
	readonly scanning: boolean
	readonly optional: boolean
}

/** A top-level input field that holds files: `file(k)`, optional, or an array bounded by `.max(n)`. */
function fileField(shape: SchemaShape): { readonly kind: string; readonly count: number; readonly required: boolean } | 'unbounded' | null {
	if (shape.type === 'file') {
		return { kind: shape.kind, count: 1, required: true }
	}
	if (shape.type === 'optional') {
		const inner = fileField(shape.inner)
		return inner === null || inner === 'unbounded' ? inner : { ...inner, required: false }
	}
	if (shape.type === 'array' && shape.items.type === 'file') {
		return shape.maxItems === null ? 'unbounded' : { kind: shape.items.kind, count: shape.maxItems, required: (shape.minItems ?? 0) > 0 }
	}
	return null
}

/** Whether a schema holds a file anywhere. */
export function containsFile(shape: SchemaShape): boolean {
	return fileKindsIn(shape).length > 0
}

/** The file fields of an input, by name: the parts a multipart body carries beside its JSON. */
export function fileFieldsOf(input: SchemaShape | null): ReadonlyMap<string, FileShape & { readonly many: boolean; readonly max: number }> {
	const fields = new Map<string, FileShape & { readonly many: boolean; readonly max: number }>()
	if (input?.type !== 'object') {
		return fields
	}
	for (const [name, shape] of Object.entries(input.fields)) {
		const inner = shape.type === 'optional' ? shape.inner : shape
		if (inner.type === 'file') {
			fields.set(name, { type: 'file', kind: inner.kind, many: false, max: 1 })
		} else if (inner.type === 'array' && inner.items.type === 'file') {
			fields.set(name, { type: 'file', kind: inner.items.kind, many: true, max: inner.maxItems ?? 0 })
		}
	}
	return fields
}

type AdmissionOrigins = 'same-origin' | 'listed' | 'any'

/** The method and body admission of a procedure's row: POST with a JSON body, unlimited, for a `defineContract` one. */
function rowWire(rules: ProcedureRules | null): Pick<EndpointRow, 'method' | 'admission' | 'cache'> {
	if (rules === null) {
		return { method: 'POST', admission: JSON_ADMISSION }
	}
	if (rules.body === null) {
		return { method: rules.method, admission: null, ...(rules.cache === undefined ? {} : { cache: rules.cache }) }
	}
	if (rules.body === 'multipart') {
		const contentTypes: readonly [string, ...string[]] = rules.filesOptional === true
			? ['application/json', FORM_MULTIPART_TYPE]
			: [FORM_MULTIPART_TYPE]
		return { method: rules.method, admission: { contentTypes, maxBytes: rules.maxBytes } }
	}
	return {
		method: rules.method,
		admission: { contentTypes: [rules.body === 'urlencoded' ? FORM_URLENCODED_TYPE : 'application/json'], maxBytes: rules.maxBytes },
	}
}

/** A described schema: what `describeContract` and the reader leave where a contract wrote one. */
function isSchemaShape(value: unknown): value is SchemaShape {
	return isRecord(value) && typeof value['type'] === 'string'
}

function nonEmpty<T>(list: readonly T[]): readonly [T, ...T[]] | null {
	const [first, ...rest] = list
	return first === undefined ? null : [first, ...rest]
}

function isPublicAccess(access: unknown): boolean {
	return isRecord(access) && access['public'] === true
}

type ResolvedAccess = { readonly form: 'member' } | { readonly form: 'action'; readonly action: string; readonly access: AccessForm }

function isCapabilityForm(access: AccessForm): access is CapabilityAccessForm {
	return access.form === 'over' || access.form === 'in' || (access.form === 'on' && access.from !== null)
}

/** The one access form the declaration spells, with exactly its keys; a mixture of two forms is none. */
function accessForm(access: AccessDeclaration): ResolvedAccess | null {
	if ('member' in access) {
		return hasExactKeys(access, ['member']) && access.member === true ? { form: 'member' } : null
	}
	if ('over' in access) {
		return hasExactKeys(access, ['action', 'over']) ? { form: 'action', action: access.action, access: { form: 'over', dimension: access.over } } : null
	}
	if ('in' in access) {
		return hasExactKeys(access, ['action', 'in', 'from'])
			? { form: 'action', action: access.action, access: { form: 'in', dimension: access.in, from: access.from } }
			: null
	}
	if ('on' in access) {
		return hasExactKeys(access, ['action', 'on', 'from'])
			? { form: 'action', action: access.action, access: { form: 'on', dimension: access.on, from: access.from } }
			: null
	}
	if ('creates' in access) {
		return hasExactKeys(access, ['action', 'creates'])
			? { form: 'action', action: access.action, access: { form: 'creates', dimension: access.creates } }
			: null
	}
	if ('action' in access && 'app' in access) {
		return hasExactKeys(access, ['action', 'app']) && access.app === true ? { form: 'action', action: access.action, access: { form: 'app' } } : null
	}
	// `anyOf` is no single action: `#requirement` reads it before this, and a capability is never one.
	return null
}

/** A value one URL or urlencoded parameter carries: a scalar, or a signed token, possibly absent. */
function isParameter(shape: SchemaShape): boolean {
	return isCell(shape) || shape.type === 'token' || (shape.type === 'optional' && shape.inner.type === 'token')
}

/** A value one CSV field holds: a scalar, possibly absent. */
function isCell(shape: SchemaShape): boolean {
	switch (shape.type) {
		case 'string':
		case 'number':
		case 'boolean':
		case 'null':
		case 'literal':
		case 'enum':
			return true
		case 'optional':
		case 'nullable':
			return isCell(shape.inner)
		case 'union':
			return shape.options.every(isCell)
		default:
			return false
	}
}

/** A shape whose every admitted value is a string, so it can carry a scope value. */
function isRequiredString(shape: SchemaShape): boolean {
	switch (shape.type) {
		case 'string':
		case 'enum':
			return true
		case 'literal':
			return typeof shape.value === 'string'
		case 'union':
			return shape.options.length > 0 && shape.options.every(isRequiredString)
		default:
			return false
	}
}

function hasExactKeys(value: object, keys: readonly string[]): boolean {
	const own = Object.keys(value)
	return own.length === keys.length && keys.every((key) => own.includes(key))
}

/** Procedures of a tree with their dotted paths, in declaration order. */
function procedures<Access>(tree: ProcedureTreeDeclaration<SchemaShape, Access>, prefix = ''): [string, ProcedureDeclaration<SchemaShape, Access>][] {
	const found: [string, ProcedureDeclaration<SchemaShape, Access>][] = []
	for (const [name, node] of Object.entries(tree)) {
		const path = prefix === '' ? name : `${prefix}.${name}`
		if (isProcedure(node)) {
			found.push([path, node])
		} else {
			found.push(...procedures(node, path))
		}
	}
	return found
}

/** `' — did you mean 'notes.read'?'` for a name one or two edits from a known one. */
function suggestion(name: string, known: readonly string[]): string {
	const close = known.find((candidate) => editDistance(name, candidate) <= 2)
	return close === undefined ? '' : ` — did you mean '${close}'?`
}

function editDistance(a: string, b: string): number {
	let previous = Array.from({ length: b.length + 1 }, (_, index) => index)
	for (let i = 1; i <= a.length; i++) {
		const current = [i]
		for (let j = 1; j <= b.length; j++) {
			const substitution = (previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1)
			current.push(Math.min((previous[j] ?? 0) + 1, (current[j - 1] ?? 0) + 1, substitution))
		}
		previous = current
	}
	return previous[b.length] ?? 0
}
