// What an approval request in Control reads of an environment's settings (`OPERATIONS_SETTINGS_READ_PATH`): under the
// sync key, since its maintenance reads them with no person's token, and never with a webhook's address.

import { canonicalOperationsServiceKey } from '@fabrika/operations-contract/catalog'
import {
	applicationAlertKindSchema,
	canonicalWebhookTarget,
	type OperationsHealthCheckSettings,
	type OperationsSettings,
	type OperationsSettingsReadRequest,
	operationsSettingsReadRequestSchema,
	type OperationsSettingsReadResponse,
	ruledAlertKindSchema,
} from '@fabrika/operations-contract/settings'
import type { HealthCheckRow, HealthRepository } from './health-repository.js'
import { sha256Hex } from './ingest.js'
import type { OperationsRepositories } from './repositories.js'
import { jsonError, validBearer } from './sync-key.js'

const MAX_BODY_BYTES = 4 * 1024

export interface SettingsHandlerOptions {
	repositories: OperationsRepositories
	health: HealthRepository
	syncKey: string
}

export async function handleOperationsSettingsRequest(request: Request, options: SettingsHandlerOptions): Promise<Response> {
	if (request.method !== 'POST') return jsonError(405, 'method not allowed', { Allow: 'POST' })
	if (!(await validBearer(request.headers.get('authorization'), options.syncKey))) return jsonError(401, 'unauthorized')
	const input = await readInput(request)
	if (input === null) return jsonError(400, 'invalid settings request')
	const settings: OperationsSettingsReadResponse = { settings: await operationsSettings(options, input) }
	return Response.json(settings)
}

async function readInput(request: Request): Promise<OperationsSettingsReadRequest | null> {
	try {
		const raw = await request.text()
		if (raw.length > MAX_BODY_BYTES) return null
		const parsed = operationsSettingsReadRequestSchema.safeParse(JSON.parse(raw))
		return parsed.success ? parsed.data : null
	} catch {
		return null
	}
}

/** The settings of an enabled source of Control's catalog; null for any other, the installation's own included. */
async function operationsSettings(
	{ repositories, health }: Pick<SettingsHandlerOptions, 'repositories' | 'health'>,
	{ coordinate }: OperationsSettingsReadRequest,
): Promise<OperationsSettings | null> {
	const source = await repositories.sources.getByCoordinate(
		coordinate.appId,
		coordinate.environment,
		canonicalOperationsServiceKey(coordinate.serviceKey),
	)
	if (source === null) return null
	const [spike, rules, channels, notified, checks] = await Promise.all([
		repositories.alerts.getConfig(source.id),
		repositories.alerts.listRules(source.id),
		repositories.alerts.listChannels(source.id),
		repositories.alerts.notifiedChannels(source.id),
		health.listChecks(source.id),
	])
	const webhooks = channels.flatMap((channel) => {
		const alert = applicationAlertKindSchema.safeParse(channel.scope)
		return alert.success && channel.type === 'webhook' ? [{ ...channel, alert: alert.data }] : []
	})
	return {
		sourceId: source.id,
		publicOrigin: source.public_origin,
		spike: spike === null ? null : { threshold: spike.threshold, enabled: spike.enabled === 1 },
		rules: rules.flatMap((rule) => {
			const alert = ruledAlertKindSchema.safeParse(rule.type)
			return alert.success ? [{ alert: alert.data, enabled: rule.enabled === 1 }] : []
		}),
		channels: await Promise.all(webhooks.map(async (channel) => ({
			id: channel.id,
			alert: channel.alert,
			enabled: channel.enabled === 1,
			host: hostOf(channel.target),
			targetDigest: await sha256Hex(canonicalWebhookTarget(channel.target)),
			notified: notified.has(channel.id),
		}))),
		checks: checks.map((check) => ({ id: check.id, ...checkSettings(check), createdAt: Number(check.created_at) })),
	}
}

export function checkSettings(check: HealthCheckRow): OperationsHealthCheckSettings {
	return {
		path: check.path,
		enabled: check.enabled === 1,
		intervalMs: Number(check.interval_ms),
		timeoutMs: Number(check.timeout_ms),
		expectedStatus: check.expected_status,
		failureThreshold: check.failure_threshold,
		recoveryThreshold: check.recovery_threshold,
		staleAfterMs: Number(check.stale_after_ms),
	}
}

function hostOf(target: string): string {
	return URL.canParse(target) ? new URL(target).host : 'an address that cannot be read'
}
