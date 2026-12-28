// The per-run container Durable Object: a subclass of `@cloudflare/containers` `Container` whose
// `defaultPort` matches the in-container server, with a generous `sleepAfter` so a long clone + install +
// provider deploy is never reaped mid-run.
//
// One DO instance == one container == one run. The runner Worker addresses the instance by a KEYED
// name (`runnerInstanceName`, an HMAC of the run id) that no other Worker can compute,
// `startAndWaitForPorts()`, then relays the job through it. This DO lives in
// the runner Worker (NOT the fabrika control plane) so a deploy of fabrika never resets the container that is
// running that very deploy — the self-reset that previously orphaned fabrika's own runs.

import { Container } from '@cloudflare/containers'
import {
	DATABASE_EXPORT_PATH,
	type DatabaseExportJob,
	type DatabaseExportStatus,
	databaseExportStatusSchema,
	RUNNER_LOGS_PATH,
	RUNNER_PORT,
	RUNNER_RUN_PATH,
	RUNNER_STATUS_PATH,
	runnerReleaseRefusal,
	type RunnerStatus,
} from '@fabrika/provider-cloudflare/runner'
import { z } from 'zod'
import { readLinesFor, withTimeout } from './bounded'
import { RUN_REQUEST_TIMEOUT_MS, START_TIMEOUT_MS } from './dispatch'
import { EXPORT_DEADLINE_MS, EXPORT_POLL_S, type ExportPorts, settleExport } from './export-run'
import { backstopPayloadSchema, parseRunLogLine, parseRunnerStatus } from './protocol'
import { logsKey } from './relay'
import { RunContainerGate } from './run-container-gate'
import {
	BACKSTOP_FIRST_DELAY_S,
	BACKSTOP_POLL_S,
	backstopTick,
	recoverDispatched,
	RUN_DEADLINE_MS,
	type RunSettlementPorts,
	settleRun,
} from './run-outcome'
import { assertRunnerInstance, assertRunnerPlace } from './runner-key'
import type { Env } from './worker-env'

const DISPATCHED_AT = 'dispatchedAt'
const DRY_RUN = 'dryRun'
const EXPORT_STATUS = 'exportStatus'
/** Why this run's last container refused the job as one of an older release. */
const REFUSAL = 'refusal'
// Each container read of a settlement (a tick makes up to three); a wedged container must not hold a tick short of the deadline's stop.
const SETTLEMENT_READ_MS = 10_000

export class RunnerContainer extends Container<Env> {
	private readonly runGate = new RunContainerGate({
		read: () => this.cancelled(),
		write: () => this.ctx.storage.put('runCancelled', true),
	})

	// Every method that names a run checks it first: another Worker can bind this class and start an
	// instance under a name of its own, but must not persist a real run's status (and IAM reconcile) from it.
	private ownRun(runId: string): Promise<void> {
		return assertRunnerInstance(this.env.RUNNER, this.ctx.id, this.env.FABRIKA_RUNNER_KEY, runId)
	}

	async startDeploy(runId: string, dryRun: boolean): Promise<void> {
		assertRunnerPlace(this.ctx.id, this.env.FABRIKA_DATA_JURISDICTION)
		await this.ownRun(runId)
		await this.runGate.run(async () => {
			await this.ctx.storage.put(DRY_RUN, dryRun)
			await this.startAndWaitForPorts()
			await this.armBackstop(runId)
		})
	}

	deployFetch(input: string, init?: RequestInit): Promise<Response> {
		return this.runGate.run(async () => {
			if (new URL(input).pathname !== RUNNER_RUN_PATH) return this.containerFetch(input, init)
			// The dispatch is the run's durable fence: a retried start must not hand the job to a fresh or finished container.
			if ((await this.dispatchedAt()) !== null) return Response.json({ error: 'the run was already dispatched' }, { status: 409 })
			await this.ctx.storage.put(DISPATCHED_AT, Date.now())
			const response = await this.containerFetch(input, init)
			if (response.status !== 400) return response
			const body = await response.text()
			const refusal = runnerReleaseRefusal(body)
			if (refusal !== null) {
				// Nothing ran, so the job may go to the next container. The deadline of this start's backstop would stop that one.
				await this.ctx.storage.put(REFUSAL, refusal)
				await this.ctx.storage.delete(DISPATCHED_AT)
				this.deleteSchedules('backstopCheck')
				// Bounded: the gate is held, and a recovery or a cancel queues behind it.
				await withTimeout(this.destroy(), RUN_REQUEST_TIMEOUT_MS)
			}
			return new Response(body, { status: response.status })
		})
	}

	/** The run's terminal status once known (persisting it if needed), or null while it is in flight. */
	async recoverDeploy(runId: string): Promise<RunnerStatus | null> {
		await this.ownRun(runId)
		const gate = await this.runGate.recover(async () => (await this.dispatchedAt()) !== null, () => this.destroy())
		return recoverDispatched(await this.settlementPorts(runId), gate === 'running' ? await this.dispatchedAt() : null)
	}

	private async cancelled(): Promise<boolean> {
		return (await this.ctx.storage.get<boolean>('runCancelled')) === true
	}

	private async dispatchedAt(): Promise<number | null> {
		const parsed = z.number().finite().safeParse(await this.ctx.storage.get(DISPATCHED_AT))
		return parsed.success ? parsed.data : null
	}

	private async settlementPorts(runId: string): Promise<RunSettlementPorts> {
		// `startDeploy` stores it before it starts anything, so its absence means no start reached this instance.
		const dryRun = z.boolean().safeParse(await this.ctx.storage.get(DRY_RUN)).data
		return {
			runId,
			dryRun: dryRun === true,
			received: dryRun !== undefined,
			refusal: z.string().safeParse(await this.ctx.storage.get(REFUSAL)).data ?? null,
			bucket: this.env.RUN_LOGS,
			now: () => Date.now(),
			containerStatus: async () => {
				try {
					// The signal also ends a start `containerFetch` began on its own, so a fence cannot miss it.
					const signal = AbortSignal.timeout(SETTLEMENT_READ_MS)
					const read = async () => (await this.deployFetch(`http://container${RUNNER_STATUS_PATH}`, { signal })).json()
					return parseRunnerStatus(await withTimeout(read(), SETTLEMENT_READ_MS), runId)
				} catch {
					return null
				}
			},
			// Never log the error object (it may hold a token).
			flushLogs: async () => {
				try {
					const signal = AbortSignal.timeout(SETTLEMENT_READ_MS)
					const logs = await withTimeout(this.deployFetch(`http://container${RUNNER_LOGS_PATH}`, { signal }), SETTLEMENT_READ_MS)
					const lines = (await readLinesFor(logs, SETTLEMENT_READ_MS)).map((line) => JSON.stringify(parseRunLogLine(line)))
					if (lines.length > 0) await this.env.RUN_LOGS.put(logsKey(runId), lines.join('\n'))
				} catch (err) {
					console.error('runner: final log flush failed', err instanceof Error ? err.message : 'unknown error')
				}
			},
			// Fenced, because `containerFetch` boots a stopped container and the relay may still poll it.
			stop: () => this.runGate.fence(() => this.destroy()),
		}
	}

	/** Start a database export job in this container, once: a repeated start changes nothing. */
	async startExport(job: DatabaseExportJob): Promise<void> {
		assertRunnerPlace(this.ctx.id, this.env.FABRIKA_DATA_JURISDICTION)
		await this.ownRun(job.dump)
		// Outside the gate, which a job that ended has closed.
		if ((await this.dispatchedAt()) !== null) return
		await this.runGate.run(async () => {
			if ((await this.dispatchedAt()) !== null) return
			// Bounded here: the gate is held, so a container that never answers would hold every later start and a cancel.
			await withTimeout(this.startAndWaitForPorts(), START_TIMEOUT_MS)
			const request = { method: 'POST', body: JSON.stringify(job), signal: AbortSignal.timeout(RUN_REQUEST_TIMEOUT_MS) }
			const response = await withTimeout(this.containerFetch(`http://container${DATABASE_EXPORT_PATH}`, request), RUN_REQUEST_TIMEOUT_MS)
			await response.body?.cancel()
			// 409: an earlier start reached the container, and its answer was lost.
			if (response.status !== 202 && response.status !== 409) throw new Error(`runner: the container refused the export (${response.status})`)
			await this.ctx.storage.put(DISPATCHED_AT, Date.now())
			await this.schedule(EXPORT_POLL_S, 'exportCheck', { dump: job.dump })
		})
	}

	/** The job's status, or null when none was started here. */
	async exportStatus(dump: string): Promise<DatabaseExportStatus | null> {
		await this.ownRun(dump)
		const started = await this.dispatchedAt()
		return started === null ? null : await settleExport(this.exportPorts(), started + EXPORT_DEADLINE_MS)
	}

	/** Scheduled look at the job. `@cloudflare/containers` drops a callback that throws, so a failure looks again. */
	async exportCheck(payload: { dump: string }): Promise<void> {
		const { dump } = z.object({ dump: z.string() }).parse(payload)
		// Outside the retry: an instance that is not this job's would look for ever and keep its container alive.
		await this.ownRun(dump)
		let running = true
		try {
			running = (await this.exportStatus(dump))?.state === 'running'
		} catch {
			console.error('runner: a look at the export failed, looking again')
		}
		if (!running) return
		this.renewActivityTimeout()
		await this.schedule(EXPORT_POLL_S, 'exportCheck', payload)
	}

	private exportPorts(): ExportPorts {
		return {
			now: () => Date.now(),
			ended: async () => databaseExportStatusSchema.safeParse(await this.ctx.storage.get(EXPORT_STATUS)).data ?? null,
			end: (status) => this.ctx.storage.put(EXPORT_STATUS, status),
			cancelled: () => this.cancelled(),
			observe: async () => {
				try {
					const signal = AbortSignal.timeout(SETTLEMENT_READ_MS)
					const response = await withTimeout(this.deployFetch(`http://container${DATABASE_EXPORT_PATH}`, { signal }), SETTLEMENT_READ_MS)
					if (response.status === 404) return 'lost'
					return databaseExportStatusSchema.parse(await response.json())
				} catch {
					return null
				}
			},
			stop: () => this.runGate.fence(() => this.destroy()),
		}
	}

	cancelDeploy(): Promise<void> {
		return this.runGate.cancel(() => this.destroy())
	}
	// Must match the in-container Bun server's fixed port (and the oblaka Container image's EXPOSE).
	override defaultPort = RUNNER_PORT

	// Heartbeat / long-job safety: a deploy run (clone + install + deploy) can take many minutes,
	// and a quiet `bun install` produces no traffic. A long inactivity window keeps the instance
	// from being reaped; the relay additionally calls `heartbeat()` to renew the timer (see below).
	// CF still SIGTERMs on a rollout and hard-kills ~15 min later — runs are expected to finish well
	// inside that, and the backstop persists a terminal status to R2 regardless.
	override sleepAfter = '20m'

	override onStart(): void {
		console.info('runner container started')
	}

	override onStop(params: { exitCode: number; reason: string }): void {
		console.info(`runner container stopped (exit ${params.exitCode}, ${params.reason})`)
	}

	override onError(error: unknown): void {
		console.error('runner container error:', error)
	}

	/**
	 * Renew the activity timeout. The relay calls this on each log line and on a timer so a long,
	 * output-quiet step (e.g. `bun install`) doesn't let the inactivity timer trip mid-run.
	 */
	heartbeat(): void {
		this.renewActivityTimeout()
	}

	/**
	 * Arm the run-completion BACKSTOP. The relay (logs + terminal status → R2) runs INSIDE the
	 * `RUNNER_SVC.startRun` RPC from the control plane; when a deploy redeploys fabrika ITSELF, fabrika's
	 * reset aborts that RPC and kills the relay before it persists the outcome — yet this container (a DO
	 * in the SEPARATE runner Worker) survives and the deploy completes. The backstop polls the
	 * container from the DO's own caller-independent context and persists the terminal status the control
	 * plane's reconcile reads back. Scheduled via the Container's own `schedule()` (NOT a raw `alarm()`
	 * override — the base class owns the alarm).
	 */
	async armBackstop(runId: string): Promise<void> {
		await this.ownRun(runId)
		await this.schedule(BACKSTOP_FIRST_DELAY_S, 'backstopCheck', { runId, deadline: Date.now() + RUN_DEADLINE_MS })
	}

	/** Scheduled backstop tick — persists the run's terminal status if the relay didn't. Re-schedules itself until settled. */
	async backstopCheck(payload: { runId: string; deadline: number }): Promise<void> {
		const parsed = backstopPayloadSchema.safeParse(payload)
		if (!parsed.success) throw new Error('runner: invalid backstop payload')
		const { runId, deadline } = parsed.data
		await this.ownRun(runId)
		await backstopTick(
			async () => settleRun(await this.settlementPorts(runId), deadline),
			async () => {
				await this.schedule(BACKSTOP_POLL_S, 'backstopCheck', { runId, deadline })
			},
		)
	}
}
