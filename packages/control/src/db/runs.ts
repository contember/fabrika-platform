import { sha256Hex, WORKLOAD_KINDS, type WorkloadKind } from '@fabrika/auth-core'
import type { BlobStore, SqlDatabase, SqlStatement } from '@fabrika/platform'
import { type JsonValue, MAX_PROVIDER_STATE_BYTES } from '@fabrika/provider-contract'
import { z } from 'zod'
import type { LeaseFence } from '../lease'
import { runCoordinateLockStatements } from './coordinate-lock'
import { firstRow } from './returning'

export type RunTrigger = 'webhook' | 'manual' | 'poll'

/** `awaiting_approval`: a closer-review change on a protected environment parked the run until a human decides (ADR-0050). */
export type RunStatus = 'pending' | 'running' | 'awaiting_approval' | 'succeeded' | 'failed'

export interface RunRow {
	id: string
	app_id: string
	env: string
	ref: string
	commit_sha: string | null
	trigger: RunTrigger
	status: RunStatus
	exit_code: number | null
	/** R2 key the relay streams the run's log into (runs/<id>/logs.ndjson). */
	log_key: string | null
	created_at: number
	started_at: number | null
	finished_at: number | null
	/** Provider-owned operation id, persisted as soon as the provider accepts asynchronous work. */
	external_run_id: string | null
	/** Credential-free provider-owned progress, validated before writes and reads. */
	provider_state_json: string | null
	/** Durable cancellation request; blocks ordinary lifecycle writes until an invocation settles it. */
	cancel_requested_at: number | null
	/** Who created the run: `user:<id>`, `service:<id>`, `oauth:<id>`, `webhook:<connection>` or `poll`; NULL before actors. */
	actor: string | null
	/**
	 * The access snapshot read at the pinned commit (`src/approval/snapshot.ts`): the JSON, or the `sha256:` reference to
	 * the object that holds it. Read through `RunRepository.document`.
	 */
	snapshot_json: string | null
	/**
	 * The diff against the active snapshot the run was last compared with (`src/approval/diff.ts`): the JSON, or the
	 * `sha256:` reference to the object that holds it. Read through `RunRepository.document`.
	 */
	classification_json: string | null
	/** The human approval of the classified change, bound to both digests. */
	approval_json: string | null
	/** The newer run whose approval or success stopped this one before it started (ADR-0050 §6); NULL for every other run. */
	superseded_by: string | null
	/** Whether the version the run deploys installs the maintenance barrier (0 or 1); NULL for a dry run and for older runs. */
	migration_barrier: number | null
	/** The workspace id of a dev bootstrap run: only a newer succeeded run of the same lane supersedes it. NULL otherwise. */
	lane: string | null
	/**
	 * Whether a person in the console started the manual run (1) or a bearer did (0), ADR-0050 §4. NULL for a push or poll
	 * run, a restore's deploy, and a manual run created before the column; `startedByPerson` reads it.
	 */
	by_person: number | null
	/** A non-person's manual run of a protected environment: who asked and the commit's message (`src/approval/request.ts`). */
	request_json: string | null
	/** `requested` while the run waits because a non-person asked for it; NULL when its lines decided, or it never parked. */
	park_reason: 'requested' | null
	/** When the parked run expires unless decided (unix seconds); NULL until it parks, and before maintenance backfills it. */
	approval_deadline: number | null
	/** The first of two approvals (`approvers: 2`), bound to its digests like `approval_json`. */
	partial_approval_json: string | null
	/**
	 * Why the run failed without deploying: a person refused it, nobody decided it before its deadline, or the provider
	 * reported that it stopped before its first migration or deploy (`untouched`).
	 */
	failure_cause: 'rejected' | 'expired' | 'untouched' | null
	/**
	 * The workload key slots the run handed, as JSON (`[{ kind, name, variables }]`, names only), written before its
	 * provider call; NULL for a run that never got that far, and for one an older Control ran. Read through
	 * `parseHandedWorkloadVariables`.
	 */
	handed_workload_variables: string | null
	/** When Control saw the run's provider deploy succeed (unix seconds), even if a later step failed the run; 0 before the column. */
	deployed_at: number | null
	// `pending_access_json` is no longer read or written; the column stays until a later migration release drops it.
}

/** One workload key a run handed: the record it is kept under and the variables it travels as. */
export interface HandedWorkloadSlot {
	readonly kind: WorkloadKind
	readonly name: string
	readonly variables: readonly string[]
}

const handedWorkloadSlotsSchema = z.array(z.object({ kind: z.enum(WORKLOAD_KINDS), name: z.string().min(1), variables: z.array(z.string().min(1)) }))

/**
 * Whether a row of `runs` deployed, even when a later step failed the run. A success from before `deployed_at` stored a
 * snapshot, which no dry run does. The columns are unqualified: for a query whose own `FROM` is `runs` alone.
 */
export const DEPLOYED_RUN_SQL = `(deployed_at IS NOT NULL OR (status = 'succeeded' AND snapshot_json IS NOT NULL))`

/** The slots a run recorded in `handed_workload_variables`; null when it recorded none, or a value that does not parse. */
export function parseHandedWorkloadVariables(stored: string | null): HandedWorkloadSlot[] | null {
	if (stored === null) return null
	let value: unknown
	try {
		value = JSON.parse(stored)
	} catch {
		return null
	}
	const parsed = handedWorkloadSlotsSchema.safeParse(value)
	return parsed.success ? parsed.data : null
}

/** The run an environment records as the version it runs (`app_env_running_versions`), and the candidates after it. */
export interface RunningVersionRecord {
	readonly runId: string
	/** When the record was written (unix seconds): a run that finished since may have changed what runs. */
	readonly recordedAt: number
	readonly candidates: readonly string[]
}

// Serialization must reject cycles, non-plain objects and hidden keys before JSON.stringify can erase them.
const isJsonValue = (value: unknown, seen: WeakSet<object> = new WeakSet()): value is JsonValue => {
	if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
	if (typeof value === 'number') return Number.isFinite(value)
	if (typeof value !== 'object' || seen.has(value)) return false
	if (!Array.isArray(value)) {
		const prototype: unknown = Object.getPrototypeOf(value)
		if (prototype !== Object.prototype && prototype !== null) return false
		if (Reflect.ownKeys(value).length !== Object.keys(value).length) return false
	}
	seen.add(value)
	const valid = Array.isArray(value)
		? value.every((entry) => isJsonValue(entry, seen))
		: Object.values(value).every((entry) => isJsonValue(entry, seen))
	seen.delete(value)
	return valid
}

/** The limit as a message names it: `16 KiB` while the constant is 16 * 1024. */
const PROVIDER_STATE_LIMIT = `${MAX_PROVIDER_STATE_BYTES / 1024} KiB`

/** Parse provider-owned JSON without trusting persisted database text. */
export const parseProviderJson = (raw: string, label: string): JsonValue => {
	if (new TextEncoder().encode(raw).byteLength > MAX_PROVIDER_STATE_BYTES) throw new Error(`${label} exceeds ${PROVIDER_STATE_LIMIT}`)
	let value: unknown
	try {
		value = JSON.parse(raw)
	} catch {
		throw new Error(`${label} is not valid JSON`)
	}
	if (!isJsonValue(value)) throw new Error(`${label} is not a JSON value`)
	return value
}

export const serializeProviderJson = (value: JsonValue): string => {
	if (!isJsonValue(value)) throw new Error('provider checkpoint is not a JSON value')
	const serialized = JSON.stringify(value)
	if (typeof serialized !== 'string') throw new Error('provider checkpoint is not serializable')
	if (new TextEncoder().encode(serialized).byteLength > MAX_PROVIDER_STATE_BYTES) {
		throw new Error(`provider checkpoint exceeds ${PROVIDER_STATE_LIMIT}`)
	}
	return serialized
}

// ── Runs ─────────────────────────────────────────────────────────────────────

/** A parked run that a newer run's approval or success superseded in its own write: what its settlement line needs. */
export type SupersededRun = Pick<RunRow, 'id' | 'log_key'>

const DOCUMENT_REFERENCE = /^sha256:([0-9a-f]{64})$/

/** The object of a run document: content-addressed, so a run that stores the same text names the same object. */
function documentKey(hex: string): string {
	return `access/${hex}.json`
}

/**
 * What a row stores for an access document: the text, or with `documents` (the Worker) the `sha256:` reference to its
 * object, written first so a row never names a missing object. Shared by runs and pull request access checks.
 */
export async function storeAccessDocument(documents: BlobStore | null, text: string): Promise<string> {
	if (documents === null) return text
	const hex = sha256Hex(text)
	await documents.put(documentKey(hex), text)
	return `sha256:${hex}`
}

/** The text a row's access document column holds, from its object when the row names one. */
export async function readAccessDocument(documents: BlobStore | null, stored: string): Promise<string> {
	const reference = DOCUMENT_REFERENCE.exec(stored)
	if (reference === null) return stored
	const hex = reference[1] ?? ''
	if (documents === null) throw new Error('a row names a document object, and this Control has no store for one')
	const object = await documents.get(documentKey(hex))
	if (object === null) throw new Error(`the access document ${hex} is missing from its store`)
	const text = await object.text()
	if (sha256Hex(text) !== hex) throw new Error(`the access document ${hex} does not match its digest`)
	return text
}

/**
 * Runs. With `documents` (the Worker, whose D1 row holds at most 2,000,000 bytes) a run's snapshot and classification
 * are objects named by the SHA-256 of their text, and the row holds `sha256:<hex>`; without (Postgres) the row holds the
 * text. A row written before the objects holds the text on either, and reads as it did. The object is written before
 * the row names it and never removed, so a row never names a missing object. Runs share an object when their text is
 * the same: a pruner collects against every row's reference, never deletes per run.
 */
export class RunRepository {
	constructor(
		protected readonly d1: SqlDatabase,
		protected readonly now: () => number = () => Math.floor(Date.now() / 1000),
		private readonly documents: BlobStore | null = null,
	) {}

	/** What a run's row stores for a snapshot or classification: the text, or the reference to its object. */
	private async storedDocument(text: string): Promise<string> {
		return storeAccessDocument(this.documents, text)
	}

	/** The text of a run's `snapshot_json` or `classification_json`, from its object when the row names one. */
	async document(stored: string): Promise<string> {
		return readAccessDocument(this.documents, stored)
	}

	/**
	 * Every lifecycle write is holder-fenced on the run's `<app>:<env>` lease. An approval and a success pass `supersede`:
	 * the same batch, which still holds the locked lease row, fails the older parked runs of its environment and lane
	 * (`supersedeParkedRuns`) and hands them to `supersede.into` for their settlement lines.
	 */
	private async mutateRun(
		id: string,
		sql: string,
		values: (string | number | null)[],
		fence: LeaseFence,
		supersede?: { readonly into: SupersededRun[] | undefined; readonly approvalJson?: string },
		after: readonly SqlStatement[] = [],
	): Promise<boolean> {
		// The lease row must stay locked through the mutation: an EXISTS alone races takeover on Postgres.
		const results = await this.d1.batch<SupersededRun>([
			this.d1.prepare(`UPDATE deploy_locks SET holder = holder
				WHERE lock_key = (SELECT app_id || ':' || env FROM runs WHERE id = ?)
					AND holder = ? AND expires_at > ?`).bind(id, fence.holder, fence.nowMs),
			this.d1.prepare(`${sql}
				AND EXISTS (SELECT 1 FROM deploy_locks
					WHERE lock_key = runs.app_id || ':' || runs.env AND holder = ? AND expires_at > ?)
				RETURNING id, log_key`).bind(...values, fence.holder, fence.nowMs),
			...(supersede === undefined ? [] : [this.supersedeParkedRuns(id, supersede.approvalJson ?? null, fence)]),
			...after,
		])
		supersede?.into?.push(...(results[2]?.results ?? []).map((row) => ({ id: row.id, log_key: row.log_key })))
		return (results[1]?.results.length ?? 0) > 0
	}

	/** Create a run row in `pending`, ready to be enqueued. Returns the inserted row. */
	async createRun(input: {
		id: string
		appId: string
		env: string
		ref: string
		commitSha?: string | null
		trigger: RunTrigger
		actor: string
		lane?: string | null
		/** A manual run only: whether a person in the console started it. */
		byPerson?: boolean
		requestJson?: string | null
	}): Promise<RunRow> {
		const byPerson = input.byPerson === undefined ? null : input.byPerson ? 1 : 0
		return firstRow<RunRow>(
			this.d1
				.prepare(`INSERT INTO runs (id, app_id, env, ref, commit_sha, trigger, status, actor, lane, by_person, request_json)
					VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?) RETURNING *`)
				.bind(
					input.id,
					input.appId,
					input.env,
					input.ref,
					input.commitSha ?? null,
					input.trigger,
					input.actor,
					input.lane ?? null,
					byPerson,
					input.requestJson ?? null,
				),
		)
	}

	/** The newest run that deployed one ref to one environment. */
	async getLatestRunForRef(input: { appId: string; env: string; ref: string }): Promise<RunRow | null> {
		return this.d1.prepare(`SELECT * FROM runs WHERE app_id = ? AND env = ? AND ref = ?
			ORDER BY id DESC LIMIT 1`).bind(input.appId, input.env, input.ref).first<RunRow>()
	}

	/** The run that last finished successfully in one environment: what it runs now. */
	async getLatestSucceededRun(input: { appId: string; env: string }): Promise<RunRow | null> {
		return this.d1.prepare(`SELECT * FROM runs WHERE app_id = ? AND env = ? AND status = 'succeeded'
			ORDER BY finished_at DESC, id DESC LIMIT 1`).bind(input.appId, input.env).first<RunRow>()
	}

	/**
	 * The newest succeeded run that deployed a commit: no dry run, which records no migration barrier, and no run without a
	 * commit. What a data operation's own deploys redeploy; `except` leaves out a migration's own run.
	 */
	async getLatestDeployedRun(input: { appId: string; env: string; except?: string }): Promise<RunRow | null> {
		const except = input.except === undefined ? '' : ' AND id <> ?'
		const binds = input.except === undefined ? [input.appId, input.env] : [input.appId, input.env, input.except]
		return this.d1.prepare(`SELECT * FROM runs WHERE app_id = ? AND env = ? AND status = 'succeeded'
			AND migration_barrier IS NOT NULL AND commit_sha IS NOT NULL${except}
			ORDER BY finished_at DESC, id DESC LIMIT 1`).bind(...binds).first<RunRow>()
	}

	/** The newest succeeded run that stored a snapshot: the version the environment runs, past any dry run after it. */
	async getLatestSucceededRunWithSnapshot(input: { appId: string; env: string }): Promise<RunRow | null> {
		return this.d1.prepare(`SELECT * FROM runs WHERE app_id = ? AND env = ? AND status = 'succeeded' AND snapshot_json IS NOT NULL
			ORDER BY finished_at DESC, id DESC LIMIT 1`).bind(input.appId, input.env).first<RunRow>()
	}

	/**
	 * Whether any run of the environment may have served: one that deployed (`DEPLOYED_RUN_SQL`), or one that reached its
	 * provider, failed and did not report that it changed nothing (`untouched`). Runs outlive their environment, so
	 * those from before it was created belong to a deleted one of the same name (as the fleet list reads them) and do not
	 * count.
	 */
	async mayHaveServed(appEnv: { readonly app_id: string; readonly env: string; readonly created_at: number }): Promise<boolean> {
		const row = await this.d1
			.prepare(`SELECT 1 AS found FROM runs WHERE app_id = ? AND env = ? AND created_at >= ?
				AND (${DEPLOYED_RUN_SQL}
					OR (status = 'failed' AND external_run_id IS NOT NULL AND COALESCE(failure_cause, '') <> 'untouched'))
				LIMIT 1`)
			.bind(appEnv.app_id, appEnv.env, appEnv.created_at)
			.first<{ found: number }>()
		return row !== null
	}

	async getRun(id: string): Promise<RunRow | null> {
		return this.d1.prepare('SELECT * FROM runs WHERE id = ?').bind(id).first<RunRow>()
	}

	/** Reservation evidence survives a cancellation request so the current owner can settle cleanup. */
	async recordInitialRunExternalId(
		id: string,
		externalRunId: string,
		providerState: JsonValue | undefined,
		fence: LeaseFence,
	): Promise<boolean> {
		const stateAssignment = providerState === undefined ? '' : ', provider_state_json = ?'
		const stateValues = providerState === undefined ? [] : [serializeProviderJson(providerState)]
		return this.mutateRun(
			id,
			`UPDATE runs SET external_run_id = ?${stateAssignment}
			WHERE id = ? AND status = 'running' AND external_run_id IS NULL`,
			[externalRunId, ...stateValues, id],
			fence,
		)
	}

	/** Replace provider resume state only while the run remains active. */
	async checkpointRunProviderState(id: string, providerState: JsonValue, fence: LeaseFence): Promise<boolean> {
		return this.mutateRun(
			id,
			`UPDATE runs SET provider_state_json = ?
			WHERE id = ? AND status = 'running' AND cancel_requested_at IS NULL AND external_run_id IS NOT NULL`,
			[serializeProviderJson(providerState), id],
			fence,
		)
	}

	/** Pending/running runs whose work is owned by a provider and must survive process restarts. */
	async listInFlightRuns(provider: string): Promise<RunRow[]> {
		const { results } = await this.d1
			.prepare(`SELECT r.* FROM runs r
				JOIN app_envs e ON e.app_id = r.app_id AND e.env = r.env
				WHERE e.provider = ? AND r.status IN ('pending', 'running')
				ORDER BY r.id`)
			.bind(provider)
			.all<RunRow>()
		return results
	}

	/**
	 * List runs, newest first, optionally filtered by app and/or env. `id` is UUIDv7 with the RFC 9562
	 * §6.2 monotonic counter (`@fabrika/platform`), so a TEXT `ORDER BY id DESC` is chronological down to the
	 * individual mint — two runs created in the SAME millisecond still order by which was created
	 * first. That is what makes `before` a sound keyset cursor: no page can skip or repeat a row.
	 */
	async listRuns(filter: { appId?: string; env?: string; statuses?: RunStatus[]; before?: string; limit: number }): Promise<RunRow[]> {
		const where: string[] = []
		const binds: (string | number)[] = []
		if (filter.appId !== undefined) {
			where.push('app_id = ?')
			binds.push(filter.appId)
		}
		if (filter.env !== undefined) {
			where.push('env = ?')
			binds.push(filter.env)
		}
		if (filter.before !== undefined) {
			where.push('id < ?')
			binds.push(filter.before)
		}
		if (filter.statuses !== undefined) {
			if (filter.statuses.length === 0) return []
			where.push(`status IN (${filter.statuses.map(() => '?').join(', ')})`)
			binds.push(...filter.statuses)
		}
		const sql = `SELECT * FROM runs${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`
		binds.push(filter.limit)
		const { results } = await this.d1.prepare(sql).bind(...binds).all<RunRow>()
		return results
	}

	/**
	 * Per registered app environment, its newest finished run when that run failed, newest first. A later finished run
	 * supersedes a failure; a run still in flight does not. A deleted environment has nothing left to fix.
	 */
	async listLatestFailedRuns(): Promise<RunRow[]> {
		const { results } = await this.d1
			.prepare(`SELECT r.* FROM runs r
				JOIN app_envs e ON e.app_id = r.app_id AND e.env = r.env
				WHERE r.status = 'failed'
					AND NOT EXISTS (SELECT 1 FROM runs later
						WHERE later.app_id = r.app_id AND later.env = r.env AND later.id > r.id
							AND later.status IN ('succeeded', 'failed'))
				ORDER BY r.id DESC`)
			.all<RunRow>()
		return results
	}

	/**
	 * Move a run `pending → running`: stamp `started_at` and the R2 log key. Guarded on the current
	 * status so a redelivered queue message can't re-start a run already past pending, and refused while
	 * another run of the environment runs or once a newer one succeeded (`markRunSuperseded`). Returns true
	 * iff the row transitioned.
	 */
	async markRunStarted(id: string, logKey: string, fence: LeaseFence): Promise<boolean> {
		return this.mutateRun(
			id,
			`UPDATE runs SET status = 'running', started_at = ?, log_key = ?
			WHERE id = ? AND status = 'pending' AND cancel_requested_at IS NULL
				AND NOT EXISTS (SELECT 1 FROM runs active
					WHERE active.app_id = runs.app_id AND active.env = runs.env AND active.status = 'running' AND active.id <> runs.id)
				AND NOT EXISTS (SELECT 1 FROM runs newer
					WHERE newer.app_id = runs.app_id AND newer.env = runs.env AND newer.lane IS NOT DISTINCT FROM runs.lane
						AND newer.id > runs.id AND newer.status = 'succeeded')`,
			[this.now(), logKey, id],
			fence,
		)
	}

	/**
	 * Return a running run to `pending` for a restart (ADR-0044): only while no provider took its work (no external id,
	 * no provider state), nothing was published from it and no cancellation was asked for.
	 */
	async markRunRestarted(id: string, fence: LeaseFence): Promise<boolean> {
		return this.mutateRun(
			id,
			`UPDATE runs SET status = 'pending'
			WHERE id = ? AND status = 'running' AND cancel_requested_at IS NULL
				AND external_run_id IS NULL AND provider_state_json IS NULL
				AND NOT EXISTS (SELECT 1 FROM app_envs
					WHERE app_envs.app_id = runs.app_id AND app_envs.env = runs.env AND app_envs.published_run_id = runs.id)`,
			[id],
			fence,
		)
	}

	/** The newest run of the same environment and lane, created after this one, that succeeded: the run that supersedes it. */
	async getSupersedingRun(id: string): Promise<RunRow | null> {
		return this.d1.prepare(`SELECT newer.* FROM runs newer
			JOIN runs older ON older.app_id = newer.app_id AND older.env = newer.env AND older.lane IS NOT DISTINCT FROM newer.lane
			WHERE older.id = ? AND newer.id > older.id AND newer.status = 'succeeded'
			ORDER BY newer.id DESC LIMIT 1`).bind(id).first<RunRow>()
	}

	/**
	 * Fail a pending run that a newer succeeded run of its environment and lane supersedes, before it starts: an older run
	 * never deploys over a newer success, and a rollback is a new run (ADR-0050 §6).
	 */
	async markRunSuperseded(id: string, supersededBy: string, fence: LeaseFence): Promise<boolean> {
		return this.mutateRun(
			id,
			`UPDATE runs SET status = 'failed', finished_at = ?, superseded_by = ?
			WHERE id = ? AND status = 'pending' AND cancel_requested_at IS NULL
				AND EXISTS (SELECT 1 FROM runs newer
					WHERE newer.id = ? AND newer.app_id = runs.app_id AND newer.env = runs.env AND newer.lane IS NOT DISTINCT FROM runs.lane
						AND newer.id > runs.id AND newer.status = 'succeeded')`,
			[this.now(), supersededBy, id, supersededBy],
			fence,
		)
	}

	/**
	 * Fail every older run of the environment and lane that waits for approval once `newerId` was approved or succeeded, so
	 * it leaves the approval queue at once, and for good: a newer run that then fails brings none back (ADR-0050 §6). An
	 * approval it held lapsed, as on a refusal. Part of that write's batch, so it holds its lease; with `approvalJson` it
	 * counts only the approval that batch wrote, so one that did not land retires nothing.
	 */
	private supersedeParkedRuns(newerId: string, approvalJson: string | null, fence: LeaseFence): SqlStatement {
		const stands = approvalJson === null ? `newer.status = 'succeeded'` : `newer.status = 'pending' AND newer.approval_json = ?`
		return this.d1.prepare(`UPDATE runs SET status = 'failed', finished_at = ?, superseded_by = ?, approval_json = NULL
			WHERE app_id = (SELECT app_id FROM runs WHERE id = ?) AND env = (SELECT env FROM runs WHERE id = ?) AND id < ?
				AND status = 'awaiting_approval' AND cancel_requested_at IS NULL
				AND EXISTS (SELECT 1 FROM runs newer
					WHERE newer.id = ? AND newer.lane IS NOT DISTINCT FROM runs.lane
						AND ${stands})
				AND EXISTS (SELECT 1 FROM deploy_locks
					WHERE lock_key = runs.app_id || ':' || runs.env AND holder = ? AND expires_at > ?)
			RETURNING id, log_key`)
			.bind(this.now(), newerId, newerId, newerId, newerId, newerId, ...(approvalJson === null ? [] : [approvalJson]), fence.holder, fence.nowMs)
	}

	/** Record one resolved commit while the active run still accepts provider lifecycle writes. */
	async setRunCommit(id: string, commitSha: string, fence: LeaseFence): Promise<boolean> {
		return this.mutateRun(
			id,
			`UPDATE runs SET commit_sha = ?
			WHERE id = ? AND status = 'running' AND cancel_requested_at IS NULL
				AND (commit_sha IS NULL OR LOWER(commit_sha) = ?)`,
			[commitSha, id, commitSha],
			fence,
		)
	}

	/**
	 * Whether the version the environment runs installed the maintenance barrier, as its last succeeded deploy recorded it;
	 * a failed run leaves it. `false` when no succeeded run recorded it.
	 */
	async deployedMigrationBarrier(input: { appId: string; env: string }): Promise<boolean> {
		const row = await this.d1.prepare(`SELECT migration_barrier FROM runs
			WHERE app_id = ? AND env = ? AND status = 'succeeded' AND migration_barrier IS NOT NULL
			ORDER BY finished_at DESC, id DESC LIMIT 1`).bind(input.appId, input.env).first<{ migration_barrier: number }>()
		return row?.migration_barrier === 1
	}

	/** Record whether the version the run deploys installs the maintenance barrier. */
	async recordRunMigrationBarrier(id: string, installs: boolean, fence: LeaseFence): Promise<boolean> {
		return this.mutateRun(
			id,
			`UPDATE runs SET migration_barrier = ?
			WHERE id = ? AND status = 'running' AND cancel_requested_at IS NULL`,
			[installs ? 1 : 0, id],
			fence,
		)
	}

	/** Record the access snapshot read at the run's pinned commit. */
	async recordRunSnapshot(id: string, snapshotJson: string, fence: LeaseFence): Promise<boolean> {
		return this.mutateRun(
			id,
			`UPDATE runs SET snapshot_json = ?
			WHERE id = ? AND status = 'running' AND cancel_requested_at IS NULL`,
			[await this.storedDocument(snapshotJson), id],
			fence,
		)
	}

	/** Record the classification a run publishes with. */
	async recordRunClassification(id: string, classificationJson: string, fence: LeaseFence): Promise<boolean> {
		return this.mutateRun(
			id,
			`UPDATE runs SET classification_json = ?
			WHERE id = ? AND status = 'running' AND cancel_requested_at IS NULL`,
			[await this.storedDocument(classificationJson), id],
			fence,
		)
	}

	/**
	 * Park a running run whose change waits for a human (ADR-0050), with the classification the approver reads, why it
	 * waits and its absolute deadline: a run that parks again gets a fresh one, and a first approval of two lapses with
	 * the digests it named. An approval the run held stays: it names the digests it approved, so it approves nothing this
	 * classification shows, and the approval page says it lapsed.
	 */
	async parkRunForApproval(
		id: string,
		classificationJson: string,
		park: { readonly reason: 'requested' | null; readonly ttlSeconds: number },
		fence: LeaseFence,
	): Promise<boolean> {
		return this.mutateRun(
			id,
			`UPDATE runs SET status = 'awaiting_approval', classification_json = ?, park_reason = ?, approval_deadline = ?,
				partial_approval_json = NULL
			WHERE id = ? AND status = 'running' AND cancel_requested_at IS NULL`,
			[await this.storedDocument(classificationJson), park.reason, this.now() + park.ttlSeconds, id],
			fence,
		)
	}

	/**
	 * Record a human approval of a parked run and queue it again, only while it still shows the classification the
	 * approver read (`storedClassification`, the row's `classification_json` as read, the reference or the text), its
	 * deadline has not passed, and it still holds the first approval the decision read (`partial`, null for none): a
	 * second approver completes only the first one's approval. Executed under the run's lease, like every lifecycle write.
	 * The older parked runs it superseded are handed back in `superseded`.
	 */
	async approveParkedRun(
		id: string,
		expected: { readonly classification: string; readonly partial: string | null },
		approvalJson: string,
		fence: LeaseFence,
		superseded?: SupersededRun[],
	): Promise<boolean> {
		return this.mutateRun(
			id,
			`UPDATE runs SET status = 'pending', approval_json = ?
			WHERE id = ? AND status = 'awaiting_approval' AND cancel_requested_at IS NULL AND classification_json = ?
				AND (approval_deadline IS NULL OR approval_deadline > ?) AND partial_approval_json IS NOT DISTINCT FROM ?`,
			[approvalJson, id, expected.classification, this.now(), expected.partial],
			fence,
			{ into: superseded, approvalJson },
		)
	}

	/**
	 * Record the first of two approvals of a parked run: it stays parked for a second person. Conditional as
	 * `approveParkedRun`, on the first approval the decision read (`expected.partial`).
	 */
	async recordPartialApproval(
		id: string,
		expected: { readonly classification: string; readonly partial: string | null },
		approvalJson: string,
		fence: LeaseFence,
	): Promise<boolean> {
		return this.mutateRun(
			id,
			`UPDATE runs SET partial_approval_json = ?
			WHERE id = ? AND status = 'awaiting_approval' AND cancel_requested_at IS NULL AND classification_json = ?
				AND (approval_deadline IS NULL OR approval_deadline > ?) AND partial_approval_json IS NOT DISTINCT FROM ?`,
			[approvalJson, id, expected.classification, this.now(), expected.partial],
			fence,
		)
	}

	/**
	 * Refuse a parked run before its deadline: it fails without touching the provider. `storedClassification` as in
	 * `approveParkedRun`.
	 */
	async rejectParkedRun(id: string, storedClassification: string, fence: LeaseFence): Promise<boolean> {
		// A refusal decides the run: an approval that lapsed before it approved nothing this run ran with.
		const now = this.now()
		return this.mutateRun(
			id,
			`UPDATE runs SET status = 'failed', finished_at = ?, approval_json = NULL, failure_cause = 'rejected'
			WHERE id = ? AND status = 'awaiting_approval' AND cancel_requested_at IS NULL AND classification_json = ?
				AND (approval_deadline IS NULL OR approval_deadline > ?)`,
			[now, id, storedClassification, now],
			fence,
		)
	}

	/**
	 * Give a run parked before deadlines existed its deadline, counted from when maintenance first sees it, so nothing
	 * parked earlier expires at once (ADR-0050 §4).
	 */
	async backfillApprovalDeadline(id: string, ttlSeconds: number, fence: LeaseFence): Promise<boolean> {
		return this.mutateRun(
			id,
			`UPDATE runs SET approval_deadline = ?
			WHERE id = ? AND status = 'awaiting_approval' AND approval_deadline IS NULL`,
			[this.now() + ttlSeconds, id],
			fence,
		)
	}

	/** Fail a parked run past its deadline: nobody decided it, and it deploys nothing. */
	async expireParkedRun(id: string, fence: LeaseFence): Promise<boolean> {
		const now = this.now()
		return this.mutateRun(
			id,
			`UPDATE runs SET status = 'failed', finished_at = ?, approval_json = NULL, failure_cause = 'expired'
			WHERE id = ? AND status = 'awaiting_approval' AND cancel_requested_at IS NULL
				AND approval_deadline IS NOT NULL AND approval_deadline <= ?`,
			[now, id, now],
			fence,
		)
	}

	/** Parked runs with no deadline yet, or whose deadline has passed: what the maintenance sweep settles. */
	async listParkedRunsToSweep(): Promise<RunRow[]> {
		const { results } = await this.d1
			.prepare(`SELECT * FROM runs WHERE status = 'awaiting_approval' AND cancel_requested_at IS NULL
				AND (approval_deadline IS NULL OR approval_deadline <= ?) ORDER BY id`)
			.bind(this.now())
			.all<RunRow>()
		return results
	}

	/** Runs parked for approval, newest first. */
	async listRunsAwaitingApproval(limit: number): Promise<RunRow[]> {
		const { results } = await this.d1
			.prepare(`SELECT * FROM runs WHERE status = 'awaiting_approval' ORDER BY id DESC LIMIT ?`)
			.bind(limit)
			.all<RunRow>()
		return results
	}

	/**
	 * Publish `snapshot` as the run's environment's active access (ADR-0050): a compare-and-swap on the generation and
	 * the protection revision the run classified against, fenced on the run's lease. False when another publication, a
	 * registry write or a protection change won. `planEntries` are the approved plan entries that let the run through
	 * (ADR-0050 §5): the swap also needs each of them still active and unexpired, and consumes them in the same batch, so
	 * an entry revoked meanwhile fails the swap and an entry covers one publication at most. `snapshot.storage` is the
	 * environment's published storage, null for the provider's default; required, so no caller clears it by leaving it out.
	 */
	async publishRunSnapshot(
		id: string,
		expected: { readonly generation: number; readonly protectionRevision: number },
		snapshot: { readonly json: string; readonly framework: string | null; readonly storage: string | null },
		fence: LeaseFence,
		planEntries: readonly string[] = [],
	): Promise<boolean> {
		const now = this.now()
		const entryIds = planEntries.map(() => '?').join(', ')
		const results = await this.d1.batch<{ app_id: string }>([
			this.d1.prepare(`UPDATE deploy_locks SET holder = holder
				WHERE lock_key = (SELECT app_id || ':' || env FROM runs WHERE id = ?)
					AND holder = ? AND expires_at > ?`).bind(id, fence.holder, fence.nowMs),
			...runCoordinateLockStatements(this.d1, id),
			// Locked before they are counted, so a revocation waits for this batch and then finds them consumed.
			...(planEntries.length === 0 ? [] : [
				this.d1.prepare(`UPDATE approval_plan_entries SET state = state WHERE id IN (${entryIds})`).bind(...planEntries),
			]),
			this.d1.prepare(`UPDATE app_envs SET published_run_id = ?, published_snapshot_json = ?, published_framework = ?,
					published_storage = ?, published_framework_run_id = ?, generation = generation + 1
				WHERE generation = ? AND protection_revision = ?
					AND EXISTS (SELECT 1 FROM runs
						WHERE runs.id = ? AND runs.app_id = app_envs.app_id AND runs.env = app_envs.env
							AND runs.status = 'running' AND runs.cancel_requested_at IS NULL AND runs.snapshot_json IS NOT NULL)
					AND EXISTS (SELECT 1 FROM deploy_locks
						WHERE lock_key = app_envs.app_id || ':' || app_envs.env AND holder = ? AND expires_at > ?)
					${
				planEntries.length === 0 ? '' : `AND (SELECT COUNT(*) FROM approval_plan_entries
						WHERE id IN (${entryIds}) AND app_id = app_envs.app_id AND env = app_envs.env AND state = 'active' AND expires_at > ?) = ?`
			}
				RETURNING app_id`).bind(
				id,
				snapshot.json,
				snapshot.framework,
				snapshot.storage,
				id,
				expected.generation,
				expected.protectionRevision,
				id,
				fence.holder,
				fence.nowMs,
				...(planEntries.length === 0 ? [] : [...planEntries, now, planEntries.length]),
			),
			...(planEntries.length === 0 ? [] : [
				this.d1.prepare(`UPDATE approval_plan_entries SET state = 'consumed', consumed_by_run = ?, consumed_at = ?
					WHERE id IN (${entryIds}) AND state = 'active'
						AND EXISTS (SELECT 1 FROM app_envs
							WHERE app_envs.app_id = approval_plan_entries.app_id AND app_envs.env = approval_plan_entries.env
								AND app_envs.published_run_id = ?)`).bind(id, now, ...planEntries, id),
			]),
		])
		const published = results[planEntries.length === 0 ? results.length - 1 : results.length - 2]
		return (published?.results.length ?? 0) > 0
	}

	/**
	 * Record a cancellation REQUEST and return the latest active run snapshot. The one unfenced run update:
	 * it changes no lifecycle state, and the lease holder reads it at its next step boundary.
	 */
	async requestRunCancellation(id: string): Promise<RunRow | null> {
		return this.d1
			.prepare(`UPDATE runs SET cancel_requested_at = COALESCE(cancel_requested_at, ?)
				WHERE id = ? AND status IN ('pending','running','awaiting_approval') RETURNING *`)
			.bind(this.now(), id)
			.first<RunRow>()
	}

	/**
	 * Move a run to a terminal state (`succeeded` | `failed`): stamp `finished_at` + the exit code, and `untouched` as the
	 * `failure_cause` of a failed run the provider reports changed nothing. Returns true iff the row transitioned (it was
	 * still `running`/`pending`). A success receives the parked runs it superseded in `superseded`.
	 */
	async markRunFinished(
		id: string,
		status: 'succeeded' | 'failed',
		exitCode: number | null,
		fence: LeaseFence,
		untouched = false,
		superseded?: SupersededRun[],
	): Promise<boolean> {
		return this.mutateRun(
			id,
			`UPDATE runs SET status = ?, exit_code = ?, finished_at = ?, failure_cause = COALESCE(?, failure_cause)
			WHERE id = ? AND status IN ('pending','running') AND cancel_requested_at IS NULL`,
			[status, exitCode, this.now(), status === 'failed' && untouched ? 'untouched' : null, id],
			fence,
			status === 'succeeded' ? { into: superseded } : undefined,
			status === 'failed' ? [this.recordRunningCandidate(id, fence)] : [],
		)
	}

	/**
	 * Finish a run only after cancellation has durably claimed and settled provider work; activation may have won first.
	 * A run cancelled while it waited for approval drops the approval it held: that one lapsed, it approved nothing. A
	 * success receives the parked runs it superseded in `superseded`.
	 */
	async markRunCancellationFinished(
		id: string,
		status: 'succeeded' | 'failed',
		fence: LeaseFence,
		superseded?: SupersededRun[],
	): Promise<boolean> {
		return this.mutateRun(
			id,
			`UPDATE runs SET status = ?, exit_code = NULL, finished_at = ?,
				approval_json = CASE WHEN status = 'awaiting_approval' THEN NULL ELSE approval_json END
			WHERE id = ? AND status IN ('pending','running','awaiting_approval') AND cancel_requested_at IS NOT NULL`,
			[status, this.now(), id],
			fence,
			status === 'succeeded' ? { into: superseded } : undefined,
			status === 'failed' ? [this.recordRunningCandidate(id, fence)] : [],
		)
	}

	/**
	 * A failed run that reached its provider, handed workload keys and did not report that it changed nothing may be the
	 * version that runs: it joins the environment's candidates until a provider deploy succeeds again. Runs in the batch
	 * that failed it; a run that had failed before, and that a later provider success has settled, is not added again.
	 */
	private recordRunningCandidate(id: string, fence: LeaseFence): SqlStatement {
		return this.d1
			.prepare(`INSERT INTO app_env_running_candidates (app_id, env, run_id)
				SELECT app_id, env, id FROM runs
				WHERE id = ? AND status = 'failed' AND external_run_id IS NOT NULL AND handed_workload_variables IS NOT NULL
					AND deployed_at IS NULL AND COALESCE(failure_cause, '') <> 'untouched'
					AND EXISTS (SELECT 1 FROM deploy_locks WHERE lock_key = runs.app_id || ':' || runs.env AND holder = ? AND expires_at > ?)
					AND NOT EXISTS (SELECT 1 FROM app_env_running_versions p
						WHERE p.app_id = runs.app_id AND p.env = runs.env AND p.run_id <> runs.id AND p.recorded_at > runs.finished_at)
				ON CONFLICT DO NOTHING`)
			.bind(id, fence.holder, fence.nowMs)
	}

	/** Record the workload key slots the run hands (`handed_workload_variables`), before its provider call. */
	async recordHandedWorkloadVariables(id: string, slots: readonly HandedWorkloadSlot[], fence: LeaseFence): Promise<boolean> {
		return this.mutateRun(id, 'UPDATE runs SET handed_workload_variables = ? WHERE id = ?', [JSON.stringify(slots), id], fence)
	}

	/**
	 * Record that the run's provider deploy succeeded (`deployed_at`), before any later step can still fail the run: the
	 * candidates of failed runs before it no longer run. With `running`, the run also becomes the version its environment
	 * runs.
	 */
	async recordProviderSucceeded(id: string, fence: LeaseFence, running: boolean): Promise<boolean> {
		const now = this.now()
		const lease = "EXISTS (SELECT 1 FROM deploy_locks WHERE lock_key = runs.app_id || ':' || runs.env AND holder = ? AND expires_at > ?)"
		return this.mutateRun(id, 'UPDATE runs SET deployed_at = COALESCE(deployed_at, ?) WHERE id = ?', [now, id], fence, undefined, [
			...(running
				? [
					this.d1
						.prepare(`INSERT INTO app_env_running_versions (app_id, env, run_id, recorded_at)
							SELECT app_id, env, id, ? FROM runs WHERE id = ? AND ${lease}
							ON CONFLICT (app_id, env) DO UPDATE SET run_id = excluded.run_id, recorded_at = excluded.recorded_at`)
						.bind(now, id, fence.holder, fence.nowMs),
				]
				: []),
			this.d1
				.prepare(`DELETE FROM app_env_running_candidates
					WHERE EXISTS (SELECT 1 FROM runs WHERE runs.id = ? AND runs.app_id = app_env_running_candidates.app_id
						AND runs.env = app_env_running_candidates.env AND ${lease})`)
				.bind(id, fence.holder, fence.nowMs),
		])
	}

	/** The run an environment records as the version it runs, when, and the candidates after it; null without a record. */
	async getRunningVersion(appId: string, env: string): Promise<RunningVersionRecord | null> {
		const row = await this.d1
			.prepare('SELECT run_id, recorded_at FROM app_env_running_versions WHERE app_id = ? AND env = ?')
			.bind(appId, env)
			.first<{ run_id: string; recorded_at: number }>()
		if (row === null) return null
		const { results } = await this.d1
			.prepare('SELECT run_id FROM app_env_running_candidates WHERE app_id = ? AND env = ? ORDER BY run_id')
			.bind(appId, env)
			.all<{ run_id: string }>()
		return { runId: row.run_id, recordedAt: row.recorded_at, candidates: results.map((candidate) => candidate.run_id) }
	}

	/**
	 * Whether a run of the environment that finished at or after `since` (when the record was written) may have changed
	 * the running version without the record knowing: an older Control instance started it (no slots recorded), or
	 * settled one this Control started (no `deployed_at` on a success, no candidate for an ambiguous failure). A dry run,
	 * which records no migration barrier and no snapshot, changes nothing.
	 */
	async hasUnrecordedRunAfter(appId: string, env: string, since: number): Promise<boolean> {
		const row = await this.d1
			.prepare(`SELECT 1 AS found FROM runs r WHERE r.app_id = ? AND r.env = ? AND r.finished_at >= ? AND r.external_run_id IS NOT NULL
				AND (r.migration_barrier IS NOT NULL OR r.snapshot_json IS NOT NULL) AND r.deployed_at IS NULL
				AND (r.status = 'succeeded' OR (r.status = 'failed' AND COALESCE(r.failure_cause, '') <> 'untouched'
					AND (r.handed_workload_variables IS NULL OR NOT EXISTS (SELECT 1 FROM app_env_running_candidates c
						WHERE c.app_id = r.app_id AND c.env = r.env AND c.run_id = r.id))))
				LIMIT 1`)
			.bind(appId, env, since)
			.first<{ found: number }>()
		return row !== null
	}

	/**
	 * The runs an environment's running record is rebuilt from, in the order their versions went live, not the order the
	 * runs were created (an older queued run may deploy after a newer one): the last whose provider deploy succeeded, and
	 * as candidates every run that reached its provider and failed, without saying it changed nothing, at or after that,
	 * and every other success in the same second, which a one-second stamp cannot order. An older Control's success has
	 * no `deployed_at`, so its finish counts.
	 */
	async listRunningVersionHistory(appId: string, env: string): Promise<{ readonly running: RunRow | null; readonly candidates: RunRow[] }> {
		const running = await this.d1
			.prepare(`SELECT * FROM runs WHERE app_id = ? AND env = ? AND ${DEPLOYED_RUN_SQL}
				ORDER BY COALESCE(NULLIF(deployed_at, 0), finished_at) DESC, id DESC LIMIT 1`)
			.bind(appId, env)
			.first<RunRow>()
		const since = running === null ? 0 : running.deployed_at !== null && running.deployed_at > 0 ? running.deployed_at : running.finished_at ?? 0
		const { results } = await this.d1
			.prepare(`SELECT * FROM runs WHERE app_id = ? AND env = ? AND id <> ?
				AND ((finished_at >= ? AND external_run_id IS NOT NULL AND (migration_barrier IS NOT NULL OR snapshot_json IS NOT NULL)
						AND status = 'failed' AND COALESCE(failure_cause, '') <> 'untouched' AND deployed_at IS NULL)
					OR (${DEPLOYED_RUN_SQL}
						AND COALESCE(NULLIF(deployed_at, 0), finished_at) >= ?))
				ORDER BY finished_at, id`)
			.bind(appId, env, running?.id ?? '', since, since)
			.all<RunRow>()
		return { running, candidates: results }
	}

	/**
	 * Store a rebuilt running record under the environment's lease: the slots each named run handed, the running run and
	 * its candidates, replacing any record there was.
	 */
	async storeRunningVersion(
		appId: string,
		env: string,
		running: { readonly runId: string; readonly slots: readonly HandedWorkloadSlot[] },
		candidates: readonly { readonly runId: string; readonly slots: readonly HandedWorkloadSlot[] }[],
		fence: LeaseFence,
	): Promise<boolean> {
		const lease = 'EXISTS (SELECT 1 FROM deploy_locks WHERE lock_key = ? AND holder = ? AND expires_at > ?)'
		const held = [`${appId}:${env}`, fence.holder, fence.nowMs]
		return this.mutateRun(
			running.runId,
			'UPDATE runs SET handed_workload_variables = ? WHERE id = ? AND app_id = ? AND env = ?',
			[JSON.stringify(running.slots), running.runId, appId, env],
			fence,
			undefined,
			[
				...candidates.map((candidate) =>
					this.d1
						.prepare(`UPDATE runs SET handed_workload_variables = ? WHERE id = ? AND app_id = ? AND env = ? AND ${lease}`)
						.bind(JSON.stringify(candidate.slots), candidate.runId, appId, env, ...held)
				),
				this.d1
					.prepare(`INSERT INTO app_env_running_versions (app_id, env, run_id, recorded_at) SELECT ?, ?, ?, ? WHERE ${lease}
						ON CONFLICT (app_id, env) DO UPDATE SET run_id = excluded.run_id, recorded_at = excluded.recorded_at`)
					.bind(appId, env, running.runId, this.now(), ...held),
				this.d1.prepare(`DELETE FROM app_env_running_candidates WHERE app_id = ? AND env = ? AND ${lease}`).bind(appId, env, ...held),
				...candidates.map((candidate) =>
					this.d1
						.prepare(`INSERT INTO app_env_running_candidates (app_id, env, run_id) SELECT ?, ?, ? WHERE ${lease} ON CONFLICT DO NOTHING`)
						.bind(appId, env, candidate.runId, ...held)
				),
			],
		)
	}

	/** Candidates only: the lifecycle acquires their lease and rechecks age and state before settlement. */
	async listStaleRuns(maxAgeSeconds: number): Promise<RunRow[]> {
		const now = this.now()
		const result = await this.d1
			.prepare(`SELECT * FROM runs
				WHERE status IN ('pending','running')
					AND cancel_requested_at IS NULL
					AND COALESCE(started_at, created_at) < ?
					AND external_run_id IS NULL`)
			.bind(now - maxAgeSeconds)
			.all<RunRow>()
		return result.results
	}
}
