// `boot(app, { environment, iam })`: called once, by the generated entrypoint through its runtime adapter, after the
// adapter captured the framework's variables and scrubbed them from the process. It reads the approved contract (the
// artifact the build compiled, or compiles it), binds every handler to its endpoint and refuses to start when anything
// declared cannot be served.

import { IamMembership, type IamMembershipBinding } from '@fabrika/auth'
import {
	canonicalArtifactDigest,
	type CompiledEndpointTable,
	compileEndpointTable,
	type ContractArtifact,
	contractDigest,
	type CredentialedEndpoint,
	endpointAppDirectory,
	endpointDigest,
	endpointDirectory,
	endpointMembers,
	type EndpointRow,
	FABRIKA_CONTRACT_DIGEST,
	FABRIKA_LIVE_KEYS,
	FABRIKA_LIVE_TRIGGERS,
	FABRIKA_PUSH_KEYS,
	type IamTerminalRpc,
	isLoopbackHost,
	memberChangesJob,
	planEndpoint,
	relaySite,
} from '@fabrika/auth-core'
import type { Database } from '@fabrika/db'
import type { CapabilityAuthority } from '@fabrika/db/capability'
import {
	bindScopedDatabaseProvisionally,
	type DataAccess,
	dataAccessOf,
	type FrameworkTables,
	frameworkTablesOf,
	isScopedDatabase,
	type Session,
} from '@fabrika/db/framework'
import { contractLiveTables, type DataKind, type LiveTables } from '@fabrika/db/tables'
import type { EmailProviderRegistry } from '@fabrika/email'
import { builtinEmailProviders } from '@fabrika/email/providers'
import { TokenVerifier } from '@fabrika/jwks'
import type { FileObjectStore } from '@fabrika/platform'
import { parseEncodedArtifact } from '../contract/artifact-schema'
import type { CallerDeclaration } from '../contract/caller'
import { compileContract } from '../contract/compile'
import { exportDescription } from '../contract/connect'
import { containersOf } from '../contract/containers'
import {
	isProcedure,
	type ProcedureDeclaration,
	type ProcedureTreeDeclaration,
	type RelayMountDeclaration,
	SURFACE_SECTIONS,
} from '../contract/declaration'
import {
	challengeRowId,
	exportBase,
	LIVE_RENEW_ROW_ID,
	LIVE_SOCKET_ROW_ID,
	PUSH_INBOX_ROW_ID,
	PUSH_SUBSCRIPTION_ROW_ID,
	PUSH_WORKER_ROW_ID,
	spaPrefixRowId,
} from '../contract/defaults'
import type { AnyContract, Schema } from '../contract/define'
import { callerOf, handlerOf, kitOriginOf } from '../contract/handled'
import type { LiveDeclaration } from '../contract/live'
import { schemaFromShape } from '../contract/schema-from-shape'
import type { RequestExecutionContext } from '../fetch'
import { FILE_SWEEP_JOB, FILE_SWEEP_SCHEDULE, FILE_SWEEP_TIMEOUT_MS, storedFileKinds } from '../files/kinds'
import { FILE_SCAN_JOB, FILE_SCAN_SCHEDULE, type FileScanner, SCAN_LIMITS } from '../files/scan'
import { type MailStandIn, resolveMailTransports } from '../jobs/mail'
import { MEMBER_CHANGES_JOB, MEMBER_CHANGES_LIMITS, MEMBER_CHANGES_SCHEDULE, readMemberChanges } from '../jobs/member-changes'
import {
	logReporter,
	type OperationsReporter,
	operationsReporter,
	type OperationsSettings,
	operationsSettings,
	type ReportSource,
} from '../jobs/report'
import { bindJobs, type ContractJobs, type FrameworkJob, type ProcessSchedule } from '../jobs/runner'
import { environmentScrubber } from '../jobs/scrub'
import { readLiveKeys } from '../live/grant'
import type { LivePort } from '../live/port'
import { LiveTeller } from '../live/telling'
import { hasShape } from './approved'
import { type BrowserConfig, browserConfigs } from './browser-config'
import { createCapabilityIssuer, requestIsReadOnly } from './capability'
import type { ChallengeFetch, ChallengeWork } from './challenge'
import { type ConnectFetch, wireImports } from './connect'
import {
	ContractRuntime,
	type Facilities,
	type HeldPath,
	NO_FACILITIES,
	type ProcedureQuery,
	type RevealedNode,
	type ServedEndpoint,
	type ServedSite,
	type SpaAssets,
	type StepRunContext,
} from './dispatch'
import {
	type CertificateVariables,
	type HostResolver,
	installEgressGuard,
	platformCall,
	platformFacility,
	publicEgressRules,
	readCertificateVariables,
	type SiteEgress,
	siteEgress,
} from './egress'
import type { CapturedEnvironment } from './environment'
import { FailureReports, type HandlerErrorSink } from './failures'
import { applicationPolicy, type HeaderPolicy } from './headers'
import { checkContractDigest, type FrameworkVariables, type IamKeySource, isCredentialed, readFramework, readProxySecret } from './hop'
import type { ContractDatabase, ContractImplementation, ImplementationDatabase } from './implement'
import { approvedDeclaration, approvedReach, isSiteHandler, type SiteDeclaration, siteHandler } from './invocation'
import { declaredIssuersApproved, isolateJwks, issuerVerifiers, type JwksFetch, type JwksRegistry, jwksRegistry } from './issuers'
import { LiveAnswers, type LiveEndpoint, type LiveReport } from './live-query'
import type { LiveReach } from './live-site'
import type { ReadDirectory } from './membership'
import type { NotifyRules } from './notify'
import { type AdmissionOptions, InFlightShare, type ProcedureAdmission, procedureAdmission, publicShareOf } from './public'
import { isVapidPublicKey, readPushKeys } from './push-subscription'
import { answersJson } from './receipts'
import type { RelayHandler, ServedRelay, ServedStep, StepOutcome } from './relay'
import { actionCatalogOf, type CallerVerification } from './request-checks'
import type { ServiceBinding, ServiceTransport } from './services'
import { staticEndpoints, type StaticRuntime } from './statics'
import { readTokenKeys, type RuntimePurpose, SignedTokens } from './tokens'
import { appUrl, readAppOrigin } from './urls'
import type { BindableWebhook } from './webhook'
import { type WorkloadCredential, workloadCredentials, workloadSite, type WorkloadTokenSource } from './workload'

export interface BootOptions {
	/** The variables `captureEnvironment` took before the application's modules loaded. */
	readonly environment: CapturedEnvironment
	readonly iam: IamKeySource
	/**
	 * The contract artifact the build compiled, as the text of its shared encoding (`fabrika/contract.generated.ts`). Boot
	 * decodes it, checks its digest against `FABRIKA_CONTRACT_DIGEST` and reads it instead of compiling the contract;
	 * without it, boot compiles.
	 */
	readonly approvedContract?: string
	/**
	 * The test kit only: the artifact it compiled from this very contract, with its digest. A process of tests compiles
	 * and hashes a contract once and boots it for every test file, so boot reads it instead of compiling and hashing again.
	 * A runtime adapter never passes it.
	 */
	readonly compiledContract?: CompiledContract
	/** Serves the SPA mounts. Without it, a contract that declares one does not boot. */
	readonly assets?: SpaAssets
	/** The application's Postgres connection, which the Bun adapter opens. Without it, an application on `@fabrika/db` does not boot. */
	readonly database?: Database
	/**
	 * The proxy authenticates itself with `FABRIKA_PROXY_SECRET`, and the application does not boot without it. The Bun
	 * adapter sets it: on Zerops a namespace is one private network. On Cloudflare the service binding is the
	 * authenticated hop (ADR-0022 rule 1). A secret that is set is checked either way.
	 */
	readonly requireProxySecret?: boolean
	/** The object storage of the stored files, which the Bun adapter opens. Without it, a contract with file kinds does not boot. */
	readonly files?: FileObjectStore
	/**
	 * How long a removed file's object outlives its row, so a rewound or restored state's rows find their files: on
	 * Cloudflare `FABRIKA_FILE_RETENTION_DAYS`. Zero when omitted, as on Bun.
	 */
	readonly fileRetentionMs?: number
	/**
	 * Where no crontab runs (ADR-0080): the serving process keeps the cron wakes as its deploy's generation and runs the
	 * due ones itself. The Bun adapter reads it from `FABRIKA_JOBS_SCHEDULE`; without it crontab or the alarm schedules.
	 */
	readonly jobSchedule?: ProcessSchedule
	/**
	 * The malware scanner of the scan job of `scan: true` file kinds, which the Bun adapter supplies to a job run
	 * (`clamscanScanner`). Without it the scan job leaves every quarantined file quarantined and reports.
	 */
	readonly scanner?: FileScanner
	/**
	 * IAM's membership operations: the IAM binding on Cloudflare, `HttpIamRpc` elsewhere. Without it, a contract that
	 * creates scopes, manages members or issues share links does not boot.
	 */
	readonly membership?: IamMembershipBinding
	/**
	 * IAM's identification operations at a terminal (ADR-0067): the IAM binding on Cloudflare, `HttpIamTerminals`
	 * elsewhere. Without it, a contract that declares a terminal does not boot.
	 */
	readonly terminals?: IamTerminalRpc
	/**
	 * Cloudflare service bindings to the owners' proxy Workers, by binding name (`FABRIKA_CONNECT_<IMPORT>`). An import
	 * without one calls its owner with `fetch`.
	 */
	readonly connectBindings?: Readonly<Record<string, ConnectFetch>>
	/**
	 * How `ctx.services` reaches the contract's private services (ADR-0097): on Cloudflare the object's `FABRIKA_SERVICE`
	 * binding, on Bun the origins of `FABRIKA_SERVICE_ORIGINS`. Without it, a contract that declares a service does not boot.
	 */
	readonly services?: ServiceBinding
	/**
	 * Where a job or a webhook exchanges its key for a token: IAM's public token exchange on Bun. Without it, a contract
	 * with a job or a webhook does not boot.
	 */
	readonly workloadTokens?: WorkloadTokenSource
	/**
	 * Resolves a host name to its addresses, which the Bun adapter supplies (`node:dns`): a cron job's public egress then
	 * refuses a public name of a private address before each hop. A Worker exposes no resolution and passes none.
	 */
	readonly resolveHost?: HostResolver
	/**
	 * Whether this runtime's `fetch` presents a client certificate (Bun's `tls`), which the Bun adapter says: a contract
	 * that declares `clientCertificates` does not boot without it (ADR-0093). A Worker's `fetch` presents none.
	 */
	readonly presentsClientCertificates?: boolean
	/** What posts a report to Operations' ingest; `fetch` by default. */
	readonly operationsFetch?: (request: Request) => Promise<Response>
	/** What asks a public procedure's challenge provider to verify a token; `fetch` by default. */
	readonly challengeFetch?: ChallengeFetch
	/**
	 * What fetches a relay issuer's key set, into key sets of this boot alone: the test kit's stand-in. Without it the
	 * isolate's `fetch` does, into the key sets every relay of the isolate shares. No production adapter sets it.
	 */
	readonly jwksFetch?: JwksFetch
	/**
	 * The developer's own machine only (`fabrika app dev`): the token a challenge admits more than once, which
	 * Turnstile's always-passing test widget hands out for every call. Every other token stays single use.
	 */
	readonly repeatableChallengeToken?: string
	/**
	 * The work of every ALTCHA challenge in place of the contract's `cost`: the test kit's and `fabrika app dev`'s
	 * (`MINIMAL_CHALLENGE_WORK`), so a test solves one in milliseconds. A deployed application never sets it.
	 */
	readonly challengeWork?: ChallengeWork
	/**
	 * The environment's current VAPID public key (ADR-0088 §9), unpadded base64url: the key a subscription must have
	 * been made with to be recorded. Without it, boot reads the first key of `FABRIKA_PUSH_KEYS`, which Control hands a
	 * notifying environment; with neither the subscription row records nothing (503). The test kit passes one.
	 */
	readonly pushKey?: string
	/**
	 * The hub of the environment's live connections (ADR-0105), which an adapter that has one supplies for a contract
	 * with `realtime`. Without it the live rows answer 503, and the application's pages refresh by the clock.
	 */
	readonly live?: LivePort
	/**
	 * The author's own run only: what the page of each query of a person would be told of, and why not of everything. Every
	 * such answer is then looked at, also one that no page waits for. It may throw, which fails the query.
	 */
	readonly liveReport?: (report: LiveReport) => void
	/**
	 * The author's own run only (`fabrika app dev`, a test that passes it to the kit): what a request's 5xx or a job
	 * attempt threw, whole, beside the code and reason its log line names: a handler's own error, or a framework failure
	 * (a refusal of the data layer or of a capability, a `ServerFault`) with its message. Every log of a deployed
	 * application withholds both, because either may carry request data or a credential (ADR-0059).
	 */
	readonly revealHandlerErrors?: HandlerErrorSink
	/** The providers `FABRIKA_EMAIL_PROVIDER` may name for the jobs that declare `mailer: 'installation'`; the built-in ones by default. */
	readonly emailProviders?: EmailProviderRegistry
	/**
	 * Providers added to `emailProviders` only in a local composition (a loopback `FABRIKA_IAM_ISSUER`); anywhere else
	 * `FABRIKA_EMAIL_PROVIDER` naming one is refused like any unknown provider. On a name both hold, `emailProviders` wins.
	 */
	readonly localEmailProviders?: EmailProviderRegistry
	/**
	 * The test kit's stand-in for every mailer job, or `'none'` for an installation without mail; boot then reads neither
	 * `FABRIKA_EMAIL_*` nor `serve`'s `mail`.
	 */
	readonly mailStandIn?: MailStandIn
	/** The connections the application's pool holds: a quarter of them, at least one, is the public procedures' share. */
	readonly connections?: number
	/**
	 * `'vouched'` where the proxy's `X-Fabrika-Client-Ip` is the visitor's own address, so `ctx.client.ip` reads it. A
	 * runtime behind a balancer whose range the platform does not trust (Zerops, until it does) leaves it unset: the ip is
	 * then `null`.
	 */
	readonly clientAddress?: 'vouched'
	/**
	 * Runs in the transaction of every change of a job's wakes or lease (`DataLayerRuntime.projectWakes`): the Cloudflare
	 * object arms its alarm there. Bun supplies none.
	 */
	readonly projectWakes?: (transaction: Session) => Promise<void>
	/**
	 * Whether this runtime answers a request that selects a relay row (ADR-0100): the Bun adapter and the test kit do.
	 * Without it such a request is the 503 `relay_elsewhere`: on Cloudflare the application's Worker answers it, and the
	 * object only runs the relay's steps (`ContractApp.runStep`).
	 */
	readonly servesRelays?: boolean
	/**
	 * `scheduler`: a request's `ctx.kick` only writes its durable wake, in the request's transaction, and starts no run in
	 * this runtime; `projectWakes` sees the wake, and the runtime's scheduler runs it (on Cloudflare over Postgres, the job
	 * object's alarm, so a run never holds the request's isolate). `inline` by default: the kick also starts the run after
	 * the commit. A job's own kick, inside the scheduler's run, stays inline either way.
	 */
	readonly kickRuns?: 'inline' | 'scheduler'
	/**
	 * Why this runtime runs no private service, in place of the generic problem when the contract declares one and no
	 * `services` binding is given (ADR-0097): a Cloudflare application on Postgres refuses them in its first version.
	 */
	readonly servicesRefused?: string
}

/** A request's kick under `kickRuns: 'scheduler'`: the wake its site wrote in the request's transaction is all of it. */
const scheduledKick = (): Promise<void> => Promise.resolve()

/** The pool size a runtime adapter that names none is assumed to have: the Bun adapter's default. */
const DEFAULT_CONNECTIONS = 10

/** A contract compiled by `compileContract`, and `contractDigest` of it. */
export interface CompiledContract {
	readonly artifact: ContractArtifact
	readonly digest: string
}

export interface ContractApp {
	/** `exec` keeps a failure's report to Operations alive past the response (a Worker's `waitUntil`). */
	fetch(request: Request, exec?: RequestExecutionContext): Promise<Response>
	/** The contract's `c.cron` jobs; `fabrika job run <name>` runs one. */
	readonly jobs: ContractJobs
	/** Aborts every kicked run in flight; a later kick starts none; the schedule recovers their work. */
	stopKicks(): void
	/**
	 * Runs one step of the relay `mount` in its own transaction (ADR-0100) and answers its outcome; never throws. The
	 * Cloudflare object calls it for its Worker's step call; on Bun `ctx.run` calls it in process.
	 */
	runStep(mount: string, step: string, input: unknown, context: StepRunContext): Promise<StepOutcome>
	/** What the contract tells of each table's changes (ADR-0106); the Cloudflare object keeps its triggers by it. */
	readonly liveTables: LiveTables
	/**
	 * Disconnects the `scoped(tables)` layer this boot bound, so a later boot of the application binds it again: the test
	 * kit's next file of one process. This runtime must serve nothing afterwards. No runtime adapter calls it.
	 */
	release(): void
}

/** Everything that stops a contract application from starting, with where it is and what to do. */
export class BootError extends Error {
	override readonly name = 'BootError'
	readonly problems: readonly string[]

	constructor(problems: readonly string[]) {
		super(`the application does not boot:\n- ${problems.join('\n- ')}`)
		this.problems = problems
	}
}

/** The contract compiled from the evaluated one, which must be the approved one. */
function compiledArtifact(app: ContractImplementation, framework: Readonly<Record<string, string>>, problems: string[]): ContractArtifact {
	const artifact = compileContract(app.contract, app.database?.tables ?? {})
	checkContractDigest(framework, contractDigest(artifact), problems)
	return artifact
}

/** The test kit's artifact, compiled from the evaluated contract, checked by the digest it took. */
function checkedCompiled(compiled: CompiledContract, framework: Readonly<Record<string, string>>, problems: string[]): ContractArtifact {
	checkContractDigest(framework, compiled.digest, problems)
	return compiled.artifact
}

/**
 * The artifact the build compiled, decoded from its shared encoding. Decoding yields the canonical artifact with each
 * shared shape one object, and its digest is taken as it is serialized, so neither the expanded artifact nor its text
 * is ever built.
 */
function approvedArtifact(text: string, framework: Readonly<Record<string, string>>, problems: string[]): ContractArtifact {
	let json: unknown
	try {
		json = JSON.parse(text)
	} catch {
		throw new BootError([...problems, 'the bundled contract is not JSON; rebuild the application with `fabrika app build`'])
	}
	let artifact: ContractArtifact
	try {
		artifact = parseEncodedArtifact(json)
	} catch {
		throw new BootError([...problems, 'the bundled contract is not an encoded contract artifact; rebuild the application with `fabrika app build`'])
	}
	checkContractDigest(framework, canonicalArtifactDigest(artifact), problems)
	return artifact
}

/**
 * The framework's job that reads whose access changed (ADR-0111), for the job that declares `memberChanges`; `null` for a
 * contract without one, which then asks IAM nothing. A missing database or key is reported where every job's is.
 */
function memberChangesReading(
	artifact: ContractArtifact,
	iam: IamMembership | null,
	credentials: ReadonlyMap<string, WorkloadCredential>,
	data: DataAccess | null,
	tables: FrameworkTables | null,
	problems: string[],
): FrameworkJob | null {
	const job = memberChangesJob(artifact)
	if (job === null) {
		return null
	}
	if (iam === null) {
		problems.push(
			`job '${job}' declares memberChanges, and the runtime adapter supplies no IAM membership transport (the IAM binding on Cloudflare; FABRIKA_IAM_RPC_URL and FABRIKA_IAM_RPC_KEY on Bun)`,
		)
		return null
	}
	const credential = credentials.get(workloadSite('job', job))
	if (credential === undefined || data === null || tables === null) {
		return null
	}
	return {
		name: MEMBER_CHANGES_JOB,
		schedule: MEMBER_CHANGES_SCHEDULE,
		timeoutMs: MEMBER_CHANGES_LIMITS.timeoutMs,
		run: (reporter, signal) => readMemberChanges({ job, credential, iam, data, tables }, reporter, signal),
	}
}

/** What an application's SQLite database (a Durable Object's, ADR-0065) cannot serve: a scanning file kind. */
function sqliteProblems(artifact: ContractArtifact, database: Database | undefined, problems: string[]): void {
	if (database?.dialect !== 'sqlite') {
		return
	}
	for (const [name, kind] of Object.entries(artifact.fileKinds ?? {})) {
		if (kind.scan === true) {
			problems.push(`files '${name}' declares scan: true; no malware scanner runs on Cloudflare, so a scanning file kind is not served there`)
		}
	}
}

/** What this version cannot serve yet; a contract that declares it does not boot rather than answer nothing. */
function unservable(
	artifact: ContractArtifact,
	assets: SpaAssets | undefined,
	owned: ReadonlySet<string>,
	containers: ReadonlyMap<string, readonly string[]>,
	problems: string[],
): void {
	for (const [name, mount] of Object.entries(artifact.mounts)) {
		if ((mount.kind === 'spa' || mount.kind === 'link') && assets === undefined) {
			problems.push(`mount '${name}' serves an SPA, and the runtime adapter supplies no asset server`)
		}
		if (mount.kind === 'link' && !owned.has(mount.dimension)) {
			// Every link request re-reads where the object lies; without the table that records it, nothing could.
			problems.push(`link mount '${name}' shares a '${mount.dimension}', but no table in src/db/tables.ts owns that dimension to locate it`)
		}
	}
	for (const row of artifact.endpoints) {
		if (row.requirement?.kind !== 'action') {
			continue
		}
		const { access } = row.requirement
		if (access.form === 'creates' || access.form === 'app') {
			continue
		}
		if (access.form === 'on' && access.from === null) {
			continue
		}
		if (access.form === 'on' && !owned.has(access.dimension)) {
			problems.push(`'${row.id}' acts on a '${access.dimension}', but no table in src/db/tables.ts owns that dimension to locate it`)
		} else {
			// A grant on a container reaches a value only through the table that records which container holds it.
			const unlocated = [access.dimension, ...(containers.get(access.dimension) ?? [])].find((dimension) =>
				(artifact.dimensions[dimension]?.in ?? null) !== null && !owned.has(dimension)
			)
			if (unlocated !== undefined) {
				problems.push(
					`'${row.id}' reaches a '${access.dimension}'; '${unlocated}' lies in '${
						artifact.dimensions[unlocated]?.in
					}', but no table in src/db/tables.ts owns '${unlocated}' to locate it`,
				)
			}
		}
	}
}

/** Own properties only, so a handler tree can never name a prototype member. */
function childAt(node: unknown, key: string): unknown {
	return typeof node === 'object' && node !== null && Object.hasOwn(node, key) ? Reflect.get(node, key) : undefined
}

interface DeclaredProcedure {
	readonly id: string
	readonly path: readonly string[]
	readonly procedure: ProcedureDeclaration<Schema, unknown>
}

function declaredProcedures(mount: string, tree: ProcedureTreeDeclaration<Schema, unknown>, path: readonly string[] = []): DeclaredProcedure[] {
	return Object.entries(tree).flatMap(([name, node]) => {
		const at = [...path, name]
		return isProcedure(node) ? [{ id: [mount, ...at].join('.'), path: [mount, ...at], procedure: node }] : declaredProcedures(mount, node, at)
	})
}

/** Every function in the tree must be a declared procedure's handler, even when a cast defeated the handler types. */
function undeclaredHandlers(node: unknown, declared: ReadonlySet<string>, path: readonly string[], problems: string[]): void {
	const id = path.join('.')
	if (typeof node === 'function' || isSiteHandler(node)) {
		if (!declared.has(id)) {
			problems.push(`handler '${id}' is not in the contract; declare the endpoint in fabrika.contract.ts first`)
		}
		return
	}
	if (typeof node !== 'object' || node === null) {
		problems.push(`handler '${id || 'handlers'}' is not a function or a group of handlers`)
		return
	}
	for (const key of Object.keys(node)) {
		undeclaredHandlers(childAt(node, key), declared, [...path, key], problems)
	}
}

interface BoundDatabase {
	readonly database: ContractDatabase
	/** The framework's own writes; only a `scoped(tables)` layer has them. */
	readonly framework: FrameworkTables | null
	/** The mini-ORM behind a staged-kit site's `ctx.db`; only a `scoped(tables)` layer has it. */
	readonly data: DataAccess | null
	/** Disconnects a `scoped(tables)` layer this boot bound; `null` for any other database. */
	readonly release: (() => void) | null
}

/**
 * The database `dispatch` reads. A `scoped(tables)` result is bound here, once, to the adapter's connection and the
 * authority that binds capabilities to requests; the application never receives either, nor the locator.
 */
function contractDatabase(
	database: ImplementationDatabase | null,
	connection: Database | undefined,
	capabilities: CapabilityAuthority,
	projectWakes: ((transaction: Session) => Promise<void>) | undefined,
	problems: string[],
): BoundDatabase | null {
	if (database === null) {
		return null
	}
	if (!isScopedDatabase(database)) {
		if ('locate' in database) {
			return { database, framework: null, data: null, release: null }
		}
		problems.push('serve(contract, { database }) takes the scoped(tables) result of @fabrika/db itself, not a copy or a wrapper of it')
		return null
	}
	if (connection === undefined) {
		problems.push('the application uses @fabrika/db, which runs on Bun with Postgres, and the runtime adapter supplies no database connection')
		return null
	}
	try {
		const { locate, relates, reveals, holdsThrough, revealsToMembers, release } = bindScopedDatabaseProvisionally(database, {
			database: connection,
			capabilities,
			readOnly: requestIsReadOnly,
			...(projectWakes === undefined ? {} : { projectWakes }),
		})
		return {
			database: { tables: database.tables, locate, relates, reveals, holdsThrough, revealsToMembers },
			framework: frameworkTablesOf(database),
			data: dataAccessOf(database),
			release,
		}
	} catch {
		problems.push('the data layer was bound before boot; only the framework binds it, so remove @fabrika/db/framework from the application')
		return null
	}
}

/**
 * A handler tree leaf, bound. `declaration` is the reach the approved artifact gives the site, or `null` for a
 * `defineContract` contract, whose reach is its imports' `usedBy` and its link mounts; `site` whether the leaf is a
 * staged-kit site, which reaches data through `ctx.db`.
 */
interface BoundHandler {
	readonly handler: (args: { readonly input: unknown; readonly ctx: object }) => unknown
	readonly declaration: SiteDeclaration | null
	readonly site: boolean
	/** The caller's row read before the handler (`ctx.caller`); `null` for any other leaf. */
	readonly caller: CallerDeclaration | null
	/** `live` of a query; `null` for a leaf that declares none. */
	readonly live: LiveDeclaration | null
}

/**
 * A leaf of `site` (an endpoint id). Its reach is the approved artifact's, whatever the leaf is: a staged-kit
 * contract's artifact holds every site's declaration (none when the site declares none), and a site leaf that
 * declares otherwise does not boot.
 */
function boundHandler(
	node: unknown,
	site: string,
	where: string,
	kind: DataKind,
	artifact: ContractArtifact,
	problems: string[],
): BoundHandler | null {
	if (isSiteHandler(node)) {
		const leaf = node
		return {
			handler: (args) => Reflect.apply(leaf.handler, undefined, [args]),
			declaration: approvedDeclaration(where, site, leaf.declared, kind, artifact, problems),
			site: true,
			caller: leaf.caller,
			live: leaf.live,
		}
	}
	if (typeof node === 'function') {
		return {
			handler: (args) => Reflect.apply(node, undefined, [args]),
			declaration: artifact.declared === undefined ? null : approvedReach(site, artifact),
			site: false,
			caller: null,
			live: null,
		}
	}
	return null
}

/** `ctx.caller` of a site: its table must be one of the contract's, and the site must reach data to read it. */
function callerOfSite(
	id: string,
	caller: CallerDeclaration | null,
	artifact: ContractArtifact,
	problems: string[],
): { readonly caller?: CallerDeclaration } {
	if (caller === null) {
		return {}
	}
	if (!Object.hasOwn(artifact.tables, caller.table)) {
		problems.push(`procedure '${id}': defineApp's caller names ${caller.table}, which is not a table of src/db/tables.ts`)
		return {}
	}
	return { caller }
}

/**
 * What the answers of a person's query tell a page that waits for changes (ADR-0106): a group's alone, since nobody holds a
 * live connection by a share link or in an export, and of JSON alone, since a page does not wait for a file. A query of a
 * file has `ctx.live` all the same.
 */
function liveOfSite(
	row: CredentialedEndpoint,
	{ live, declaration, caller }: BoundHandler,
	query: boolean,
	artifact: ContractArtifact,
	data: DataAccess | null,
	problems: string[],
): { readonly live?: LiveEndpoint } {
	const waits = artifact.realtime === true && query && declaration !== null && data !== null
	if (!waits || !answersJson(row)) {
		if (live !== null) {
			problems.push(`procedure '${row.id}' declares live, which a query of a group that answers JSON does in a vocabulary with realtime`)
		}
		return waits ? { live: { id: row.id, declared: null, outside: false, service: false, caller: null } } : {}
	}
	if (live === null && declaration.sql !== null && row.callers.includes('human')) {
		problems.push(
			`live_reads_missing: procedure '${row.id}' reads by ctx.sql, so it says which tables: live: { reads: ['…'] }, or live: false for a page that asks again every 15 s`,
		)
	}
	const unknown = live === null || live === false ? [] : live.reads.filter((read) => !data.isLiveRead(read))
	if (unknown.length > 0) {
		problems.push(
			`procedure '${row.id}': live.reads names ${
				unknown.join(', ')
			}; it takes a table, or <table>.published of one whose policy declares live.published`,
		)
	}
	const outside = declaration.connect.length > 0 || declaration.egress.length > 0
	const service = declaration.services.length > 0
	const told = caller === null || artifact.tables[caller.table]?.live?.streams.some((stream) => stream.kind === 'rows') === true
	return { live: { id: row.id, declared: live, outside, service, caller: told ? null : caller.table } }
}

/** The origins a staged-kit site's handler reaches, a kit without tables included; nothing for a bare handler. */
function egressOf(bound: BoundHandler, certificates: CertificateVariables): { readonly egress?: SiteEgress } {
	return !bound.site || bound.declaration === null ? {} : { egress: siteEgress(bound.declaration, null, certificates) }
}

/** A staged-kit contract's endpoint gets `ctx.links` only for the link mount it declares it `issues`. */
function siteFacilities(facilities: Facilities, declaration: SiteDeclaration | null): Facilities {
	if (declaration === null) {
		return facilities
	}
	const links = facilities.links.filter((link) => link.name === declaration.issues)
	return links.length === facilities.links.length ? facilities : Object.freeze({ members: facilities.members, links: Object.freeze(links) })
}

/** A staged-kit site's `ctx.services`: the services its approved declaration names; absent without any. */
function servicesOf(bound: BoundHandler): { readonly services?: readonly string[] } {
	return bound.declaration === null || bound.declaration.services.length === 0 ? {} : { services: bound.declaration.services }
}

/** A staged-kit contract's endpoint gets `ctx.connect` only for the connectors it declares. */
function siteConnect<W extends { readonly name: string }>(
	wires: readonly W[] | undefined,
	declaration: SiteDeclaration | null,
): readonly W[] | undefined {
	if (declaration === null || wires === undefined) {
		return wires
	}
	const declared = wires.filter((wire) => declaration.connect.includes(wire.name))
	return declared.length === 0 ? undefined : declared
}

/**
 * A kit without tables has no `ctx.db`: its procedures are served as plain handlers with their approved reach, and a
 * site that declares `sql` does not boot, since `ctx.sql` runs on `@fabrika/db`.
 */
function servedWithoutData(endpoints: Map<string, ServedEndpoint>, problems: string[]): void {
	for (const [id, served] of endpoints) {
		if (served.kind !== 'procedure' || served.site === undefined) {
			continue
		}
		if (served.site.declaration.sql !== null) {
			problems.push(`'${id}' declares sql, which runs on @fabrika/db; defineApp(vocabulary, tables) gives an application tables`)
		}
		endpoints.set(id, { ...served, site: undefined })
	}
}

/** The site `dispatch` builds `ctx.db` for: a staged-kit site leaf only, with its approved declaration. */
function servedSite(kind: DataKind, bound: BoundHandler): ServedSite | undefined {
	return !bound.site || bound.declaration === null ? undefined : { kind, declaration: bound.declaration }
}

/** `ctx.members` and `ctx.links` of an endpoint: decided from its access form and the artifact, once. */
function facilitiesOf(artifact: ContractArtifact, row: EndpointRow): Facilities {
	if (row.requirement?.kind !== 'action') {
		return NO_FACILITIES
	}
	const { action, access } = row.requirement
	if (endpointAppDirectory(artifact, row)) {
		return Object.freeze({ members: 'application', links: Object.freeze([]) })
	}
	if ((access.form !== 'in' && access.form !== 'on') || access.from === null) {
		return NO_FACILITIES
	}
	const links = Object.entries(artifact.mounts).flatMap(([name, mount]) =>
		mount.kind === 'link' && mount.dimension === access.dimension && mount.issuedBy === action ? [{ name, prefix: mount.prefix }] : []
	)
	return Object.freeze({ members: endpointMembers(artifact, row) === 'manage' ? 'manage' : readDirectory(artifact, row), links: Object.freeze(links) })
}

/** The member directory the endpoint reads, and whether its dimension shows labels. */
function readDirectory(artifact: ContractArtifact, row: EndpointRow): ReadDirectory | null {
	const directory = endpointDirectory(artifact, row)
	if (directory === null) {
		return null
	}
	const dimension = Object.hasOwn(artifact.dimensions, directory.dimension) ? artifact.dimensions[directory.dimension] : undefined
	return Object.freeze({ ...directory, labels: dimension?.directory === 'labels' })
}

/**
 * Whether serving the endpoint needs IAM: a new scope, a membership change, a share link or a sign-out. A member directory
 * does not: it asks IAM only when the handler calls it, and fails that call alone without a transport.
 */
function asksIam(served: ServedEndpoint): boolean {
	if (served.kind !== 'procedure') {
		return false
	}
	const creates = served.row.requirement.kind === 'action' && served.row.requirement.access.form === 'creates'
	const signsOut = served.site !== undefined && served.site.declaration.signsOut !== null
	return creates || signsOut || served.facilities.members === 'manage' || served.facilities.links.length > 0
}

/** A webhook and a procedure's buckets write the framework's own tables, which only `@fabrika/db`'s `scoped(tables)` reaches. */
function frameworkProblems(artifact: ContractArtifact, framework: FrameworkTables | null, problems: string[]): void {
	const counted = Object.entries(artifact.procedures ?? {}).find(([, rules]) => Object.values(rules.rate).some((bucket) => bucket !== null))
	if (counted !== undefined && framework === null) {
		problems.push(
			`procedure '${counted[0]}' counts its calls in buckets, which live in @fabrika/db: pass serve(contract, { database: scoped(tables) })`,
		)
	}
	for (const [name, mount] of Object.entries(artifact.mounts)) {
		if (mount.kind === 'webhook' && framework === null) {
			problems.push(`mount '${name}' is a webhook, which writes through @fabrika/db: pass serve(contract, { database: scoped(tables) })`)
		}
	}
}

/** A POST procedure's `http.query`, as the field its served endpoint carries: parsed by the approved shape. */
function queryOf(id: string, artifact: ContractArtifact): { readonly query?: ProcedureQuery } {
	const shape = artifact.procedures !== undefined && Object.hasOwn(artifact.procedures, id) ? artifact.procedures[id]?.query : undefined
	return shape === undefined ? {} : { query: { schema: schemaFromShape(shape), shape } }
}

/** A procedure's admission, as the field its served endpoint carries; none after a problem. */
function admissionOf(id: string, artifact: ContractArtifact, options: BootOptions, problems: string[]): { readonly admission?: ProcedureAdmission } {
	const admission = procedureAdmission(id, artifact, admissionOptions(options), problems)
	return admission === null ? {} : { admission }
}

function admissionOptions(options: BootOptions): AdmissionOptions {
	return {
		application: options.environment.application,
		...(options.challengeFetch === undefined ? {} : { challengeFetch: options.challengeFetch }),
		...(options.repeatableChallengeToken === undefined ? {} : { repeatableChallengeToken: options.repeatableChallengeToken }),
		...(options.challengeWork === undefined ? {} : { challengeWork: options.challengeWork }),
	}
}

/**
 * The framework's own endpoint that issues the ALTCHA challenge of a served public procedure, with its own buckets;
 * `null` for a procedure without one.
 */
function challengeIssuerEndpoint(
	procedure: Extract<ServedEndpoint, { kind: 'public' }>,
	rows: ReadonlyMap<string, EndpointRow>,
	artifact: ContractArtifact,
	options: BootOptions,
	problems: string[],
): ServedEndpoint | null {
	const issuer = procedure.admission.challenge?.issuer ?? null
	if (issuer === null) {
		return null
	}
	const id = challengeRowId(procedure.row.id)
	const row = rows.get(id)
	if (row === undefined || row.source.kind !== 'challenge') {
		problems.push(`public procedure '${procedure.row.id}' has no endpoint that issues its challenge`)
		return null
	}
	const admission = procedureAdmission(id, artifact, admissionOptions(options), problems)
	return admission === null ? null : { kind: 'challenge', row, issuer, admission }
}

/**
 * A public procedure: its staged-kit handler, its key, and its admission. Without the key's credential (no token
 * exchange, or the variable unset) `workloadCredentials` already reported why.
 */
function publicEndpoint(
	row: EndpointRow,
	procedure: ProcedureDeclaration<Schema, unknown>,
	bound: BoundHandler | null,
	artifact: ContractArtifact,
	workloads: ReadonlyMap<string, WorkloadCredential>,
	options: BootOptions,
	problems: string[],
): Extract<ServedEndpoint, { kind: 'public' }> | null {
	const where = `public procedure '${row.id}'`
	const site = bound === null ? undefined : servedSite(procedure.type, bound)
	if (bound === null || site === undefined) {
		problems.push(`${where} has no handler of the staged kit; declare it with .handle(…) beside its declaration`)
		return null
	}
	const actions = artifact.declared?.[row.id]?.actions ?? []
	const credential = workloads.get(workloadSite('public', row.id))
	const admission = procedureAdmission(row.id, artifact, admissionOptions(options), problems)
	if (credential === undefined || admission === null) {
		return null
	}
	return {
		kind: 'public',
		row,
		input: procedure.input,
		output: procedure.output,
		handler: bound.handler,
		actions,
		credential,
		admission,
		site,
		...queryOf(row.id, artifact),
	}
}

/**
 * A relay's handler (ADR-0100), bound from the approved artifact: its mount (prefix, methods, step names, time), its
 * handler leaf and its egress (`declared['<mount>.relay']`). The object binds its steps beside it (`relayEndpoint`); the
 * Cloudflare Worker binds only this (`bindWorkerRelays`).
 */
function relayHandlerOf(
	name: string,
	mount: RelayMountDeclaration<Schema>,
	leaf: unknown,
	artifact: ContractArtifact,
	certificates: CertificateVariables,
	jwks: JwksRegistry,
	problems: string[],
): RelayHandler | null {
	const where = `relay '${name}'`
	const approved = Object.hasOwn(artifact.mounts, name) ? artifact.mounts[name] : undefined
	if (approved?.kind !== 'relay' || approved.prefix !== mount.prefix || !sameActions(approved.methods, mount.methods)) {
		problems.push(unapproved(where, 'prefix or methods'))
		return null
	}
	if (!sameActions(Object.keys(approved.steps), Object.keys(mount.steps))) {
		problems.push(unapproved(where, 'steps'))
		return null
	}
	if (!declaredIssuersApproved(approved.issuers, mount.issuers)) {
		problems.push(unapproved(where, 'issuers'))
		return null
	}
	if (!isSiteHandler(leaf)) {
		problems.push(`${where} has no handler of the staged kit; declare it with .handle(…) beside its declaration`)
		return null
	}
	const declaration = approvedDeclaration(where, relaySite(name), leaf.declared, 'mutation', artifact, problems)
	return {
		mount: name,
		timeoutMs: approved.timeoutMs,
		handler: (args) => Reflect.apply(leaf.handler, undefined, [args]),
		egress: siteEgress(declaration, null, certificates),
		stepNames: Object.keys(mount.steps),
		verifiers: issuerVerifiers(approved.issuers, jwks),
	}
}

/**
 * A relay (ADR-0100), bound from the approved artifact: its handler (`relayHandlerOf`), each step's handler, and its
 * workload's credential. The handler tree holds `<mount>.relay` and `<mount>.steps.<step>`. Without the credential
 * `workloadCredentials` already reported why.
 */
function relayEndpoint(
	name: string,
	mount: RelayMountDeclaration<Schema>,
	node: unknown,
	artifact: ContractArtifact,
	workloads: ReadonlyMap<string, WorkloadCredential>,
	certificates: CertificateVariables,
	jwks: JwksRegistry,
	problems: string[],
): ServedRelay | null {
	const where = `relay '${name}'`
	const relay = relayHandlerOf(name, mount, childAt(node, 'relay'), artifact, certificates, jwks, problems)
	const approved = Object.hasOwn(artifact.mounts, name) ? artifact.mounts[name] : undefined
	if (relay === null || approved?.kind !== 'relay') {
		return null
	}
	const steps = new Map<string, ServedStep>()
	for (const [step, declared] of Object.entries(mount.steps)) {
		const at = `${name}.steps.${step}`
		const bound = boundHandler(childAt(childAt(node, 'steps'), step), at, `${where} step '${step}'`, 'mutation', artifact, problems)
		const approvedStep = Object.hasOwn(approved.steps, step) ? approved.steps[step] : undefined
		if (bound === null || approvedStep === undefined) {
			problems.push(`${where} step '${step}' has no handler; declare it with .handle(…) beside its declaration`)
			continue
		}
		steps.set(step, { name: step, input: declared.input, output: declared.output, approved: approvedStep, handler: bound.handler })
	}
	const credential = workloads.get(workloadSite('public', relaySite(name)))
	if (credential === undefined || steps.size !== Object.keys(mount.steps).length) {
		return null
	}
	return { ...relay, steps, actions: artifact.declared?.[relaySite(name)]?.actions ?? [], credential }
}

/** The webhook a procedure binds (`binds`), as the approved artifact declares it. */
function bindsOf(
	id: string,
	declaration: SiteDeclaration | null,
	artifact: ContractArtifact,
	problems: string[],
): { readonly binds?: BindableWebhook } {
	const name = declaration?.binds ?? null
	if (name === null) {
		return {}
	}
	const mount = Object.hasOwn(artifact.mounts, name) ? artifact.mounts[name] : undefined
	if (mount?.kind !== 'webhook') {
		problems.push(`procedure '${id}' binds '${name}', which is not a webhook of the contract`)
		return {}
	}
	return { binds: { name, path: mount.path, scheme: mount.scheme, boundTo: mount.boundTo } }
}

/** Each relation's reveals, from its tables' policies: the ancestor a row it reaches reveals, and for which actions. */
function revealsOf(artifact: ContractArtifact): ReadonlyMap<string, readonly RevealedNode[]> {
	const reveals = new Map<string, RevealedNode[]>()
	for (const table of Object.values(artifact.tables)) {
		for (const [relation, reveal] of Object.entries(table.reveals ?? {})) {
			reveals.set(relation, [...(reveals.get(relation) ?? []), { dimension: reveal.to, actions: reveal.actions }])
		}
	}
	return reveals
}

/** Each dimension's member reveals, from its table's policy: the ancestor a row reveals to a grant at it, and for which actions. */
function memberRevealsOf(artifact: ContractArtifact): ReadonlyMap<string, readonly RevealedNode[]> {
	const reveals = new Map<string, RevealedNode[]>()
	for (const table of Object.values(artifact.tables)) {
		for (const [dimension, reveal] of Object.entries(table.memberReveals ?? {})) {
			reveals.set(dimension, [...(reveals.get(dimension) ?? []), { dimension: reveal.to, actions: reveal.actions }])
		}
	}
	return reveals
}

/**
 * Each dimension's secondary paths that hold actions for a Ref, from the policy of the table that owns it: the dimension
 * the path reaches and the actions it holds there (`writeThrough`).
 */
function pathsOf(artifact: ContractArtifact): ReadonlyMap<string, readonly HeldPath[]> {
	const paths = new Map<string, HeldPath[]>()
	for (const table of Object.values(artifact.tables)) {
		if (table.scope.mode !== 'dimension') continue
		for (const [dimension, actions] of Object.entries(table.writeThrough ?? {})) {
			paths.set(table.scope.dimension, [...(paths.get(table.scope.dimension) ?? []), { dimension, actions }])
		}
	}
	return paths
}

/** Each approved token purpose with the claims schema the application declared for it. */
function runtimePurposes(contract: AnyContract, artifact: ContractArtifact, problems: string[]): ReadonlyMap<string, RuntimePurpose> {
	const declared = contract.surface.tokens ?? {}
	const purposes = new Map<string, RuntimePurpose>()
	for (const [purpose, approved] of Object.entries(artifact.tokens ?? {})) {
		const own = Object.hasOwn(declared, purpose) ? declared[purpose] : undefined
		if (own === undefined) {
			continue
		}
		if (!hasShape(own.claims, approved.claims, `token '${purpose}' claims`)) {
			problems.push(unapproved(`token '${purpose}'`, 'claims schema'))
		}
		purposes.set(purpose, { claims: own.claims, maxDays: approved.maxDays })
	}
	return purposes
}

/**
 * A fact the evaluated contract states again, which differs from the approved artifact. Boot reads the artifact the build
 * compiled, so it compares what it still takes from the evaluated contract instead of compiling it.
 */
function unapproved(where: string, fact: string): string {
	return `${where}: its ${fact} is not the approved one; this build is not the contract the deploy was approved with`
}

/** Whether two action lists hold the same actions, in any order. */
function sameActions(left: readonly string[], right: readonly string[]): boolean {
	const sorted = [...right].sort()
	return left.length === right.length && [...left].sort().every((action, index) => action === sorted[index])
}

/** Each SPA mount's browser config, which reports to Operations only where the environment has a valid DSN. */
function mountConfigs(
	artifact: ContractArtifact,
	environment: CapturedEnvironment,
	operations: OperationsSettings | null,
	problems: string[],
): ReadonlyMap<string, BrowserConfig> {
	return browserConfigs(artifact, environment, {
		dsn: operations === null ? null : (environment.framework['FABRIKA_OPERATIONS_DSN'] ?? '').trim(),
		release: environment.framework['FABRIKA_RELEASE']?.trim() || null,
	}, problems)
}

/**
 * What every request is selected, checked and answered with, from the artifact and the framework variables: one
 * construction for the object's runtime and the Worker's static answers, so the two cannot drift apart.
 */
interface RequestFoundation extends RequestSelection, CallerVerification {}

/** What selects a request's endpoint, checks the proxy's decision for it and applies the header policy to its answer. */
interface RequestSelection {
	readonly table: CompiledEndpointTable
	readonly digests: ReadonlyMap<string, string>
	readonly policy: HeaderPolicy
}

function requestSelection(artifact: ContractArtifact, variables: FrameworkVariables): RequestSelection {
	return {
		table: compileEndpointTable(artifact),
		digests: new Map(artifact.endpoints.map((row) => [row.id, endpointDigest(artifact, row)])),
		policy: applicationPolicy(artifact.csp, variables.operationsOrigin),
	}
}

function requestFoundation(artifact: ContractArtifact, variables: FrameworkVariables, iam: IamKeySource): RequestFoundation {
	return { ...requestSelection(artifact, variables), ...callerVerification(artifact, variables, iam) }
}

function callerVerification(artifact: ContractArtifact, variables: FrameworkVariables, iam: IamKeySource): CallerVerification {
	return {
		verifier: new TokenVerifier({ getJwks: () => platformCall(() => iam.getJwks()), issuer: variables.issuer }),
		audience: variables.iamAppId,
		...actionCatalogOf(artifact),
	}
}

export interface WorkerSelectionOptions {
	/** The contract artifact the build compiled, in its shared encoding (`BootOptions.approvedContract`). */
	readonly approvedContract: string
	readonly environment: CapturedEnvironment
}

/**
 * What the Cloudflare Worker selects a request with, built once per environment from the bundled artifact and the
 * environment alone: the decoded artifact, the compiled table, the rows' digests and the header policy, shared by its
 * static answers (`bootStatics`) and its relays (`bindWorkerRelays`). `relays` says whether the artifact declares one.
 */
export interface WorkerSelection extends RequestSelection {
	readonly artifact: ContractArtifact
	readonly environment: CapturedEnvironment
	readonly variables: FrameworkVariables
	readonly relays: boolean
}

/** `null` when the artifact or the framework variables have a problem: the Worker hands every request to the object, whose boot reports it. */
export function workerSelection(options: WorkerSelectionOptions): WorkerSelection | null {
	const problems: string[] = []
	let artifact: ContractArtifact
	try {
		artifact = approvedArtifact(options.approvedContract, options.environment.framework, problems)
	} catch {
		return null
	}
	const variables = readFramework(options.environment.framework, artifact.app, problems)
	if (problems.length > 0) {
		return null
	}
	return {
		...requestSelection(artifact, variables),
		artifact,
		environment: options.environment,
		variables,
		relays: Object.values(artifact.mounts).some((mount) => mount.kind === 'relay'),
	}
}

/**
 * Whether the encoded artifact may declare a relay, read without decoding it, so a Worker without one never parses the
 * artifact for a request no static endpoint may answer. Sound for the shared encoding: it is `JSON.stringify` without
 * whitespace, so every relay mount and row holds `"kind":"relay"`, and a string value escapes each of its quotes.
 */
export function mayDeclareRelay(approvedContract: string): boolean {
	return approvedContract.includes('"kind":"relay"')
}

/**
 * What the Cloudflare Worker serves the SPA and link mounts with, from its selection: no application module, no
 * database, no object. `null` when a mount's browser config has a problem: the object's boot reports it, and the Worker
 * hands every static request to the object.
 */
export function bootStatics(
	selection: WorkerSelection,
	options: { readonly iam: IamKeySource; readonly assets: SpaAssets | undefined },
): StaticRuntime | null {
	const problems: string[] = []
	const { artifact, environment, variables, table, digests, policy } = selection
	const configs = mountConfigs(artifact, environment, operationsSettings(environment.framework, problems), problems)
	if (problems.length > 0) {
		return null
	}
	return {
		table,
		digests,
		endpoints: staticEndpoints(artifact, configs),
		policy,
		parts: { verification: callerVerification(artifact, variables, options.iam), assets: options.assets ?? null },
	}
}

/**
 * Where the Worker's relay requests report a 5xx: the server log, and Operations when the environment has a valid DSN.
 * Built from the selection, so a request refused before the application loads is reported too.
 */
export function relayFailures(
	selection: WorkerSelection,
	options: { readonly operationsFetch?: (request: Request) => Promise<Response> } = {},
): FailureReports {
	const operations = operationsSettings(selection.environment.framework, [])
	const reporter = operations === null ? null : operationsReporter({
		...operations,
		source: 'fabrika.requests',
		scrubber: environmentScrubber(selection.environment),
		...(options.operationsFetch === undefined ? {} : { fetch: options.operationsFetch }),
	})
	return new FailureReports(reporter, { reveal: null })
}

/** A relay row the Worker answers, with its relay's handler. */
export interface WorkerRelay {
	readonly row: EndpointRow
	readonly relay: RelayHandler
}

/** What the Cloudflare Worker answers relay rows with: their handlers by row id. */
export type WorkerRelays = ReadonlyMap<string, WorkerRelay>

/**
 * The relays the Cloudflare Worker runs (ADR-0100): each relay's handler and egress, bound from the approved artifact
 * and the application's own leaf, read off its contract. It never builds the handler tree, so no `deps` are built and
 * no step's handler is bound; it binds no database, no workload credential and no IAM. The egress guard goes on the
 * isolate's global `fetch`, and a client certificate is refused, since a Worker's `fetch` presents none. Throws
 * `BootError` with every problem.
 */
export function bindWorkerRelays(app: ContractImplementation, selection: WorkerSelection): WorkerRelays {
	const problems: string[] = []
	installEgressGuard()
	const { artifact, environment } = selection
	const relays = Object.entries(app.contract.surface).flatMap(([name, mount]) =>
		SURFACE_SECTIONS.some((section) => section === name) || typeof mount !== 'object' || !('kind' in mount) || mount.kind !== 'relay'
			? []
			: [{ name, mount }]
	)
	const certificates = readCertificateVariables(
		Object.fromEntries(relays.map(({ name }) => [relaySite(name), approvedReach(relaySite(name), artifact)])),
		environment.application,
		{ presentsClientCertificates: false },
		problems,
	)
	const rows = new Map<string, WorkerRelay>()
	for (const { name, mount } of relays) {
		// The leaf `serve` puts in the tree, without its dependencies (ADR-0100): read off the contract itself.
		const handler = handlerOf(mount)
		const leaf = typeof handler === 'function' ? siteHandler((args) => Reflect.apply(handler, undefined, [args]), mount.declared ?? {}) : undefined
		const relay = relayHandlerOf(name, mount, leaf, artifact, certificates, isolateJwks(), problems)
		for (const row of relay === null ? [] : artifact.endpoints) {
			if (relay !== null && row.kind === 'relay' && row.source.kind === 'mount' && row.source.name === name) {
				rows.set(row.id, { row, relay })
			}
		}
	}
	const approved = Object.entries(artifact.mounts).filter(([, mount]) => mount.kind === 'relay').map(([name]) => name)
	const missing = approved.find((name) => !relays.some((relay) => relay.name === name))
	if (missing !== undefined) {
		problems.push(`relay '${missing}' is in the approved contract, and the application declares no relay of that name`)
	}
	if (problems.length > 0) {
		throw new BootError(problems)
	}
	return rows
}

export function boot(app: ContractImplementation, options: BootOptions): ContractApp {
	const binding: Binding = { release: null }
	try {
		return bootOnce(app, options, binding)
	} catch (error) {
		// A failed boot releases the data layer it bound, so a later boot of the same application binds it again.
		binding.release?.()
		throw error
	}
}

/** What `bootOnce` bound: released when the boot fails, kept when it succeeds. */
interface Binding {
	release: (() => void) | null
}

function bootOnce(app: ContractImplementation, options: BootOptions, binding: Binding): ContractApp {
	const problems: string[] = []
	installEgressGuard()
	// What a handler reaches through these is the platform's own request, which no site's egress covers.
	const objects = options.files === undefined ? undefined : platformFacility(options.files)
	const membershipRpc = options.membership === undefined ? undefined : platformFacility(options.membership)
	const terminalRpc = options.terminals === undefined ? undefined : platformFacility(options.terminals)
	const workloadTokens = options.workloadTokens === undefined ? undefined : platformFacility(options.workloadTokens)
	const variables = readFramework(options.environment.framework, app.contract.vocabulary.app, problems)
	if (options.compiledContract !== undefined && options.approvedContract !== undefined) {
		problems.push('compiledContract and approvedContract are both set: the test kit passes the first, a runtime adapter the second')
	}
	const artifact = options.compiledContract !== undefined
		? checkedCompiled(options.compiledContract, options.environment.framework, problems)
		: options.approvedContract === undefined
		? compiledArtifact(app, options.environment.framework, problems)
		: approvedArtifact(options.approvedContract, options.environment.framework, problems)
	const proxySecret = readProxySecret(options.environment.framework, options.requireProxySecret === true, problems)
	const tokens = new SignedTokens(runtimePurposes(app.contract, artifact, problems), readTokenKeys(options.environment.framework, artifact, problems))
	const origin = readAppOrigin(options.environment.framework, problems)
	const url = appUrl(artifact, origin)
	const operations = operationsSettings(options.environment.framework, problems)
	const scrubber = environmentScrubber(options.environment)
	const reporterFor = (source: ReportSource): OperationsReporter | null =>
		operations === null
			? null
			: operationsReporter({ ...operations, source, scrubber, ...(options.operationsFetch === undefined ? {} : { fetch: options.operationsFetch }) })
	const owned = new Set(Object.values(artifact.tables).flatMap((table) => table.scope.mode === 'dimension' ? [table.scope.dimension] : []))
	const containers = containersOf(artifact.dimensions)
	unservable(artifact, options.assets, owned, containers, problems)
	sqliteProblems(artifact, options.database, problems)
	// This runtime's own: what another `boot` call mints, application code's included, its stores refuse.
	const issuer = createCapabilityIssuer(artifact.relationActions)
	const fileKinds = storedFileKinds(artifact, app.database, objects, problems, options.fileRetentionMs ?? 0)
	const bound = contractDatabase(app.database, options.database, issuer.authority, options.projectWakes, problems)
	binding.release = bound?.release ?? null
	const framework = bound?.framework ?? null
	frameworkProblems(artifact, framework, problems)
	const database = bound?.database ?? null
	const data = bound?.data ?? null
	const foundation = requestFoundation(artifact, variables, options.iam)
	const { verifier, table } = foundation
	const workloadReporter = reporterFor('fabrika.workloads')
	const workloads = workloadCredentials({
		artifact,
		framework: options.environment.framework,
		audience: variables.iamAppId,
		source: workloadTokens,
		verifier,
		...(workloadReporter === null ? {} : { reporter: workloadReporter }),
	}, problems)
	const connect = wireImports({
		artifact,
		snapshots: app.connect ?? {},
		framework: options.environment.framework,
		bindings: Object.fromEntries(
			Object.entries(options.connectBindings ?? {}).map((
				[name, binding],
			): [string, ConnectFetch] => [name, (request) => platformCall(() => binding(request))]),
		),
		fallback: (request) => platformCall(() => fetch(request)),
	}, problems)
	const configs = mountConfigs(artifact, options.environment, operations, problems)
	// A token of a deployed IAM never carries a loopback issuer, so a deployed application is never local.
	const local = variables.issuer !== '' && isLoopbackHost(new URL(variables.issuer).hostname)
	const providers = options.emailProviders ?? builtinEmailProviders
	const mail = resolveMailTransports({
		artifact,
		framework: options.environment.framework,
		application: options.environment.application,
		own: app.mail,
		standIn: options.mailStandIn,
		registry: local ? { ...options.localEmailProviders, ...providers } : providers,
		keyScope: { issuer: variables.issuer, appId: variables.iamAppId },
		local,
	}, problems)
	const certificates = readCertificateVariables(
		Object.fromEntries(Object.keys(artifact.declared ?? {}).map((site) => [site, approvedReach(site, artifact)])),
		options.environment.application,
		{ presentsClientCertificates: options.presentsClientCertificates === true },
		problems,
	)
	const declaresServices = Object.keys(artifact.services ?? {}).length > 0
	if (declaresServices && options.services === undefined) {
		problems.push(
			options.servicesRefused
				?? 'the contract declares a private service, which this runtime does not run (ADR-0097: one runs on Cloudflare and on Google Cloud)',
		)
	}
	// A transport only for a contract that declares a service, so nothing else ever reaches one; the cap is the approved one.
	const serviceBinding = options.services
	const serviceArtifacts = artifact.services ?? {}
	const services: ServiceTransport | null = !declaresServices || serviceBinding === undefined ? null : (name, request, signal) => {
		const service = Object.hasOwn(serviceArtifacts, name) ? serviceArtifacts[name] : undefined
		return service === undefined ? Promise.reject(new Error('undeclared service')) : serviceBinding(name, service.maxInstances, request, signal)
	}
	if (problems.length > 0) {
		throw new BootError(problems)
	}

	const rows = new Map(artifact.endpoints.map((row) => [row.id, row]))
	// Built from the artifact, as the Cloudflare Worker builds them (`bootStatics`); the surface must match it, below.
	const statics = staticEndpoints(artifact, configs)
	const endpoints = new Map<string, ServedEndpoint>()
	const relays = new Map<string, ServedRelay>()
	const jwks = options.jwksFetch === undefined ? isolateJwks() : jwksRegistry(options.jwksFetch)
	const handlers = app.handlers(options.environment.application, { capabilities: issuer.authority })
	const declared = new Set<string>()
	for (const [name, mount] of Object.entries(app.contract.surface)) {
		if (SURFACE_SECTIONS.some((section) => section === name) || typeof mount !== 'object' || !('kind' in mount)) {
			continue
		}
		if (mount.kind === 'health') {
			const row = rows.get(name)
			if (row !== undefined) {
				endpoints.set(name, { kind: 'health', row })
			}
		} else if (mount.kind === 'spa') {
			const approvedSpa = artifact.mounts[name]
			if (approvedSpa?.kind !== 'spa' || approvedSpa.prefix !== mount.prefix || approvedSpa.dir !== mount.dir) {
				problems.push(unapproved(`mount '${name}'`, 'prefix or directory'))
			}
			for (const id of [name, spaPrefixRowId(name)]) {
				const served = statics.get(id)
				if (served !== undefined) {
					endpoints.set(id, served)
				}
			}
		} else if (mount.kind === 'rpc' || mount.kind === 'link') {
			const approvedMount = artifact.mounts[name]
			if (approvedMount?.kind !== mount.kind || approvedMount.prefix !== mount.prefix) {
				problems.push(unapproved(`mount '${name}'`, 'kind or prefix'))
			}
			if (mount.kind === 'link') {
				if (approvedMount?.kind === 'link' && approvedMount.spa !== mount.spa) {
					problems.push(unapproved(`mount '${name}'`, 'directory'))
				}
				const served = statics.get(name)
				if (served !== undefined) {
					endpoints.set(name, served)
				}
			}
			for (const { id, path, procedure } of declaredProcedures(name, mount.procedures)) {
				declared.add(id)
				const row = rows.get(id)
				if (isCredentialed(row)) {
					if (row.kind !== procedure.type) {
						problems.push(unapproved(`procedure '${id}'`, `kind (${procedure.type})`))
					}
					if ((procedure.input === null) !== (row.input === null) || (procedure.output === null) !== (row.output === null)) {
						problems.push(unapproved(`procedure '${id}'`, 'input or output'))
					}
				}
				const bound = boundHandler(path.reduce<unknown>(childAt, handlers), id, `procedure '${id}'`, procedure.type, artifact, problems)
				if (row?.kind === 'public') {
					const served = publicEndpoint(row, procedure, bound, artifact, workloads, options, problems)
					if (served !== null) {
						endpoints.set(id, served)
						const issuer = challengeIssuerEndpoint(served, rows, artifact, options, problems)
						if (issuer !== null) {
							endpoints.set(issuer.row.id, issuer)
						}
					}
					continue
				}
				if (!isCredentialed(row)) {
					problems.push(`procedure '${id}' has no endpoint row`)
				} else if (bound === null) {
					problems.push(`procedure '${id}' has no handler; add it to handlers`)
				} else {
					endpoints.set(id, {
						kind: 'procedure',
						row,
						input: procedure.input,
						output: procedure.output,
						handler: bound.handler,
						facilities: siteFacilities(facilitiesOf(artifact, row), bound.declaration),
						connect: siteConnect(connect.get(id), bound.declaration),
						...servicesOf(bound),
						site: servedSite(procedure.type, bound),
						...(mount.kind === 'rpc' ? { group: true } : {}),
						...callerOfSite(id, bound.caller, artifact, problems),
						...liveOfSite(row, bound, mount.kind === 'rpc' && procedure.type === 'query', artifact, data, problems),
						...egressOf(bound, certificates),
						...bindsOf(id, bound.declaration, artifact, problems),
						...admissionOf(id, artifact, options, problems),
						...queryOf(id, artifact),
					})
				}
			}
		} else if (mount.kind === 'webhook') {
			declared.add(name)
			const row = rows.get(name)
			const bound = boundHandler(childAt(handlers, name), name, `webhook '${name}'`, 'mutation', artifact, problems)
			const credential: WorkloadCredential | undefined = workloads.get(workloadSite('webhook', name))
			const approved = artifact.mounts[name]
			if (row === undefined || bound === null) {
				problems.push(`webhook '${name}' has no handler; add handlers.${name}: ({ input, ctx }) => …`)
			} else if (approved?.kind !== 'webhook' || !sameActions(approved.actions, mount.actions)) {
				problems.push(unapproved(`webhook '${name}'`, 'actions'))
			} else if (credential !== undefined) {
				endpoints.set(name, {
					kind: 'webhook',
					row,
					webhook: name,
					scheme: approved.scheme,
					boundTo: approved.boundTo,
					timeoutMs: approved.timeoutMs,
					actions: approved.actions,
					input: mount.input,
					handler: bound.handler,
					credential,
					site: bound.site ? (bound.declaration ?? undefined) : undefined,
				})
			}
		} else if (mount.kind === 'relay') {
			declared.add(relaySite(name))
			for (const step of Object.keys(mount.steps)) {
				declared.add(`${name}.steps.${step}`)
			}
			const relay = relayEndpoint(name, mount, childAt(handlers, name), artifact, workloads, certificates, jwks, problems)
			if (relay !== null) {
				relays.set(name, relay)
				for (const row of artifact.endpoints) {
					if (row.kind === 'relay' && row.source.kind === 'mount' && row.source.name === name) {
						endpoints.set(row.id, { kind: 'relay', row, relay })
					}
				}
			}
		}
	}
	const membership = membershipRpc === undefined ? null : new IamMembership(membershipRpc, variables.iamAppId)
	const notify: NotifyRules = Object.freeze({
		declared: artifact.notifications === true,
		actions: new Set(Object.keys(artifact.actions)),
		dimensions: new Set(Object.keys(artifact.dimensions)),
		opens: (pathname: string) => {
			const plan = planEndpoint(table, 'GET', pathname)
			return plan.outcome === 'endpoint' && (plan.endpoint.kind === 'spa' || plan.endpoint.kind === 'public-spa')
		},
		locate: (dimension: string, key: string, using: Session) =>
			database === null || !owned.has(dimension) ? null : database.locate(dimension, key, using),
	})
	const memberChanges = memberChangesReading(artifact, membership, workloads, bound?.data ?? null, framework, problems)
	const failures = new FailureReports(reporterFor('fabrika.requests'), { reveal: options.revealHandlerErrors ?? null })
	const liveKeys = readLiveKeys(options.environment.framework[FABRIKA_LIVE_KEYS], options.environment.framework[FABRIKA_CONTRACT_DIGEST], problems)
	const hub = options.live ?? null
	const liveTables = contractLiveTables(artifact)
	const standing = options.environment.framework[FABRIKA_LIVE_TRIGGERS]?.trim() || framework?.live.standing(liveTables) || ''
	const teller = artifact.realtime !== true || framework === null || data === null ? null : new LiveTeller({
		to: hub === null || liveKeys === null ? null : { hub, keys: liveKeys },
		tables: liveTables,
		standing,
		changes: framework.live,
		data,
		unanswered: (table, view, error) => failures.unanswered(table, view, error),
		silent: (why) => failures.silent(why),
	})
	const answers = framework === null || data === null || artifact.realtime !== true || hub === null || liveKeys === null
		? null
		: new LiveAnswers({
			keys: liveKeys,
			standing,
			changes: framework.live,
			data,
			report: options.liveReport ?? null,
		})
	const live: LiveReach = Object.freeze({
		declared: artifact.realtime === true,
		dimensions: new Set(Object.keys(artifact.dimensions)),
		hub,
		teller,
		answers,
	})
	const jobs = bindJobs({
		artifact,
		handlers,
		database,
		framework,
		notify,
		live,
		ownedDimensions: owned,
		reporter: reporterFor('fabrika.jobs') ?? logReporter,
		credentials: workloads,
		mint: issuer.mint,
		data,
		fileKinds,
		frameworkJobs: [
			...(memberChanges === null ? [] : [memberChanges]),
			...(fileKinds?.scans === true
				? [{
					name: FILE_SCAN_JOB,
					schedule: FILE_SCAN_SCHEDULE,
					timeoutMs: SCAN_LIMITS.jobTimeoutMs,
					run: (reporter: OperationsReporter, signal: AbortSignal) => fileKinds.scanPass(options.scanner ?? null, reporter, signal),
				}]
				: []),
			...(fileKinds === null ? [] : [{
				name: FILE_SWEEP_JOB,
				schedule: FILE_SWEEP_SCHEDULE,
				timeoutMs: FILE_SWEEP_TIMEOUT_MS,
				run: (_reporter: OperationsReporter, signal: AbortSignal) => fileKinds.sweep(signal),
			}]),
		],
		membership,
		capabilities: issuer.authority,
		containers,
		...(options.revealHandlerErrors === undefined ? {} : { revealHandlerErrors: options.revealHandlerErrors }),
		mail,
		tokens,
		url,
		publicEgress: publicEgressRules(options.environment.framework, options.resolveHost ?? null),
		certificates,
		...(services === null ? {} : { services }),
		...(options.jobSchedule === undefined ? {} : { schedule: options.jobSchedule }),
	}, problems)
	for (const id of jobs.declared) {
		declared.add(id)
	}
	for (const [name, declaration] of Object.entries(app.contract.surface.exports ?? {})) {
		const base = exportBase(name, declaration.version)
		for (const { path, procedure } of declaredProcedures(name, declaration.procedures)) {
			const id = [base, ...path.slice(1)].join('.')
			const at = ['exports', ...path]
			declared.add(at.join('.'))
			const row = rows.get(id)
			const bound = boundHandler(at.reduce<unknown>(childAt, handlers), id, `export procedure '${id}'`, 'query', artifact, problems)
			if (!isCredentialed(row)) {
				problems.push(`export procedure '${id}' has no endpoint row`)
			} else if (bound === null) {
				problems.push(`export procedure '${id}' has no handler; add it to handlers.${at.join('.')}`)
			} else {
				endpoints.set(id, {
					kind: 'procedure',
					row,
					input: procedure.input,
					output: procedure.output,
					handler: bound.handler,
					facilities: NO_FACILITIES,
					readOnly: true,
					site: servedSite('query', bound),
					...egressOf(bound, certificates),
					...admissionOf(id, artifact, options, problems),
				})
			}
		}
		const row = rows.get(base)
		const description = exportDescription(artifact, name)
		if (isCredentialed(row) && description !== null) {
			endpoints.set(base, { kind: 'description', row, description })
		}
	}
	// The framework's push rows (ADR-0088) are served by the framework, never by a handler.
	const pushWorker = rows.get(PUSH_WORKER_ROW_ID)
	if (isCredentialed(pushWorker) && pushWorker.source.kind === 'push') {
		endpoints.set(pushWorker.id, { kind: 'push-worker', row: pushWorker })
	} else if (artifact.notifications === true) {
		problems.push('the contract declares notifications, and its artifact has no service worker row')
	}
	const pushSubscription = rows.get(PUSH_SUBSCRIPTION_ROW_ID)
	if (isCredentialed(pushSubscription) && pushSubscription.source.kind === 'push') {
		const admission = procedureAdmission(pushSubscription.id, artifact, admissionOptions(options), problems)
		const key = options.pushKey ?? readPushKeys(options.environment.framework[FABRIKA_PUSH_KEYS], problems)[0]?.publicKey ?? null
		if (key !== null && !isVapidPublicKey(key)) {
			problems.push('the VAPID public key the runtime adapter passes is no unpadded base64url P-256 point')
		}
		if (admission !== null) {
			endpoints.set(pushSubscription.id, { kind: 'push-subscription', row: pushSubscription, admission, key })
		}
	} else if (artifact.notifications === true) {
		problems.push('the contract declares notifications, and its artifact has no subscription row')
	}
	const pushInbox = rows.get(PUSH_INBOX_ROW_ID)
	if (isCredentialed(pushInbox) && pushInbox.source.kind === 'push') {
		const admission = procedureAdmission(pushInbox.id, artifact, admissionOptions(options), problems)
		if (admission !== null) {
			endpoints.set(pushInbox.id, { kind: 'push-inbox', row: pushInbox, admission })
		}
	} else if (artifact.notifications === true) {
		problems.push('the contract declares notifications, and its artifact has no inbox row')
	}
	const rule = callerOf(app.contract)
	const liveCaller = rule === undefined ? {} : callerOfSite(LIVE_SOCKET_ROW_ID, rule, artifact, problems)
	for (const [id, kind] of [[LIVE_SOCKET_ROW_ID, 'live-socket'], [LIVE_RENEW_ROW_ID, 'live-renew']] as const) {
		const row = rows.get(id)
		if (isCredentialed(row) && row.source.kind === 'live') {
			endpoints.set(id, { kind, row, ...liveCaller })
		} else if (artifact.realtime === true) {
			problems.push(`the contract declares realtime, and its artifact has no row '${id}'`)
		}
	}
	if (live.declared && live.hub !== null && liveKeys === null) {
		problems.push('the contract declares realtime, and the environment holds no FABRIKA_LIVE_KEYS, without which its hub admits no grant')
	}
	undeclaredHandlers(handlers, declared, [], problems)
	if (artifact.notifications === true && data === null) {
		problems.push(
			"the contract declares notifications, whose subscriptions live in the framework's tables on @fabrika/db: pass serve(contract, { database: scoped(tables) })",
		)
	}
	if (data === null && kitOriginOf(app.contract) === 'tableless') {
		servedWithoutData(endpoints, problems)
	}
	const site = [...endpoints.values()].find((served) =>
		served.kind === 'public' || ((served.kind === 'procedure' || served.kind === 'webhook') && served.site !== undefined)
	)
	if (site !== undefined && data === null) {
		problems.push(`'${site.row.id}' reaches data through ctx.db, which runs on @fabrika/db: pass serve(contract, { database: scoped(tables) })`)
	}
	const relay = [...relays.keys()][0]
	if (relay !== undefined && data === null) {
		problems.push(`relay '${relay}' runs its steps through @fabrika/db: pass serve(contract, { database: scoped(tables) })`)
	}
	if (artifact.terminal !== undefined && options.terminals === undefined) {
		problems.push(
			'the contract declares a terminal, and the runtime adapter supplies no IAM transport for its identifications (the IAM binding on Cloudflare; FABRIKA_IAM_RPC_URL and FABRIKA_IAM_RPC_KEY on Bun)',
		)
	}
	const asking = [...endpoints.values()].find(asksIam)
	if (asking !== undefined && options.membership === undefined) {
		problems.push(
			`'${asking.row.id}' asks IAM to create a scope, manage members, issue a link or sign a person out, and the runtime adapter supplies no IAM membership transport (the IAM binding on Cloudflare; FABRIKA_IAM_RPC_URL and FABRIKA_IAM_RPC_KEY on Bun)`,
		)
	}
	if (membership !== null && !membership.signsOut) {
		const signing = Object.entries(artifact.declared ?? {}).find(([, reach]) => reach.signsOut !== undefined)
		if (signing !== undefined) {
			problems.push(`'${signing[0]}' signs people out, and the IAM membership transport the runtime adapter supplies has no signOut`)
		}
	}
	if (problems.length > 0) {
		throw new BootError(problems)
	}

	const runtime = new ContractRuntime({
		...foundation,
		notify,
		endpoints,
		proxySecretDigest: proxySecret,
		database,
		ownedDimensions: owned,
		containers,
		relations: new Map(Object.entries(artifact.relations ?? {}).map(([name, relation]) => [name, relation.dimension])),
		reveals: revealsOf(artifact),
		memberReveals: memberRevealsOf(artifact),
		paths: pathsOf(artifact),
		assets: options.assets ?? null,
		membership,
		terminals: artifact.terminal === undefined ? null : (terminalRpc ?? null),
		framework,
		mint: issuer.mint,
		capabilities: issuer.authority,
		data,
		fileKinds,
		failures,
		// Under `scheduler` a request's kick is its durable wake alone, which the runtime's projection hands to its scheduler.
		kick: options.kickRuns === 'scheduler' ? scheduledKick : jobs.kick,
		publicShare: new InFlightShare(publicShareOf(options.connections ?? DEFAULT_CONNECTIONS)),
		clientVouched: options.clientAddress === 'vouched',
		tokens,
		url,
		origin,
		certificates,
		services,
		live,
		relays,
		servesRelays: options.servesRelays === true,
	})
	return Object.freeze({
		fetch: (request: Request, exec?: RequestExecutionContext) => runtime.fetch(request, exec),
		jobs: jobs.jobs,
		stopKicks: jobs.stopKicks,
		runStep: (mount: string, step: string, input: unknown, context: StepRunContext) => runtime.runStep(mount, step, input, context),
		liveTables,
		release: () => binding.release?.(),
	})
}
