import {
	DEFAULT_FAILURE_THRESHOLD,
	DEFAULT_HEALTH_TIMEOUT_MS,
	DEFAULT_RECOVERY_THRESHOLD,
	MAX_HEALTH_TIMEOUT_MS,
	resolveHealthCheckUrl,
} from '@fabrika/operations-contract/settings'
import { ID_SET, idSet, type SqlDatabase, type SqlStatement, uuidv7 } from '@fabrika/platform'
import { z } from 'zod'
import {
	DEFAULT_HEALTH_HISTORY_LIMIT,
	type EvaluatedTelemetryHealth,
	healthAlertDedupKey,
	type HealthState,
	type HealthTransition,
	type HttpCheckAttempt,
	type HttpCheckDetailCode,
	type HttpHealthDecision,
} from './health.js'

export interface HealthCheckRow {
	id: string
	source_id: string
	path: string
	enabled: number
	interval_ms: number | string
	timeout_ms: number | string
	expected_status: number
	failure_threshold: number
	recovery_threshold: number
	stale_after_ms: number | string
	due_at: number | string
	claimed_until: number | string | null
	claim_token: string | null
	created_at: number | string
	updated_at: number | string
}

export interface ClaimedHealthCheck {
	id: string
	sourceId: string
	publicOrigin: string | null
	path: string
	intervalMs: number
	timeoutMs: number
	expectedStatus: number
	failureThreshold: number
	recoveryThreshold: number
	staleAfterMs: number
	claimToken: string
}

export interface CurrentHealthRow {
	checkId: string
	state: Exclude<HealthState, 'stale' | 'unavailable'>
	observedAt: number
	latencyMs: number | null
	detailCode: HttpCheckDetailCode
	consecutiveFailures: number
	consecutiveSuccesses: number
	transitionId: string | null
}

export interface HealthObservationRow {
	id: string
	checkId: string
	state: HealthState
	observedAt: number
	latencyMs: number | null
	detailCode: string | null
	successful: boolean
	statusCode: number | null
	transitionId: string | null
}

/** The alerts stored with an observation, none unless it is a transition. */
export interface EnqueuedHealthAlerts {
	enqueued: number
	deferredEmail: number
}

/** What an operator sees of one check: its definition, its state now and its latest observations, the newest first. */
export interface HealthCheckOverview {
	check: HealthCheckRow
	current: CurrentHealthRow | null
	history: HealthObservationRow[]
}

export interface SourceHealthOverview {
	checks: HealthCheckOverview[]
	telemetryState: HealthState | null
}

/** A row of the batch behind `overview`, tagged with the statement it came from. */
type HealthOverviewPart =
	| (HealthCheckRow & { part: 'check' })
	| (CurrentHealthDatabaseRow & { part: 'current' })
	| (HealthObservationDatabaseRow & { part: 'observation' })
	| { part: 'telemetry'; source_id: string; state: string }

interface ClaimedHealthCheckRow extends HealthCheckRow {
	claim_token: string
}

interface CurrentHealthDatabaseRow {
	check_id: string
	state: string
	observed_at: number | string
	latency_ms: number | string | null
	detail_code: string
	consecutive_failures: number
	consecutive_successes: number
	transition_id: string | null
}

interface HealthObservationDatabaseRow {
	id: string
	check_id: string
	state: string
	observed_at: number | string
	latency_ms: number | string | null
	detail_code: string | null
	successful: number
	status_code: number | null
	transition_id: string | null
}

interface ChannelRow {
	id: string
	type: string
}

interface TransitionAlerts {
	statements: SqlStatement[]
	deferredEmail: number
}

/** A check's settings as an operator gives them. */
export interface CheckSettings {
	path: string
	enabled: boolean
	intervalMs: number
	timeoutMs?: number
	expectedStatus?: number
	failureThreshold?: number
	recoveryThreshold?: number
	staleAfterMs: number
}

/** A check as it was read, told by `createdAt` from one created since under its id. */
export interface ExpectedCheck extends CheckSettings {
	createdAt: number
}

/** A check still is the one that was read, with its settings. */
const CHECK_HOLDS = 'created_at = ? AND path = ? AND enabled = ? AND interval_ms = ? AND timeout_ms = ? AND expected_status = ?'
	+ ' AND failure_threshold = ? AND recovery_threshold = ? AND stale_after_ms = ?'

/** The settings after the path, in the order of the columns; refused when Operations would not run such a check. */
function checkValues(input: CheckSettings): number[] {
	resolveHealthCheckUrl('https://health.invalid', input.path)
	const intervalMs = positiveInteger(input.intervalMs, 'interval')
	const timeoutMs = positiveInteger(input.timeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS, 'timeout')
	if (timeoutMs > MAX_HEALTH_TIMEOUT_MS) throw new RangeError('timeout exceeds the health-check limit')
	const expectedStatus = positiveInteger(input.expectedStatus ?? 200, 'expected status')
	if (expectedStatus < 100 || expectedStatus > 599) throw new RangeError('expected status must be an HTTP status')
	const failureThreshold = positiveInteger(input.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD, 'failure threshold')
	const recoveryThreshold = positiveInteger(input.recoveryThreshold ?? DEFAULT_RECOVERY_THRESHOLD, 'recovery threshold')
	const staleAfterMs = positiveInteger(input.staleAfterMs, 'stale interval')
	return [input.enabled ? 1 : 0, intervalMs, timeoutMs, expectedStatus, failureThreshold, recoveryThreshold, staleAfterMs]
}

const expectedValues = (expected: ExpectedCheck) => [expected.createdAt, expected.path, ...checkValues(expected)]

export abstract class HealthRepository {
	constructor(
		protected readonly db: SqlDatabase,
		protected readonly now: () => number = Date.now,
	) {}

	protected abstract claimSql(): string

	/** As `AlertsRepository.shareLock`: a channel's change and a message queued for it wait for each other. */
	protected abstract shareLock(): string

	async listChecks(sourceId: string): Promise<HealthCheckRow[]> {
		const { results } = await this.db
			.prepare('SELECT * FROM health_checks WHERE source_id = ? ORDER BY path, id')
			.bind(sourceId)
			.all<HealthCheckRow>()
		return results.map(healthCheckRow)
	}

	/** The health of each of `sourceIds` with the latest `historyLimit` observations of every check: one batch. */
	async overview(sourceIds: readonly string[], historyLimit: number): Promise<Map<string, SourceHealthOverview>> {
		if (sourceIds.length === 0) return new Map()
		const limit = positiveInteger(historyLimit, 'history limit')
		const sources = idSet(sourceIds)
		const ofSources = `IN (SELECT id FROM health_checks WHERE source_id IN (${ID_SET}))`
		const results = await this.db.batch<HealthOverviewPart>([
			this.db.prepare(`SELECT 'check' AS part, c.* FROM health_checks c WHERE c.source_id IN (${ID_SET}) ORDER BY c.path, c.id`).bind(sources),
			this.db.prepare(`SELECT 'current' AS part, h.* FROM current_health h WHERE h.check_id ${ofSources}`).bind(sources),
			this.db
				.prepare(`SELECT 'observation' AS part, latest.* FROM (
						SELECT o.*, ROW_NUMBER() OVER (PARTITION BY o.check_id ORDER BY o.observed_at DESC, o.id DESC) AS position
						FROM health_observations o WHERE o.check_id ${ofSources}
					) latest WHERE latest.position <= ? ORDER BY latest.check_id, latest.position`)
				.bind(sources, limit),
			this.db.prepare(`SELECT 'telemetry' AS part, t.source_id, t.state FROM current_telemetry_health t WHERE t.source_id IN (${ID_SET})`).bind(sources),
		])
		const overviews = new Map(sourceIds.map((id): [string, SourceHealthOverview] => [id, { checks: [], telemetryState: null }]))
		const checks = new Map<string, HealthCheckOverview>()
		for (const row of results.flatMap((result) => result.results)) {
			if (row.part === 'check') {
				const overview: HealthCheckOverview = { check: healthCheckRow(row), current: null, history: [] }
				checks.set(row.id, overview)
				overviews.get(row.source_id)?.checks.push(overview)
			} else if (row.part === 'telemetry') {
				const overview = overviews.get(row.source_id)
				if (overview !== undefined) overview.telemetryState = healthState(row.state)
			} else {
				const overview = checks.get(row.check_id)
				if (overview === undefined) continue
				if (row.part === 'current') overview.current = currentHealthRow(row)
				else overview.history.push(healthObservationRow(row))
			}
		}
		return overviews
	}

	async getCheck(checkId: string): Promise<HealthCheckRow | null> {
		const row = await this.db.prepare('SELECT * FROM health_checks WHERE id = ?').bind(checkId).first<HealthCheckRow>()
		return row === null ? null : healthCheckRow(row)
	}

	async upsertCheck(input: CheckSettings & { id: string; sourceId: string }): Promise<void> {
		const values = checkValues(input)
		const now = this.now()
		await this.db
			.prepare(`INSERT INTO health_checks
				(id, source_id, url, path, enabled, interval_ms, timeout_ms, expected_status,
					failure_threshold, recovery_threshold, stale_after_ms, due_at, claimed_until, claim_token, created_at, updated_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)
				ON CONFLICT (id) DO UPDATE SET
					path = excluded.path,
					url = excluded.url,
					enabled = excluded.enabled,
					interval_ms = excluded.interval_ms,
					timeout_ms = excluded.timeout_ms,
					expected_status = excluded.expected_status,
					failure_threshold = excluded.failure_threshold,
					recovery_threshold = excluded.recovery_threshold,
					stale_after_ms = excluded.stale_after_ms,
					due_at = CASE WHEN health_checks.enabled = 0 AND excluded.enabled = 1 THEN excluded.due_at ELSE health_checks.due_at END,
					updated_at = excluded.updated_at
				WHERE health_checks.source_id = excluded.source_id`)
			.bind(
				input.id,
				input.sourceId,
				input.path,
				input.path,
				...values,
				now,
				now,
				now,
			)
			.run()
	}

	/**
	 * Create a check under an id the caller names (`expected` null), or change it only while it is `expected`;
	 * false when it is something else now.
	 */
	async replaceCheck(check: { id: string; sourceId: string }, expected: ExpectedCheck | null, next: CheckSettings): Promise<boolean> {
		const values = checkValues(next)
		const now = this.now()
		const statement = expected === null
			? this.db
				.prepare(`INSERT INTO health_checks
					(id, source_id, url, path, enabled, interval_ms, timeout_ms, expected_status,
						failure_threshold, recovery_threshold, stale_after_ms, due_at, claimed_until, claim_token, created_at, updated_at)
					VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?) ON CONFLICT (id) DO NOTHING`)
				.bind(check.id, check.sourceId, next.path, next.path, ...values, now, now, now)
			: this.db
				.prepare(`UPDATE health_checks SET url = ?, path = ?, enabled = ?, interval_ms = ?, timeout_ms = ?, expected_status = ?,
						failure_threshold = ?, recovery_threshold = ?, stale_after_ms = ?,
						due_at = CASE WHEN enabled = 0 AND ? = 1 THEN ? ELSE due_at END, updated_at = ?
					WHERE id = ? AND source_id = ? AND ${CHECK_HOLDS}`)
				.bind(next.path, next.path, ...values, next.enabled ? 1 : 0, now, now, check.id, check.sourceId, ...expectedValues(expected))
		return (await statement.run()).meta.changes === 1
	}

	/** Delete a check with its history; with `expected`, only while it is that. */
	async deleteCheck(sourceId: string, checkId: string, expected?: ExpectedCheck): Promise<boolean> {
		const held = expected === undefined ? '' : ` AND ${CHECK_HOLDS}`
		const values = expected === undefined ? [] : expectedValues(expected)
		const check = `(SELECT id FROM health_checks WHERE id = ? AND source_id = ?${held})`
		const key = [checkId, sourceId, ...values]
		const results = await this.db.batch<{ id: string }>([
			// Locks the row on Postgres, so no change lands between the history's delete and the check's.
			this.db.prepare(`UPDATE health_checks SET updated_at = updated_at WHERE id = ? AND source_id = ?${held}`).bind(...key),
			this.db.prepare(`DELETE FROM health_observations WHERE check_id IN ${check}`).bind(...key),
			this.db.prepare(`DELETE FROM current_health WHERE check_id IN ${check}`).bind(...key),
			this.db.prepare(`DELETE FROM health_transitions WHERE check_id IN ${check}`).bind(...key),
			this.db.prepare(`DELETE FROM health_checks WHERE id = ? AND source_id = ?${held} RETURNING id`).bind(...key),
		])
		return results[4]?.results.length === 1
	}

	async claimDueChecks(input: { limit: number; leaseMs: number }): Promise<ClaimedHealthCheck[]> {
		const limit = positiveInteger(input.limit, 'claim limit')
		const leaseMs = positiveInteger(input.leaseMs, 'lease')
		const now = this.now()
		const token = uuidv7(now)
		const { results } = await this.db.prepare(this.claimSql())
			.bind(now + leaseMs, token, now, now, limit)
			.all<ClaimedHealthCheckRow>()
		const claimed: ClaimedHealthCheck[] = []
		for (const row of results) {
			const source = await this.db.prepare('SELECT public_origin FROM sources WHERE id = ? AND enabled = 1')
				.bind(row.source_id)
				.first<{ public_origin: string | null }>()
			claimed.push({
				id: row.id,
				sourceId: row.source_id,
				publicOrigin: source?.public_origin ?? null,
				path: row.path,
				intervalMs: number(row.interval_ms, 'health_checks.interval_ms'),
				timeoutMs: number(row.timeout_ms, 'health_checks.timeout_ms'),
				expectedStatus: row.expected_status,
				failureThreshold: row.failure_threshold,
				recoveryThreshold: row.recovery_threshold,
				staleAfterMs: number(row.stale_after_ms, 'health_checks.stale_after_ms'),
				claimToken: row.claim_token,
			})
		}
		return claimed
	}

	async completeLease(input: { checkId: string; claimToken: string; nextDueAt: number }): Promise<boolean> {
		const result = await this.db
			.prepare(`UPDATE health_checks SET due_at = ?, claimed_until = NULL, claim_token = NULL, updated_at = ?
				WHERE id = ? AND claim_token = ?`)
			.bind(input.nextDueAt, this.now(), input.checkId, input.claimToken)
			.run()
		return result.meta.changes === 1
	}

	async getCurrent(checkId: string): Promise<CurrentHealthRow | null> {
		const row = await this.db.prepare('SELECT * FROM current_health WHERE check_id = ?')
			.bind(checkId)
			.first<CurrentHealthDatabaseRow>()
		return row === null ? null : currentHealthRow(row)
	}

	async recordHttpObservation(input: {
		sourceId: string
		checkId: string
		observationId: string
		attempt: HttpCheckAttempt
		decision: HttpHealthDecision
		historyLimit?: number
	}): Promise<EnqueuedHealthAlerts> {
		const historyLimit = positiveInteger(input.historyLimit ?? DEFAULT_HEALTH_HISTORY_LIMIT, 'history limit')
		const transition = input.decision.transition
		const statements = [
			this.db
				.prepare(`INSERT INTO health_observations
					(id, check_id, state, observed_at, latency_ms, detail_code, successful, status_code, transition_id)
					VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
				.bind(
					input.observationId,
					input.checkId,
					input.decision.current.state,
					input.attempt.observedAt,
					input.attempt.latencyMs,
					input.attempt.detailCode,
					input.attempt.successful ? 1 : 0,
					input.attempt.status,
					transition?.id ?? null,
				),
			this.db
				.prepare(`INSERT INTO current_health
					(check_id, state, observed_at, latency_ms, detail_code, consecutive_failures, consecutive_successes, transition_id)
					VALUES (?, ?, ?, ?, ?, ?, ?, ?)
					ON CONFLICT (check_id) DO UPDATE SET
						state = excluded.state,
						observed_at = excluded.observed_at,
						latency_ms = excluded.latency_ms,
						detail_code = excluded.detail_code,
						consecutive_failures = excluded.consecutive_failures,
						consecutive_successes = excluded.consecutive_successes,
						transition_id = excluded.transition_id
					WHERE current_health.observed_at <= excluded.observed_at`)
				.bind(
					input.checkId,
					input.decision.current.state,
					input.decision.current.observedAt,
					input.decision.current.latencyMs,
					input.decision.current.detailCode,
					input.decision.current.consecutiveFailures,
					input.decision.current.consecutiveSuccesses,
					input.decision.current.transitionId,
				),
		]
		if (transition !== null) {
			statements.push(
				this.db
					.prepare(`INSERT INTO health_transitions
						(id, source_id, check_id, kind, from_state, to_state, occurred_at)
						VALUES (?, ?, ?, ?, ?, ?, ?)
						ON CONFLICT (id) DO NOTHING`)
					.bind(
						transition.id,
						input.sourceId,
						input.checkId,
						transition.kind,
						transition.from,
						transition.to,
						transition.at,
					),
			)
		}
		statements.push(
			this.db
				.prepare(`DELETE FROM health_observations
					WHERE check_id = ? AND id NOT IN (
						SELECT id FROM health_observations WHERE check_id = ?
						ORDER BY observed_at DESC, id DESC LIMIT ?
					)`)
				.bind(input.checkId, input.checkId, historyLimit),
		)
		return this.storeWithAlerts(statements, transition === null ? null : { ...transition, sourceId: input.sourceId, checkId: input.checkId })
	}

	async history(checkId: string, limit: number): Promise<HealthObservationRow[]> {
		const boundedLimit = Math.min(DEFAULT_HEALTH_HISTORY_LIMIT, positiveInteger(limit, 'history limit'))
		const { results } = await this.db
			.prepare(`SELECT * FROM health_observations WHERE check_id = ?
				ORDER BY observed_at DESC, id DESC LIMIT ?`)
			.bind(checkId, boundedLimit)
			.all<HealthObservationDatabaseRow>()
		return results.map(healthObservationRow)
	}

	async getTelemetryState(sourceId: string): Promise<HealthState | null> {
		const row = await this.db.prepare('SELECT state FROM current_telemetry_health WHERE source_id = ?')
			.bind(sourceId)
			.first<{ state: string }>()
		return row === null ? null : healthState(row.state)
	}

	async listEnabledSourceIds(): Promise<string[]> {
		const { results } = await this.db
			.prepare('SELECT id FROM sources WHERE enabled = 1 ORDER BY id')
			.all<{ id: string }>()
		return results.map((row) => row.id)
	}

	async recordTelemetryObservation(input: {
		id: string
		sourceId: string
		evaluated: EvaluatedTelemetryHealth
		transition: HealthTransition | null
		historyLimit?: number
	}): Promise<EnqueuedHealthAlerts> {
		const historyLimit = positiveInteger(input.historyLimit ?? DEFAULT_HEALTH_HISTORY_LIMIT, 'history limit')
		const payload = JSON.stringify(input.evaluated)
		const statements = [
			this.db
				.prepare(`INSERT INTO telemetry_health_observations
					(id, source_id, state, observed_at, payload, transition_id)
					VALUES (?, ?, ?, ?, ?, ?)`)
				.bind(
					input.id,
					input.sourceId,
					input.evaluated.state,
					input.evaluated.observedAt,
					payload,
					input.transition?.id ?? null,
				),
			this.db
				.prepare(`INSERT INTO current_telemetry_health
					(source_id, state, observed_at, payload, transition_id)
					VALUES (?, ?, ?, ?, ?)
					ON CONFLICT (source_id) DO UPDATE SET
						state = excluded.state,
						observed_at = excluded.observed_at,
						payload = excluded.payload,
						transition_id = excluded.transition_id
					WHERE current_telemetry_health.observed_at <= excluded.observed_at`)
				.bind(
					input.sourceId,
					input.evaluated.state,
					input.evaluated.observedAt,
					payload,
					input.transition?.id ?? null,
				),
		]
		if (input.transition !== null) {
			statements.push(
				this.db
					.prepare(`INSERT INTO health_transitions
						(id, source_id, check_id, kind, from_state, to_state, occurred_at)
						VALUES (?, ?, NULL, ?, ?, ?, ?)
						ON CONFLICT (id) DO NOTHING`)
					.bind(
						input.transition.id,
						input.sourceId,
						input.transition.kind,
						input.transition.from,
						input.transition.to,
						input.transition.at,
					),
			)
		}
		statements.push(
			this.db
				.prepare(`DELETE FROM telemetry_health_observations
					WHERE source_id = ? AND id NOT IN (
						SELECT id FROM telemetry_health_observations WHERE source_id = ?
						ORDER BY observed_at DESC, id DESC LIMIT ?
					)`)
				.bind(input.sourceId, input.sourceId, historyLimit),
		)
		return this.storeWithAlerts(statements, input.transition)
	}

	/** The outbox writes of one transition, for the batch that stores it: a stored transition is never decided again. */
	private async transitionAlerts(transition: HealthTransition): Promise<TransitionAlerts> {
		const { results: channels } = await this.db
			.prepare(`SELECT channel.id, channel.type
				FROM notification_channels channel
				JOIN alert_rules rule
					ON rule.source_id = channel.source_id AND rule.type = channel.scope AND rule.enabled = 1
				WHERE channel.source_id = ? AND channel.scope = ? AND channel.enabled = 1
				ORDER BY channel.id`)
			.bind(transition.sourceId, transition.kind)
			.all<ChannelRow>()
		const now = this.now()
		const statements = channels.filter((channel) => channel.type === 'webhook').map((channel) =>
			this.db
				.prepare(`INSERT INTO notification_outbox
					(id, dedup_key, source_id, channel_id, kind, payload, created_at, attempts, max_attempts, visible_at,
						claimed_until, claim_token, delivered_at, abandoned_at)
					SELECT ?, ?, ?, ?, ?, ?, ?, 0, 6, ?, NULL, NULL, NULL, NULL
					FROM notification_channels
					WHERE id = ? AND source_id = ? AND scope = ? AND enabled = 1 ${this.shareLock()}
					ON CONFLICT (dedup_key) DO NOTHING
					RETURNING id`)
				.bind(
					uuidv7(now),
					healthAlertDedupKey(transition, channel.id),
					transition.sourceId,
					channel.id,
					transition.kind,
					JSON.stringify({
						transitionId: transition.id,
						sourceId: transition.sourceId,
						checkId: transition.checkId,
						kind: transition.kind,
						from: transition.from,
						to: transition.to,
						at: transition.at,
					}),
					now,
					now,
					channel.id,
					transition.sourceId,
					transition.kind,
				)
		)
		return { statements, deferredEmail: channels.filter((channel) => channel.type === 'email').length }
	}

	/** Runs the observation's statements and its alerts as one batch, and counts the alerts it stored. */
	private async storeWithAlerts(statements: SqlStatement[], transition: HealthTransition | null): Promise<EnqueuedHealthAlerts> {
		const alerts = transition === null ? { statements: [], deferredEmail: 0 } : await this.transitionAlerts(transition)
		const results = await this.db.batch([...statements, ...alerts.statements])
		const enqueued = results.slice(statements.length).reduce((count, result) => count + result.results.length, 0)
		return { enqueued, deferredEmail: alerts.deferredEmail }
	}
}

export class SqliteHealthRepository extends HealthRepository {
	protected shareLock(): string {
		return ''
	}

	protected claimSql(): string {
		return `UPDATE health_checks SET claimed_until = ?, claim_token = ?
			WHERE id IN (
				SELECT id FROM health_checks
				WHERE enabled = 1 AND due_at <= ? AND (claimed_until IS NULL OR claimed_until <= ?)
				ORDER BY due_at, id LIMIT ?
			)
			RETURNING *`
	}
}

export class PostgresHealthRepository extends HealthRepository {
	protected shareLock(): string {
		return 'FOR SHARE'
	}

	protected claimSql(): string {
		return `UPDATE health_checks SET claimed_until = ?, claim_token = ?
			WHERE id IN (
				SELECT id FROM health_checks
				WHERE enabled = 1 AND due_at <= ? AND (claimed_until IS NULL OR claimed_until <= ?)
				ORDER BY due_at, id LIMIT ?
				FOR UPDATE SKIP LOCKED
			)
			RETURNING *`
	}
}

function healthCheckRow(row: HealthCheckRow): HealthCheckRow {
	return {
		...row,
		interval_ms: number(row.interval_ms, 'health_checks.interval_ms'),
		timeout_ms: number(row.timeout_ms, 'health_checks.timeout_ms'),
		stale_after_ms: number(row.stale_after_ms, 'health_checks.stale_after_ms'),
		due_at: number(row.due_at, 'health_checks.due_at'),
		claimed_until: row.claimed_until === null ? null : number(row.claimed_until, 'health_checks.claimed_until'),
		created_at: number(row.created_at, 'health_checks.created_at'),
		updated_at: number(row.updated_at, 'health_checks.updated_at'),
	}
}

function currentHealthRow(row: CurrentHealthDatabaseRow): CurrentHealthRow {
	const state = healthState(row.state)
	if (state === 'stale' || state === 'unavailable') throw new Error('stored HTTP health state is not a transition state')
	return {
		checkId: row.check_id,
		state,
		observedAt: number(row.observed_at, 'current_health.observed_at'),
		latencyMs: row.latency_ms === null ? null : number(row.latency_ms, 'current_health.latency_ms'),
		detailCode: detailCode(row.detail_code),
		consecutiveFailures: row.consecutive_failures,
		consecutiveSuccesses: row.consecutive_successes,
		transitionId: row.transition_id,
	}
}

function healthObservationRow(row: HealthObservationDatabaseRow): HealthObservationRow {
	return {
		id: row.id,
		checkId: row.check_id,
		state: healthState(row.state),
		observedAt: number(row.observed_at, 'health_observations.observed_at'),
		latencyMs: row.latency_ms === null ? null : number(row.latency_ms, 'health_observations.latency_ms'),
		detailCode: row.detail_code,
		successful: row.successful === 1,
		statusCode: row.status_code,
		transitionId: row.transition_id,
	}
}

const healthStateSchema = z.enum(['healthy', 'degraded', 'failed', 'stale', 'unavailable'])
const detailCodeSchema = z.enum(['ok', 'unexpected_status', 'redirect', 'timeout', 'cancelled', 'network_error'])

function healthState(value: string): HealthState {
	const result = healthStateSchema.safeParse(value)
	if (!result.success) throw new Error('invalid stored health state')
	return result.data
}

function detailCode(value: string): HttpCheckDetailCode {
	const result = detailCodeSchema.safeParse(value)
	if (!result.success) throw new Error('invalid stored health detail code')
	return result.data
}

function positiveInteger(value: number, label: string): number {
	if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${label} must be a positive integer`)
	return value
}

function number(value: number | string, field: string): number {
	const parsed = typeof value === 'number' ? value : Number(value)
	if (!Number.isSafeInteger(parsed)) throw new Error(`invalid numeric ${field}`)
	return parsed
}
