// What the Worker and the job object of a Cloudflare application on Postgres share (ADR-0065): the isolate's one boot of
// the application over the `FABRIKA_DATABASE` Hyperdrive binding, and the event scope every statement runs in. An event
// (a request, an alarm, a repair tick) opens its own postgres.js client and ends it only once the work it handed to
// `waitUntil` settled; the engine reaches the client of the event that runs through `AsyncLocalStorage`.

import {
	FABRIKA_FILE_RETENTION_DAYS,
	FABRIKA_IAM_APP_ID,
	fileRetentionProblem,
	parseAppEnvironmentId,
	parseFileRetentionDays,
	PROXY_SECRET_HEADER,
} from '@fabrika/auth-core'
import { applicationSchema } from '@fabrika/db'
import { isScopedDatabase, type Session } from '@fabrika/db/framework'
import { HYPERDRIVE_CLIENT_MAX, HYPERDRIVE_CLIENT_OPTIONS, type HyperdriveClient, openHyperdrive } from '@fabrika/db/hyperdrive'
import { AsyncLocalStorage } from 'node:async_hooks'
import postgres from 'postgres'
import type { RequestExecutionContext } from '../fetch.js'
import { boot, BootError, type ContractApp } from '../implement/boot.js'
import { runsJobAttempt } from '../implement/capability.js'
import { type CrashEvents, environmentCrashReporter, reportSurvivedCrashes } from '../implement/crashes.js'
import type { CapturedEnvironment } from '../implement/environment.js'
import type { JobClock } from '../jobs/runner.js'
import { environmentScrubber } from '../jobs/scrub.js'
import {
	applicationEnvironment,
	BOOT_RETRY_CAP_MS,
	BOOT_RETRY_MS,
	globalRejectionEvents,
	type ImplementationLoader,
	logBootFailure,
} from './application.js'
import { bindingAssets, bindingKeySource, bindingMembership, bindingTerminals, bindingWorkloadTokens, connectBindings } from './bindings.js'
import { CLOUDFLARE_ASSETS_BINDING, CLOUDFLARE_DATABASE_BINDING, CLOUDFLARE_FILES_BINDING } from './names.js'
import { r2FileObjectStore } from './r2-files.js'
import { applicationObject, applicationObjects, proxySecretOf } from './worker.js'

/** One event's postgres.js client, which the runtime ends after the event's tracked work settled. */
export interface PostgresEventClient extends HyperdriveClient {
	end(options?: { readonly timeout?: number }): Promise<void>
}

export interface PostgresWorkerOptions {
	/**
	 * The contract artifact the build compiled, in its shared encoding (`fabrika/contract.generated.ts`), which boot reads
	 * instead of compiling, and which the Worker's static answers are built from.
	 */
	readonly approvedContract?: string
	/** Where the isolate hears of an unhandled rejection; the global `unhandledrejection` event by default. */
	readonly rejections?: CrashEvents
	/** What posts a report to Operations' ingest; `fetch` by default. */
	readonly operationsFetch?: (request: Request) => Promise<Response>
	/** The jobs' and the alarm's waits and an attempt's deadline; the system clock by default. */
	readonly clock?: JobClock
	/**
	 * Opens one event's client of at most `max` connections from `FABRIKA_DATABASE.connectionString`; `connectHyperdrive`
	 * by default. A client of its own takes `HYPERDRIVE_CLIENT_OPTIONS` too (`@fabrika/db/hyperdrive` says why).
	 */
	readonly connect?: (connectionString: string, max: number) => PostgresEventClient
}

/** The job object re-arms its alarm at least this often while the contract has a job, so a wake nothing projected still runs. */
export const POSTGRES_ALARM_REFRESH_MS = 60_000

/** The path on which the Worker tells the job object that a request left a wake. */
export const WAKE_PATH = '/__fabrika/wake'

/** The milliseconds from now until the earliest wake the request left: digits only. */
export const WAKE_DELAY_HEADER = 'X-Fabrika-Wake-Delay'

/** How long an event's client waits for its queries to finish once the event's work settled, in seconds. */
const CLIENT_END_TIMEOUT_S = 5

const DAY_MS = 86_400_000

/** The problem a contract that declares a private service boots with on Postgres (sprint D4). */
const SERVICES_REFUSED =
	"the contract declares a private service, which an application on Postgres does not run yet; keep it on the Durable Object's SQLite or drop the service"

/**
 * One event's client over the Hyperdrive connection string: at most `max` connections (`HYPERDRIVE_CLIENT_MAX` by
 * default), with the engine's `HYPERDRIVE_CLIENT_OPTIONS`. postgres.js opens no connection until the first statement, so
 * an event that runs none (a static answer, a refusal) costs no socket.
 */
export function connectHyperdrive(connectionString: string, max: number = HYPERDRIVE_CLIENT_MAX): PostgresEventClient {
	// A notice may quote a value, so none is logged.
	return postgres(connectionString, { max, ...HYPERDRIVE_CLIENT_OPTIONS, onnotice: () => {} })
}

/**
 * How the job object's alarm splits the event's `HYPERDRIVE_CLIENT_MAX` connections. The job attempts it starts share
 * `JOB_WORK_CONNECTIONS`, and every statement outside an attempt (the take, a lease renewal, the cancel of a timed-out
 * attempt's statement, the finish) has a connection of its own. On one client, attempts whose statements outlive their
 * deadline (a lock wait, a slow query) held every connection, and the cancel that would stop them queued behind them, so
 * did every other job's renewal and finish: nothing ended them but the server's own timeout. These statements are short
 * and never wait on an attempt's locks, so one connection serves them all:
 * - an attempt's transaction is cancelled before its lease is finished or renewed;
 * - an attempt's `ctx.kick` only records the kick in memory (`kickRecorder`). Its wake, the pending flag
 *   (`markPending`/`takePending` on `fabrika_job_kicks`) and the kicked run come after the attempt committed and its
 *   lease finished, each a statement of its own outside any attempt, and a failed attempt's kicks are dropped. So no
 *   attempt's transaction ever holds a kick row the control connection could wait on (pinned in
 *   `cloudflare-postgres-adapter.test.ts`).
 */
export const JOB_WORK_CONNECTIONS = HYPERDRIVE_CLIENT_MAX - 1
export const JOB_CONTROL_CONNECTIONS = 1

/** The connection string of the environment's Hyperdrive binding; it is a credential, so no message quotes it. */
function connectionStringOf(env: Readonly<Record<string, unknown>>): string {
	const binding = env[CLOUDFLARE_DATABASE_BINDING]
	const connectionString: unknown = typeof binding === 'object' && binding !== null ? Reflect.get(binding, 'connectionString') : undefined
	if (typeof connectionString !== 'string' || connectionString === '') {
		throw new BootError([
			`the ${CLOUDFLARE_DATABASE_BINDING} Hyperdrive binding is missing; the platform binds it to the Worker of an application on Postgres`,
		])
	}
	return connectionString
}

// ─── The event scope ─────────────────────────────────────────────────

/**
 * One event of the Worker or the job object: its client, the projection of the wakes its writes change, and the work it
 * handed to `waitUntil`, which its client outlives.
 */
export class PostgresEvent {
	/** Every statement's client; in the job object's alarm, every statement outside a job attempt's. */
	readonly client: PostgresEventClient
	/** The job attempts' own client, when the event runs jobs (`JOB_WORK_CONNECTIONS`); `null` shares `client`. */
	readonly #work: PostgresEventClient | null
	readonly #project: (transaction: Session) => Promise<void>
	readonly #tracked = new Set<Promise<void>>()

	constructor(client: PostgresEventClient, project: (transaction: Session) => Promise<void>, work: PostgresEventClient | null = null) {
		this.client = client
		this.#project = project
		this.#work = work
	}

	/** The client a statement runs on: a job attempt's on the work client, when there is one, everything else on `client`. */
	clientForStatement(): PostgresEventClient {
		return this.#work !== null && runsJobAttempt() ? this.#work : this.client
	}

	/** `BootOptions.projectWakes` of the event: it runs in the transaction of every change of a wake or a lease. */
	project(transaction: Session): Promise<void> {
		return this.#project(transaction)
	}

	/** Holds `work` until it settled: the client ends only after it. Its rejection is its own to report. */
	track(work: Promise<unknown>): void {
		const settled = work.then(() => undefined, () => undefined)
		this.#tracked.add(settled)
		void settled.then(() => this.#tracked.delete(settled))
	}

	/** The execution context the application's handlers hand their background work to. */
	readonly exec: RequestExecutionContext = { waitUntil: (promise) => this.track(promise) }

	/** Runs `work` in this event's scope: every statement it starts, the work it hands on included, uses this client. */
	run<T>(work: () => T): T {
		return events.run(this, work)
	}

	/** Resolves once every tracked work settled, the work tracked meanwhile included. */
	async settled(): Promise<void> {
		while (this.#tracked.size > 0) {
			await Promise.all(this.#tracked)
		}
	}

	/** Ends the client once the tracked work settled; never rejects. */
	async end(): Promise<void> {
		await this.settled()
		for (const client of this.#work === null ? [this.client] : [this.#work, this.client]) {
			try {
				await client.end({ timeout: CLIENT_END_TIMEOUT_S })
			} catch {
				// A driver error may quote the connection string.
				console.error("fabrika: an event's database client did not end cleanly: driver_failed")
			}
		}
	}
}

const events = new AsyncLocalStorage<PostgresEvent>()

/** The event that runs; a statement outside one is the framework's bug, which the engine answers as no client. */
function currentEvent(): PostgresEvent {
	const event = events.getStore()
	if (event === undefined) {
		throw new Error('a statement ran outside any event of the application: the framework runs every event in its scope')
	}
	return event
}

// ─── The isolate's boot ──────────────────────────────────────────────

/** An isolate's boot: the booted application, or why it failed. It settles either way. */
export type BootOutcome = { readonly app: ContractApp } | { readonly failure: unknown }

/**
 * `app_<id>` of the application `FABRIKA_IAM_APP_ID` names (`<app>@<environment>`): the schema the deploy's provisioning
 * created and set as the runtime role's default `search_path`.
 */
function schemaOf(framework: Readonly<Record<string, string>>): string {
	const parsed = parseAppEnvironmentId(framework[FABRIKA_IAM_APP_ID]?.trim() ?? '')
	if (parsed === null) {
		throw new BootError([`${FABRIKA_IAM_APP_ID} is not an application environment id (allowed: <app>@<env>); the platform writes it into every deploy`])
	}
	return applicationSchema(parsed.app)
}

/**
 * The application of an isolate on Postgres, registered by the generated entrypoint's `createPostgresContractWorker`:
 * the Worker and the job object boot it once and share it. A failed boot is reported once per streak and is retried
 * after a backoff that doubles, by whichever event comes next.
 */
export class PostgresApplication {
	readonly #load: ImplementationLoader
	readonly options: PostgresWorkerOptions
	#outcome: Promise<BootOutcome> | null = null
	#failedBoots = 0
	#retryAt = 0
	#failureReported = false
	#watchingRejections = false

	constructor(load: ImplementationLoader, options: PostgresWorkerOptions) {
		this.#load = load
		this.options = options
	}

	/** Opens a client of the event that is starting, over the environment's Hyperdrive binding, of at most `max` connections. */
	connect(env: Readonly<Record<string, unknown>>, max: number = HYPERDRIVE_CLIENT_MAX): PostgresEventClient {
		return (this.options.connect ?? connectHyperdrive)(connectionStringOf(env), max)
	}

	/**
	 * The isolate's boot, started by the first event that needs it and booted again once a failed boot's backoff has
	 * passed; concurrent events share one boot and one retry. `waitUntil` keeps a failure's report alive.
	 */
	async current(env: Readonly<Record<string, unknown>>, waitUntil: (promise: Promise<unknown>) => void): Promise<BootOutcome> {
		if (this.#outcome === null) {
			this.#outcome = this.#boot(env, waitUntil)
		}
		const pending = this.#outcome
		const outcome = await pending
		if ('failure' in outcome && Date.now() >= this.#retryAt) {
			if (this.#outcome === pending) {
				this.#outcome = this.#boot(env, waitUntil)
			}
			return await this.#outcome
		}
		return outcome
	}

	async #boot(env: Readonly<Record<string, unknown>>, waitUntil: (promise: Promise<unknown>) => void): Promise<BootOutcome> {
		// Without the framework's bindings; `FABRIKA_DATABASE` is framework-owned and no string, so no handler sees it.
		const environment = applicationEnvironment(env)
		const crashes = environmentCrashReporter(environment, this.options.operationsFetch)
		try {
			const app = await this.#bootOnce(env, environment)
			if (crashes !== null && !this.#watchingRejections) {
				this.#watchingRejections = true
				reportSurvivedCrashes(this.options.rejections ?? globalRejectionEvents(), crashes)
			}
			this.#failureReported = false
			this.#failedBoots = 0
			return { app }
		} catch (failure) {
			this.#failedBoots++
			this.#retryAt = Date.now() + Math.min(BOOT_RETRY_MS * 2 ** (this.#failedBoots - 1), BOOT_RETRY_CAP_MS)
			if (!this.#failureReported) {
				this.#failureReported = true
				logBootFailure(failure, environmentScrubber(environment))
				if (crashes !== null) {
					waitUntil(crashes.report('boot_failed', failure))
				}
			}
			return { failure }
		}
	}

	async #bootOnce(env: Readonly<Record<string, unknown>>, environment: CapturedEnvironment): Promise<ContractApp> {
		// Before the application loads: an environment without its database never runs application code.
		connectionStringOf(env)
		// Absent on an older platform, which reads as the default; a value it cannot read is no silent shorter window.
		const retentionDays = parseFileRetentionDays(environment.framework[FABRIKA_FILE_RETENTION_DAYS])
		if (retentionDays === null) {
			throw new BootError([fileRetentionProblem(FABRIKA_FILE_RETENTION_DAYS)])
		}
		const { default: implementation } = await this.#load()
		const database = isScopedDatabase(implementation.database)
			? openHyperdrive({ schema: schemaOf(environment.framework), client: () => currentEvent().clientForStatement() })
			: undefined
		const { approvedContract, operationsFetch } = this.options
		return boot(implementation, {
			environment,
			iam: bindingKeySource(env['IAM']),
			assets: bindingAssets(env[CLOUDFLARE_ASSETS_BINDING]),
			membership: bindingMembership(env['IAM']),
			terminals: bindingTerminals(env['IAM']),
			workloadTokens: bindingWorkloadTokens(env['IAM']),
			connectBindings: connectBindings(env),
			database,
			files: r2FileObjectStore(env[CLOUDFLARE_FILES_BINDING]),
			// A removed file's object outlives its row for the window, as on the object's SQLite.
			fileRetentionMs: retentionDays * DAY_MS,
			// The Worker sets the proxy secret on every request it serves; `boot` checks it.
			requireProxySecret: true,
			// The proxy Worker sets `X-Fabrika-Client-Ip` from `CF-Connecting-IP`, the visitor Cloudflare saw.
			clientAddress: 'vouched',
			// No `connections`: the public in-flight share is a quarter of a pool, and the isolate has none. Each event opens
			// its own client, so the share takes the default, two calls per isolate, as on the SQLite object.
			projectWakes: (transaction) => currentEvent().project(transaction),
			// A request's kick is its wake; the job object runs it from its alarm.
			kickRuns: 'scheduler',
			// The Worker holds the application and the database, so it runs a relay's steps itself (ADR-0100), as Bun does.
			servesRelays: true,
			servicesRefused: SERVICES_REFUSED,
			...(approvedContract === undefined ? {} : { approvedContract }),
			...(operationsFetch === undefined ? {} : { operationsFetch }),
		})
	}
}

let registered: PostgresApplication | null = null

/** Registers the isolate's application; the job objects constructed from here on boot it. */
export function registerPostgresApplication(load: ImplementationLoader, options: PostgresWorkerOptions): PostgresApplication {
	registered = new PostgresApplication(load, options)
	return registered
}

/** The application the generated entrypoint registered, or `null` before it did. */
export function registeredPostgresApplication(): PostgresApplication | null {
	return registered
}

// ─── The job object, as the Worker reaches it ────────────────────────

/** The job object of the environment: the object `FABRIKA_APPLICATION_OBJECT` names, as the SQLite Worker reaches its own. */
export function jobObject(env: Readonly<Record<string, unknown>>): (request: Request) => Promise<Response> {
	return applicationObject(env, applicationObjects(env).object)
}

/** Tells the job object that a wake is due in `delay` ms; it lowers its alarm to it, never raises it. */
export async function notifyWake(env: Readonly<Record<string, unknown>>, delay: number): Promise<void> {
	const response = await jobObject(env)(
		new Request(`https://application.invalid${WAKE_PATH}`, {
			method: 'POST',
			headers: { [PROXY_SECRET_HEADER]: proxySecretOf(env), [WAKE_DELAY_HEADER]: String(Math.max(0, Math.ceil(delay))) },
			redirect: 'manual',
		}),
	)
	await response.body?.cancel()
	if (!response.ok) {
		throw new Error(`the job object answered a wake with ${response.status}`)
	}
}
