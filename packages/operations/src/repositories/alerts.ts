import { canonicalWebhookTarget } from '@fabrika/operations-contract/settings'
import { type SqlDatabase, uuidv7 } from '@fabrika/platform'
import { HEALTH_ALERT_KINDS } from '../health.js'
import { parseObject } from './values.js'

// Health alerts carry the outage signal and security alerts an intrusion signal; both are few, and a backlog of issue
// alerts never delays them.
const PRIORITY_ALERT_KINDS = [...HEALTH_ALERT_KINDS, 'security']
const CLAIM_ORDER = `CASE WHEN kind IN (${PRIORITY_ALERT_KINDS.map((kind) => `'${kind}'`).join(', ')}) THEN 0 ELSE 1 END, visible_at, id`

export interface NotificationChannelRow {
	id: string
	source_id: string
	scope: string
	type: string
	target: string
	enabled: number
}

export interface AlertConfigRow {
	source_id: string
	threshold: number
	enabled: number
}

export interface AlertRuleRow {
	source_id: string
	type: string
	enabled: number
}

/** A channel still is what was read of it. */
const CHANNEL_HOLDS = 'scope = ? AND type = ? AND target = ? AND enabled = ?'
const channelValues = (row: NotificationChannelRow) => [row.scope, row.type, row.target, row.enabled]

export interface ClaimedNotification {
	id: string
	dedupKey: string
	type: string
	target: string
	payload: Record<string, unknown>
	attempts: number
	maxAttempts: number
	claimToken: string
}

export abstract class AlertsRepository {
	constructor(protected readonly db: SqlDatabase, protected readonly now: () => number = Date.now) {}

	protected abstract claimSql(): string

	/** Ends a read of a channel that a change of it waits for, and that waits for a change; empty where writes are serial. */
	protected abstract shareLock(): string

	/** Ends a read of outbox rows to write: it passes over the ones another holds, so a claim never waits for a change. */
	protected abstract skipLocked(): string

	async setConfig(sourceId: string, input: { threshold: number; enabled: boolean }): Promise<void> {
		if (!Number.isInteger(input.threshold) || input.threshold <= 0) throw new RangeError('Alert threshold must be a positive integer.')
		await this.db
			.prepare(`INSERT INTO alert_config (source_id, threshold, enabled) VALUES (?, ?, ?)
				ON CONFLICT (source_id) DO UPDATE SET threshold = excluded.threshold, enabled = excluded.enabled`)
			.bind(sourceId, input.threshold, input.enabled ? 1 : 0)
			.run()
	}

	/** Write the spike setting only over `expected` (null for none yet); false when it is something else now. */
	async replaceConfig(
		sourceId: string,
		expected: { threshold: number; enabled: boolean } | null,
		next: { threshold: number; enabled: boolean },
	): Promise<boolean> {
		const statement = expected === null
			? this.db.prepare('INSERT INTO alert_config (source_id, threshold, enabled) VALUES (?, ?, ?) ON CONFLICT (source_id) DO NOTHING')
				.bind(sourceId, next.threshold, next.enabled ? 1 : 0)
			: this.db.prepare('UPDATE alert_config SET threshold = ?, enabled = ? WHERE source_id = ? AND threshold = ? AND enabled = ?')
				.bind(next.threshold, next.enabled ? 1 : 0, sourceId, expected.threshold, expected.enabled ? 1 : 0)
		return (await statement.run()).meta.changes === 1
	}

	getConfig(sourceId: string): Promise<AlertConfigRow | null> {
		return this.db.prepare('SELECT * FROM alert_config WHERE source_id = ?').bind(sourceId).first<AlertConfigRow>()
	}

	async listEnabledConfigs(): Promise<AlertConfigRow[]> {
		const { results } = await this.db.prepare('SELECT * FROM alert_config WHERE enabled = 1 ORDER BY source_id').all<AlertConfigRow>()
		return results
	}

	async deleteConfig(sourceId: string): Promise<boolean> {
		const result = await this.db.prepare('DELETE FROM alert_config WHERE source_id = ?').bind(sourceId).run()
		return result.meta.changes === 1
	}

	async setRule(sourceId: string, type: string, enabled: boolean): Promise<void> {
		await this.db
			.prepare(`INSERT INTO alert_rules (source_id, type, enabled) VALUES (?, ?, ?)
				ON CONFLICT (source_id, type) DO UPDATE SET enabled = excluded.enabled`)
			.bind(sourceId, type, enabled ? 1 : 0)
			.run()
	}

	/** As `replaceConfig`, for one rule. */
	async replaceRule(sourceId: string, type: string, expected: boolean | null, next: boolean): Promise<boolean> {
		const statement = expected === null
			? this.db.prepare('INSERT INTO alert_rules (source_id, type, enabled) VALUES (?, ?, ?) ON CONFLICT (source_id, type) DO NOTHING')
				.bind(sourceId, type, next ? 1 : 0)
			: this.db.prepare('UPDATE alert_rules SET enabled = ? WHERE source_id = ? AND type = ? AND enabled = ?')
				.bind(next ? 1 : 0, sourceId, type, expected ? 1 : 0)
		return (await statement.run()).meta.changes === 1
	}

	async listRules(sourceId: string): Promise<AlertRuleRow[]> {
		const { results } = await this.db.prepare('SELECT * FROM alert_rules WHERE source_id = ? ORDER BY type')
			.bind(sourceId)
			.all<AlertRuleRow>()
		return results
	}

	async deleteRule(sourceId: string, type: string): Promise<boolean> {
		const result = await this.db.prepare('DELETE FROM alert_rules WHERE source_id = ? AND type = ?').bind(sourceId, type).run()
		return result.meta.changes === 1
	}

	async upsertChannel(input: {
		id: string
		sourceId: string
		scope: string
		type: string
		target: string
		enabled: boolean
	}): Promise<void> {
		await this.db
			.prepare(`INSERT INTO notification_channels (id, source_id, scope, type, target, enabled)
				VALUES (?, ?, ?, ?, ?, ?)
				ON CONFLICT (id) DO UPDATE SET
					scope = excluded.scope, type = excluded.type, target = excluded.target, enabled = excluded.enabled
				WHERE notification_channels.source_id = excluded.source_id`)
			.bind(input.id, input.sourceId, input.scope, input.type, input.target, input.enabled ? 1 : 0)
			.run()
	}

	/** Create a channel under an id the caller names; false when a channel has it already. */
	async createChannel(input: {
		id: string
		sourceId: string
		scope: string
		type: string
		target: string
		enabled: boolean
	}): Promise<boolean> {
		const result = await this.db
			.prepare(`INSERT INTO notification_channels (id, source_id, scope, type, target, enabled)
				VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`)
			.bind(input.id, input.sourceId, input.scope, input.type, input.target, input.enabled ? 1 : 0)
			.run()
		return result.meta.changes === 1
	}

	/**
	 * Change a channel only while it is `current`; false when it is something else now. With its target or its alert
	 * changed, what still waits for it is abandoned in the same transaction: it was meant for another receiver.
	 */
	async replaceChannel(current: NotificationChannelRow, next: { scope: string; target: string; enabled: boolean }): Promise<boolean> {
		const key = [current.id, current.source_id]
		const held = [...key, ...channelValues(current)]
		const moved = next.scope !== current.scope || canonicalWebhookTarget(next.target) !== canonicalWebhookTarget(current.target)
		const results = await this.db.batch<{ id: string }>([
			// Locks the row on Postgres, so the two statements below judge the same channel.
			this.db.prepare('UPDATE notification_channels SET enabled = enabled WHERE id = ? AND source_id = ?').bind(...key),
			...(moved
				? [
					// The claim stays, so a delivery under way still records how it ended.
					this.db
						.prepare(`UPDATE notification_outbox SET abandoned_at = ?
							WHERE channel_id = ? AND delivered_at IS NULL AND abandoned_at IS NULL
								AND EXISTS (SELECT 1 FROM notification_channels WHERE id = ? AND source_id = ? AND ${CHANNEL_HOLDS})`)
						.bind(this.now(), current.id, ...held),
				]
				: []),
			this.db
				.prepare(`UPDATE notification_channels SET scope = ?, target = ?, enabled = ?
					WHERE id = ? AND source_id = ? AND ${CHANNEL_HOLDS} RETURNING id`)
				.bind(next.scope, next.target, next.enabled ? 1 : 0, ...held),
		])
		return results.at(-1)?.results.length === 1
	}

	/** The channels of a source the delivery history names, which `deleteChannel` keeps. */
	async notifiedChannels(sourceId: string): Promise<ReadonlySet<string>> {
		const { results } = await this.db
			.prepare(`SELECT id FROM notification_channels WHERE source_id = ?
				AND EXISTS (SELECT 1 FROM notification_outbox WHERE notification_outbox.channel_id = notification_channels.id)`)
			.bind(sourceId)
			.all<{ id: string }>()
		return new Set(results.map((row) => row.id))
	}

	async listChannels(sourceId: string): Promise<NotificationChannelRow[]> {
		const { results } = await this.db.prepare('SELECT * FROM notification_channels WHERE source_id = ? ORDER BY id')
			.bind(sourceId)
			.all<NotificationChannelRow>()
		return results
	}

	/**
	 * Delete a channel no notification names. The outbox keeps every notification as the source's delivery history, and
	 * each names its channel, so a channel that has one stays (`notified`); disabling it stops new ones. With `current`,
	 * only while the channel still is that (`changed`).
	 */
	async deleteChannel(
		sourceId: string,
		id: string,
		current?: NotificationChannelRow,
	): Promise<'deleted' | 'not_found' | 'notified' | 'changed'> {
		let deleted: boolean
		try {
			const result = await this.db
				.prepare(`DELETE FROM notification_channels WHERE source_id = ? AND id = ?
					${current === undefined ? '' : `AND ${CHANNEL_HOLDS}`}
					AND NOT EXISTS (SELECT 1 FROM notification_outbox WHERE notification_outbox.channel_id = notification_channels.id)`)
				.bind(sourceId, id, ...(current === undefined ? [] : channelValues(current)))
				.run()
			deleted = result.meta.changes === 1
		} catch (cause) {
			// A notification queued between the check and the delete trips the foreign key instead.
			if (await this.channelNotified(sourceId, id).catch(() => false)) return 'notified'
			throw cause
		}
		if (deleted) return 'deleted'
		const channel = await this.db.prepare('SELECT 1 AS found FROM notification_channels WHERE source_id = ? AND id = ?')
			.bind(sourceId, id)
			.first<{ found: number }>()
		if (channel === null) return 'not_found'
		return current === undefined || (await this.channelNotified(sourceId, id)) ? 'notified' : 'changed'
	}

	private async channelNotified(sourceId: string, id: string): Promise<boolean> {
		const row = await this.db.prepare('SELECT 1 AS found FROM notification_outbox WHERE source_id = ? AND channel_id = ? LIMIT 1')
			.bind(sourceId, id)
			.first<{ found: number }>()
		return row !== null
	}

	async tryClaim(key: string, ttlMs: number): Promise<boolean> {
		const now = this.now()
		const row = await this.db
			.prepare(`INSERT INTO alert_claims (claim_key, claimed_at, expires_at)
				VALUES (?, ?, ?)
				ON CONFLICT (claim_key) DO UPDATE SET
					claimed_at = excluded.claimed_at,
					expires_at = excluded.expires_at
				WHERE alert_claims.expires_at <= ?
				RETURNING claim_key`)
			.bind(key, now, now + ttlMs, now)
			.first<{ claim_key: string }>()
		return row !== null
	}

	/** Give a claim back, so a producer whose alert did not reach the outbox claims it again on its next pass. */
	async releaseClaim(key: string): Promise<void> {
		await this.db.prepare('DELETE FROM alert_claims WHERE claim_key = ?').bind(key).run()
	}

	async liveClaims(keys: string[]): Promise<Set<string>> {
		if (keys.length === 0) return new Set()
		const { results } = await this.db
			.prepare(`SELECT claim_key FROM alert_claims WHERE claim_key IN (${keys.map(() => '?').join(', ')}) AND expires_at > ?`)
			.bind(...keys, this.now())
			.all<{ claim_key: string }>()
		return new Set(results.map((row) => row.claim_key))
	}

	async hasNotification(dedupKey: string): Promise<boolean> {
		const row = await this.db.prepare('SELECT 1 AS found FROM notification_outbox WHERE dedup_key = ?').bind(dedupKey).first<{ found: number }>()
		return row !== null
	}

	/** Queue a message for a channel that is on and serves its alert; false when it does not, or has the message already. */
	async enqueueNotification(input: {
		dedupKey: string
		sourceId: string
		channelId: string
		kind: string
		payload: Record<string, unknown>
	}): Promise<boolean> {
		const result = await this.db
			.prepare(`INSERT INTO notification_outbox
				(id, dedup_key, source_id, channel_id, kind, payload, created_at, attempts, max_attempts, visible_at,
					claimed_until, claim_token, delivered_at, abandoned_at)
				SELECT ?, ?, ?, ?, ?, ?, ?, 0, 6, ?, NULL, NULL, NULL, NULL
				FROM notification_channels
				WHERE id = ? AND source_id = ? AND scope = ? AND enabled = 1 ${this.shareLock()}
				ON CONFLICT (dedup_key) DO NOTHING`)
			.bind(
				uuidv7(this.now()),
				input.dedupKey,
				input.sourceId,
				input.channelId,
				input.kind,
				JSON.stringify(input.payload),
				this.now(),
				this.now(),
				input.channelId,
				input.sourceId,
				input.kind,
			)
			.run()
		return result.meta.changes === 1
	}

	async claimNotifications(input: { limit: number; leaseMs: number }): Promise<ClaimedNotification[]> {
		const now = this.now()
		const claimToken = uuidv7(now)
		const claimed = await this.db.batch<{
			id: string
			dedup_key: string
			channel_id: string
			payload: string
			attempts: number
			max_attempts: number
			claim_token: string
		}>([
			this.db
				.prepare(`UPDATE notification_outbox SET abandoned_at = ?, claimed_until = NULL, claim_token = NULL
						WHERE id IN (SELECT id FROM notification_outbox
							WHERE delivered_at IS NULL AND abandoned_at IS NULL
								AND attempts >= max_attempts AND claimed_until IS NOT NULL AND claimed_until <= ? ${this.skipLocked()})`)
				.bind(now, now),
			// Queued for an alert the channel no longer serves, by a change or beside one: it waits for no one.
			this.db
				.prepare(`UPDATE notification_outbox SET abandoned_at = ?
						WHERE id IN (SELECT id FROM notification_outbox
							WHERE delivered_at IS NULL AND abandoned_at IS NULL AND (claimed_until IS NULL OR claimed_until <= ?)
								AND EXISTS (SELECT 1 FROM notification_channels
									WHERE notification_channels.id = notification_outbox.channel_id AND scope <> notification_outbox.kind)
							${this.skipLocked()})`)
				.bind(now, now),
			this.db.prepare(this.claimSql())
				.bind(now + input.leaseMs, claimToken, now, now, input.limit),
		])
		const results = claimed[2]?.results ?? []
		const notifications: ClaimedNotification[] = []
		for (const row of results) {
			// The channel may have changed since the claim: read with the message's own state, its address is never another's.
			// One only turned off since still gets this message, which has used an attempt.
			const channel = await this.db
				.prepare(`SELECT channel.type, channel.target FROM notification_outbox message
					JOIN notification_channels channel ON channel.id = message.channel_id AND channel.scope = message.kind
					WHERE message.id = ? AND message.claim_token = ? AND message.abandoned_at IS NULL`)
				.bind(row.id, row.claim_token)
				.first<{ type: string; target: string }>()
			if (!channel) continue
			notifications.push({
				id: row.id,
				dedupKey: row.dedup_key,
				type: channel.type,
				target: channel.target,
				payload: parseObject(row.payload),
				attempts: row.attempts,
				maxAttempts: row.max_attempts,
				claimToken: row.claim_token,
			})
		}
		return notifications
	}

	async completeNotification(input: {
		id: string
		claimToken: string
		delivered: boolean
		retryDelayMs?: number
		errorCode?: string
	}): Promise<boolean> {
		const now = this.now()
		const attemptId = uuidv7(now)
		const terminal = input.delivered
			? 'delivered_at = ?, claimed_until = NULL, claim_token = NULL'
			: `abandoned_at = CASE WHEN attempts >= max_attempts THEN ? ELSE abandoned_at END,
				visible_at = CASE WHEN attempts < max_attempts THEN ? ELSE visible_at END,
				claimed_until = NULL, claim_token = NULL`
		const terminalValues = input.delivered
			? [now]
			: [now, now + Math.max(0, input.retryDelayMs ?? 0)]
		const results = await this.db.batch([
			this.db
				.prepare(`INSERT INTO notification_attempts
					(id, notification_id, attempted_at, delivered, error_code)
					SELECT ?, id, ?, ?, ? FROM notification_outbox WHERE id = ? AND claim_token = ?`)
				.bind(attemptId, now, input.delivered ? 1 : 0, input.errorCode ?? null, input.id, input.claimToken),
			this.db
				.prepare(`UPDATE notification_outbox SET ${terminal} WHERE id = ? AND claim_token = ? RETURNING id`)
				.bind(...terminalValues, input.id, input.claimToken),
		])
		return results[1]?.results.length === 1
	}

	async pruneClaims(at: number = this.now()): Promise<number> {
		const result = await this.db.prepare('DELETE FROM alert_claims WHERE expires_at <= ?').bind(at).run()
		return result.meta.changes
	}
}

export class SqliteAlertsRepository extends AlertsRepository {
	protected shareLock(): string {
		return ''
	}

	protected skipLocked(): string {
		return ''
	}

	protected claimSql(): string {
		return `UPDATE notification_outbox SET claimed_until = ?, claim_token = ?, attempts = attempts + 1
			WHERE id IN (
				SELECT id FROM notification_outbox
				WHERE delivered_at IS NULL AND abandoned_at IS NULL AND visible_at <= ?
					AND (claimed_until IS NULL OR claimed_until <= ?)
					AND attempts < max_attempts
					AND EXISTS (
						SELECT 1 FROM notification_channels
						WHERE notification_channels.id = notification_outbox.channel_id AND enabled = 1 AND scope = notification_outbox.kind
					)
				ORDER BY ${CLAIM_ORDER} LIMIT ?
			)
			RETURNING id, dedup_key, channel_id, payload, attempts, max_attempts, claim_token`
	}
}

export class PostgresAlertsRepository extends AlertsRepository {
	protected shareLock(): string {
		return 'FOR SHARE'
	}

	protected skipLocked(): string {
		return 'FOR UPDATE SKIP LOCKED'
	}

	protected claimSql(): string {
		return `UPDATE notification_outbox SET claimed_until = ?, claim_token = ?, attempts = attempts + 1
			WHERE id IN (
				SELECT id FROM notification_outbox
				WHERE delivered_at IS NULL AND abandoned_at IS NULL AND visible_at <= ?
					AND (claimed_until IS NULL OR claimed_until <= ?)
					AND attempts < max_attempts
					AND EXISTS (
						SELECT 1 FROM notification_channels
						WHERE notification_channels.id = notification_outbox.channel_id AND enabled = 1 AND scope = notification_outbox.kind
					)
				ORDER BY ${CLAIM_ORDER} LIMIT ?
				FOR UPDATE SKIP LOCKED
			)
			RETURNING id, dedup_key, channel_id, payload, attempts, max_attempts, claim_token`
	}
}
