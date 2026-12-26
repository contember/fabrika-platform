// ─── Cloudflare Workers adapter, Postgres through Hyperdrive ─────────
//
// The entry `fabrika app build --database=postgres` writes for a Cloudflare application whose config chooses Postgres:
// the stateless Worker boots the application once per isolate and serves every request itself over the
// `FABRIKA_DATABASE` Hyperdrive binding, and a small Durable Object (the class and binding names of ADR-0065, so the
// platform binds it as it binds the SQLite one) runs only the jobs, from its alarm. The database is the operator's: no
// ops channel, no maintenance barrier, no backup or restore runs here (ADR-0065 §10).

import { FABRIKA_SUSPENDED, isSuspended, OPS_PREFIX, opsRefusal, PROXY_SECRET_HEADER, recordRequestId, RELAY_STEP_HEADER } from '@fabrika/auth-core'
import type { LeaseFence, Session } from '@fabrika/db/framework'
import { timingSafeEqual } from 'node:crypto'
import type { ContractWorker } from './cloudflare.js'
import { ALARM_RETRY_MS, ALARM_SLACK_MS, type ImplementationLoader, runScheduled, TICK_HEADER } from './cloudflare/application.js'
import { proxySecretOf } from './cloudflare/bindings.js'
import { assertObjectJurisdiction } from './cloudflare/jurisdiction.js'
import { withLiveSocket } from './cloudflare/live.js'
import {
	JOB_ATTEMPT_CONNECTIONS,
	JOB_ATTEMPTS_PER_ALARM,
	JOB_CONTROL_CONNECTIONS,
	jobObject,
	notifyWake,
	POSTGRES_ALARM_REFRESH_MS,
	type PostgresApplication,
	PostgresEvent,
	type PostgresWorkerOptions,
	registeredPostgresApplication,
	registerPostgresApplication,
	WAKE_DELAY_HEADER,
	WAKE_PATH,
} from './cloudflare/postgres-runtime.js'
import { selectionOf, staticsOf, staticWarnings } from './cloudflare/worker.js'
import type { ContractApp, WorkerSelection } from './implement/boot.js'
import { maintenanceRefusal, REQUEST_ID_HEADER } from './implement/dispatch.js'
import { proxySecretDigest } from './implement/hop.js'
import { answerStatic, maybeStatic, type StaticRuntime } from './implement/statics.js'
import { type JobClock, type JobScheduler, systemClock } from './jobs/runner.js'

export { HYPERDRIVE_CLIENT_MAX } from '@fabrika/db/hyperdrive'
export { markProductionProcess } from '@fabrika/db/production'
export type { CloudflareExecutionContext, CloudflareScheduledController, ContractWorker } from './cloudflare.js'
export type { ImplementationLoader } from './cloudflare/application.js'
export { FabrikaLiveObject, liveObjectOf, type LiveObjectSocket, type LiveObjectState } from './cloudflare/live.js'
export {
	connectHyperdrive,
	POSTGRES_ALARM_REFRESH_MS,
	type PostgresEventClient,
	type PostgresWorkerOptions,
	WAKE_DELAY_HEADER,
	WAKE_PATH,
} from './cloudflare/postgres-runtime.js'
export { serviceClasses, type ServiceContainer, type ServiceState } from './cloudflare/service.js'

// ─── The Worker ──────────────────────────────────────────────────────

/**
 * The Worker module of a Cloudflare contract application on Postgres, called only by the generated entrypoint, which
 * also exports `FabrikaJobObject` as `FabrikaApplication`. `fetch` serves the SPA and link mounts' files from the bundled
 * artifact as the SQLite Worker does, and every other request on the isolate's booted application, with a postgres.js
 * client of its own that ends once the work the request handed to `waitUntil` settled; a relay request runs its steps
 * here too (ADR-0100). A request whose writes left a wake (a kick, a claim) tells the job object afterwards, which lowers
 * its alarm to it; the isolate's first request tells it a wake is due now, which starts the scheduler of a fresh
 * environment. `scheduled` forwards the repair tick to the job object. An ops request is refused: a Postgres environment
 * has no ops channel (ADR-0065 §10).
 *
 * While the Worker holds `FABRIKA_SUSPENDED` (Control took the environment offline), it serves its static files and
 * answers every other request 503 with `Retry-After`, as the SQLite object does in maintenance `closed`: the application
 * neither boots nor opens a connection, and the repair tick is not forwarded.
 */
export function createPostgresContractWorker(load: ImplementationLoader, options: PostgresWorkerOptions = {}): ContractWorker {
	const application = registerPostgresApplication(load, options)
	const selections = new WeakMap<object, WorkerSelection | null>()
	const statics = new WeakMap<object, StaticRuntime | null>()
	const warnings = staticWarnings('the application')
	/** Whether this isolate told the job object to start its scheduler, or is telling it now. */
	let started = false
	return {
		async fetch(request, env, exec) {
			recordRequestId(exec, request.headers.get(REQUEST_ID_HEADER))
			if (new URL(request.url).pathname.startsWith(OPS_PREFIX)) {
				return opsRefusal()
			}
			// A static answer needs neither the application's module nor the database.
			if (maybeStatic(request)) {
				const selection = selectionOf(selections, env, options.approvedContract)
				const runtime = selection === null ? null : staticsOf(statics, env, selection)
				if (runtime === null) {
					warnings.unbuilt()
				}
				const served = runtime === null ? null : await answerStatic(runtime, request, warnings.unserved)
				if (served !== null) {
					return served
				}
			}
			if (suspended(env)) {
				return maintenanceRefusal()
			}
			const secret = proxySecretOf(env)
			const outcome = await application.current(env, (promise) => exec.waitUntil(promise))
			if ('failure' in outcome) {
				throw outcome.failure
			}
			const { app } = outcome
			if (!started && (app.jobs.scheduler?.jobs.length ?? 0) > 0) {
				started = true
				exec.waitUntil(startScheduler(env, () => {
					started = false
				}))
			}
			// The earliest wake the request's writes left, in epoch milliseconds of this isolate's clock.
			let wakeAt: number | null = null
			const event = new PostgresEvent(application.connect(env), async (transaction) => {
				const delay = await app.jobs.scheduler?.untilNext(transaction)
				if (delay !== undefined && delay !== null) {
					const at = Date.now() + Math.max(0, delay)
					wakeAt = wakeAt === null ? at : Math.min(wakeAt, at)
				}
			})
			const headers = new Headers(request.headers)
			// Only the Worker's own `scheduled` reaches the tick, and no step call crosses a wire here.
			headers.delete(TICK_HEADER)
			headers.delete(RELAY_STEP_HEADER)
			headers.set(PROXY_SECRET_HEADER, secret)
			// From its parts: a runtime that merges `new Request(request, { headers })` (Lopata) would keep a deleted header.
			const served = new Request(request.url, {
				method: request.method,
				headers,
				body: request.body,
				signal: request.signal,
				redirect: 'manual',
			})
			try {
				return await withLiveSocket(request, await event.run(() => app.fetch(served, event.exec)), env)
			} finally {
				exec.waitUntil(finish(event, env, () => wakeAt))
			}
		},
		async scheduled(controller, env) {
			if (suspended(env)) {
				return
			}
			const tick = new Request('https://application.invalid/', {
				method: 'POST',
				headers: { [PROXY_SECRET_HEADER]: proxySecretOf(env), [TICK_HEADER]: String(controller.scheduledTime) },
				redirect: 'manual',
			})
			const response = await jobObject(env)(tick)
			await response.body?.cancel()
			if (!response.ok) {
				throw new Error(`the application's job object answered the repair tick with ${response.status}`)
			}
		},
	}
}

/** Whether Control took the environment offline: the Worker and its job object then run none of the application. */
function suspended(env: Readonly<Record<string, unknown>>): boolean {
	return isSuspended(env[FABRIKA_SUSPENDED])
}

/**
 * The job object hears of nothing on its own: its alarm is unarmed on a fresh environment, and after a redeploy that
 * added the first job. A wake notice due now lowers its alarm to now, and that alarm runs the startup repair (a cron wake
 * per declared job) and arms itself, so the scheduled jobs start with the first traffic of each isolate, not at the next
 * repair tick. A notice that fails lets the isolate's next request try again.
 */
async function startScheduler(env: Readonly<Record<string, unknown>>, failed: () => void): Promise<void> {
	try {
		await notifyWake(env, 0)
	} catch {
		failed()
		console.error('fabrika: the job object did not hear of the first request: wake_failed; the repair tick starts it')
	}
}

/**
 * After the response: once every work the request handed on settled (its writes committed), the job object hears of
 * the earliest wake they left, then the request's client ends. A notice that fails is caught by the object's refresh.
 */
async function finish(event: PostgresEvent, env: Readonly<Record<string, unknown>>, wakeAt: () => number | null): Promise<void> {
	await event.settled()
	const at = wakeAt()
	if (at !== null) {
		try {
			await notifyWake(env, at - Date.now())
		} catch {
			console.error('fabrika: the job object did not hear of a wake: wake_failed; its alarm refresh runs it')
		}
	}
	await event.end()
}

// ─── The job object ──────────────────────────────────────────────────

/** What the job object reads of its `DurableObjectState`. */
export interface JobObjectState {
	readonly storage: { setAlarm(at: number): Promise<void>; getAlarm(): Promise<number | null> }
	waitUntil(promise: Promise<unknown>): void
	blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>
}

/** A repair tick's time and a wake notice's delay: digits only. */
const DIGITS = /^\d{1,16}$/

const digits = (value: string | null): value is string => value !== null && DIGITS.test(value) && Number.isSafeInteger(Number(value))

/**
 * The Durable Object of an application on Postgres; the generated entrypoint exports it as `FabrikaApplication`. It
 * serves no request of the application: it runs the jobs from its alarm over the database the Worker serves. Its alarm
 * is a projection of the wakes in Postgres, which it can only lower from outside a transaction: every change lowers it
 * (its own through `projectWakes`, a request's through the Worker's wake notice), and every alarm re-arms it from the
 * database at most `POSTGRES_ALARM_REFRESH_MS` ahead while the contract has a job, so a projection that was lost still
 * runs within that.
 *
 * While the environment holds `FABRIKA_SUSPENDED`, the object runs nothing: an alarm that fires boots nothing, takes no
 * lease and arms nothing, and a wake notice or a repair tick is answered without effect. Control resumes the environment
 * with a new version and an immediate code update, so this instance never outlives the suspension; the first request or
 * repair tick of the resumed environment starts the scheduler again, as on a fresh one.
 */
export class FabrikaJobObject {
	readonly #state: JobObjectState
	readonly #env: Readonly<Record<string, unknown>>
	readonly #application: PostgresApplication | null
	readonly #clock: JobClock
	/** `proxySecretDigest` of the environment's proxy secret; `null` refuses every request. */
	readonly #secret: Uint8Array | null
	/** Whether this instance ran the scheduler's startup repair, which its first alarm or tick does. */
	#repaired = false
	/** The alarm's reads and writes, one at a time, so two lowerings never raise it between them. */
	#alarmChain: Promise<void> = Promise.resolve()
	/**
	 * While the alarm handler runs: whether an alarm was set since it started. Until one was, the alarm `getAlarm`
	 * answers is the one firing, which arms nothing.
	 */
	#firing: { setSince: boolean } | null = null

	constructor(state: JobObjectState, env: Readonly<Record<string, unknown>>) {
		assertObjectJurisdiction(env, state)
		this.#state = state
		this.#env = env
		this.#application = registeredPostgresApplication()
		this.#clock = this.#application?.options.clock ?? systemClock
		let secret: string | null
		try {
			secret = proxySecretOf(env)
		} catch {
			secret = null
		}
		this.#secret = secret === null ? null : proxySecretDigest(secret)
	}

	/** Answers only its own Worker: the repair tick and the wake notice. Everything else is a 404, ops refused. */
	async fetch(request: Request): Promise<Response> {
		// Another Worker on the account that binds this class reaches nothing, not even an answer that the object exists.
		if (!this.#fromWorker(request)) {
			return new Response(null, { status: 404 })
		}
		const tick = request.headers.get(TICK_HEADER)
		if (tick !== null) {
			if (!digits(tick)) {
				return new Response(null, { status: 400 })
			}
			return suspended(this.#env) ? new Response(null, { status: 204 }) : await this.#tick()
		}
		const path = new URL(request.url).pathname
		if (path === WAKE_PATH && request.method === 'POST') {
			const delay = request.headers.get(WAKE_DELAY_HEADER)
			if (!digits(delay)) {
				return new Response(null, { status: 400 })
			}
			if (suspended(this.#env)) {
				return new Response(null, { status: 204 })
			}
			await this.#lower(Date.now() + Number(delay))
			return new Response(null, { status: 204 })
		}
		if (path.startsWith(OPS_PREFIX)) {
			// A Postgres environment has no ops channel: its database is the operator's (ADR-0065 §10).
			return opsRefusal()
		}
		return new Response(null, { status: 404 })
	}

	/**
	 * workerd calls it when the alarm is due. It never throws, because after six failures the platform stops retrying:
	 * an internal error arms it again in `ALARM_RETRY_MS` and is reported.
	 */
	async alarm(): Promise<void> {
		if (suspended(this.#env)) {
			return
		}
		this.#firing = { setSince: false }
		let scheduler: JobScheduler | null = null
		let event: PostgresEvent | null = null
		try {
			const app = await this.#app()
			const booted = app.jobs.scheduler
			scheduler = booted
			if (booted === null) {
				return
			}
			const current = this.#event(app)
			event = current
			await current.run(() => this.#wake(booted, current))
		} catch (error) {
			console.error('fabrika: the alarm failed: alarm_failed')
			try {
				await this.#lower(Date.now() + ALARM_RETRY_MS)
			} catch {
				console.error('fabrika: the alarm could not be armed again; the repair tick arms it')
			}
			if (scheduler !== null) {
				const failed = scheduler.failed('alarm', error)
				if (event === null) {
					this.#state.waitUntil(failed)
				} else {
					event.track(failed)
				}
			}
		} finally {
			this.#firing = null
			if (event !== null) {
				// The runs it started go on past the handler, on its client: the client ends once they settled.
				this.#state.waitUntil(event.end())
			}
		}
	}

	/**
	 * One alarm: the startup repair once per instance, then per job a crashed holder reaped and the lease taken for a due
	 * wake (or the pending flag set for the run holding it), until `JOB_ATTEMPTS_PER_ALARM` runs started; the jobs after
	 * that are the next alarm's. The run is handed to the event, not awaited: a long job would hold back every other wake.
	 * No wake is consumed here, only by its run's finish. Last, the alarm is armed from the database.
	 *
	 * The alarm's own statements project nothing: before a take holds the lease, the wake it takes is still due, and a
	 * projection of it would lower the alarm to now, which the arm cannot raise. The arm reads what they left instead.
	 * The runs project as every other write does, in the alarm's event.
	 */
	async #wake(scheduler: JobScheduler, event: PostgresEvent): Promise<void> {
		const own = new PostgresEvent(event.client, () => Promise.resolve())
		await own.run(async () => {
			await this.#repairOnce(scheduler, event)
			const early = await scheduler.earlyBy(ALARM_SLACK_MS)
			if (early > 0) {
				await this.#clock.wait(early, new AbortController().signal)
			}
			// A job whose lease is held past its expiry but which the contract no longer declares is reaped too.
			let started = 0
			for (const job of [...scheduler.jobs, ...(await scheduler.orphans())]) {
				// The rest wait for the next alarm, which the arm below sets to now while one of them is due
				// (`JOB_ATTEMPTS_PER_ALARM`).
				if (started >= JOB_ATTEMPTS_PER_ALARM) {
					break
				}
				const taken = await scheduler.take(job)
				if (taken.reaped) {
					event.track(scheduler.crashed(job))
				}
				const fence: LeaseFence | null = taken.fence
				if (fence !== null) {
					started++
					event.track(event.runAttempt(() => runScheduled(scheduler, job, fence, this.#clock)))
				}
			}
		})
		await this.#arm(scheduler)
	}

	/**
	 * Lowers the alarm to the next wake, at most `POSTGRES_ALARM_REFRESH_MS` ahead while the contract has a job; with
	 * none and nothing pending it arms nothing.
	 */
	async #arm(scheduler: JobScheduler): Promise<void> {
		const delay = await scheduler.untilNext()
		const refresh = scheduler.jobs.length > 0 ? POSTGRES_ALARM_REFRESH_MS : Number.POSITIVE_INFINITY
		const ahead = Math.min(delay === null ? Number.POSITIVE_INFINITY : Math.max(0, delay), refresh)
		if (Number.isFinite(ahead)) {
			await this.#lower(Date.now() + ahead)
		}
	}

	/** The startup repair once per instance; a failure is reported and the next alarm repairs. */
	async #repairOnce(scheduler: JobScheduler, event: PostgresEvent): Promise<void> {
		if (this.#repaired) {
			return
		}
		try {
			this.#repaired = await scheduler.repair()
		} catch (error) {
			this.#repairFailed(scheduler, error, event)
		}
	}

	#repairFailed(scheduler: JobScheduler, error: unknown, event: PostgresEvent): void {
		console.error("fabrika: the job scheduler's repair failed: repair_failed")
		event.track(scheduler.failed('repair', error))
	}

	/** The repair tick: the startup repair again, then the alarm armed, which also starts the alarm of a fresh environment. */
	async #tick(): Promise<Response> {
		const app = await this.#app()
		const scheduler = app.jobs.scheduler
		if (scheduler === null) {
			return new Response(null, { status: 204 })
		}
		const event = this.#event(app)
		try {
			return await event.run(async () => {
				try {
					this.#repaired = (await scheduler.repair()) || this.#repaired
					await this.#arm(scheduler)
				} catch (error) {
					this.#repairFailed(scheduler, error, event)
					return new Response(null, { status: 500 })
				}
				return new Response(null, { status: 204 })
			})
		} finally {
			this.#state.waitUntil(event.end())
		}
	}

	/** The isolate's booted application, booted in `blockConcurrencyWhile` the first time; throws its boot's failure. */
	async #app(): Promise<ContractApp> {
		const application = this.#application
		if (application === null) {
			throw new Error('no contract application is registered: the generated entrypoint calls createPostgresContractWorker before an object starts')
		}
		const outcome = await this.#state.blockConcurrencyWhile(() => application.current(this.#env, (promise) => this.#state.waitUntil(promise)))
		if ('failure' in outcome) {
			throw outcome.failure
		}
		return outcome.app
	}

	/**
	 * An event of this object: its control client, and a projection that lowers its own alarm. The job run it starts gets
	 * a client of its own (`runAttempt`), so the statements that stop or finish it always have a connection.
	 */
	#event(app: ContractApp): PostgresEvent {
		const application = this.#application
		if (application === null) {
			throw new Error('no contract application is registered')
		}
		return new PostgresEvent(
			application.connect(this.#env, JOB_CONTROL_CONNECTIONS),
			(transaction) => this.#projected(app, transaction),
			{ openAttempt: () => application.connect(this.#env, JOB_ATTEMPT_CONNECTIONS) },
		)
	}

	/** `projectWakes` in the object: never later than the next wake the write leaves, which a rollback only makes early. */
	async #projected(app: ContractApp, transaction: Session): Promise<void> {
		const delay = await app.jobs.scheduler?.untilNext(transaction)
		if (delay !== undefined && delay !== null) {
			await this.#lower(Date.now() + Math.max(0, delay))
		}
	}

	/**
	 * Lowers the alarm to `at` when none is armed or the armed one is later; it never raises it. While the handler runs,
	 * the alarm that fired counts as none until something set one.
	 */
	#lower(at: number): Promise<void> {
		const { storage } = this.#state
		const lowering = this.#alarmChain.then(async () => {
			const current = await storage.getAlarm()
			const firing = this.#firing
			const stale = firing !== null && !firing.setSince
			if (current === null || stale || at < current) {
				await storage.setAlarm(at)
				if (firing !== null) {
					firing.setSince = true
				}
			}
		})
		this.#alarmChain = lowering.catch(() => undefined)
		return lowering
	}

	/** The fixed-size digests are compared in constant time, so neither the length nor a prefix of the secret leaks. */
	#fromWorker(request: Request): boolean {
		const presented = request.headers.get(PROXY_SECRET_HEADER) ?? ''
		return this.#secret !== null && presented !== '' && timingSafeEqual(proxySecretDigest(presented), this.#secret)
	}
}
