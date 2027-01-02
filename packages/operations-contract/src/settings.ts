/**
 * What an environment's operator settings are and how a change a person approved in Control is applied to them: a read
 * under Control's sync key, which never answers a webhook's address, and one change written only over what it replaces.
 */

import { z } from 'zod'
import type { OperationsHealthCheckUpsertRequestDto } from './operator-api.js'

export {
	DEFAULT_FAILURE_THRESHOLD,
	DEFAULT_HEALTH_TIMEOUT_MS,
	DEFAULT_RECOVERY_THRESHOLD,
	MAX_HEALTH_TIMEOUT_MS,
	resolveHealthCheckUrl,
} from './health-target.js'
export { canonicalWebhookTarget, isValidWebhookTarget } from './webhook-target.js'

export const OPERATIONS_SETTINGS_READ_PATH = '/private/settings/read'

/** The alerts of an application's environment; `security` belongs to the installation's own source. */
export const applicationAlertKindSchema = z.enum(['new_issue', 'regression', 'spike', 'failed_check', 'recovery', 'unhealthy_telemetry'])
export type OperationsApplicationAlertKind = z.infer<typeof applicationAlertKindSchema>

/** An alert with a rule of its own; a spike is switched by its threshold's setting. */
export const ruledAlertKindSchema = applicationAlertKindSchema.exclude(['spike'])
export type OperationsRuledAlertKind = z.infer<typeof ruledAlertKindSchema>

const count = z.number().int().safe().positive()
const digest = z.string().regex(/^[0-9a-f]{64}$/)

export const spikeSettingSchema = z.object({ threshold: count, enabled: z.boolean() })
export type OperationsSpikeSetting = z.infer<typeof spikeSettingSchema>

/** A channel as it is told apart without its target, which often holds a token: `targetDigest` is the SHA-256 of `canonicalWebhookTarget`. */
export const channelStateSchema = z.object({ alert: applicationAlertKindSchema, enabled: z.boolean(), targetDigest: digest })
export type OperationsChannelState = z.infer<typeof channelStateSchema>

export const healthCheckSettingsSchema = z.object({
	path: z.string().min(1),
	enabled: z.boolean(),
	intervalMs: count,
	timeoutMs: count,
	expectedStatus: count,
	failureThreshold: count,
	recoveryThreshold: count,
	staleAfterMs: count,
}) satisfies z.ZodType<OperationsHealthCheckUpsertRequestDto>
export type OperationsHealthCheckSettings = z.infer<typeof healthCheckSettingsSchema>

/** A check as it is there now: one removed and created again under the same id is another, by its `createdAt`. */
export const healthCheckStateSchema = healthCheckSettingsSchema.extend({ createdAt: z.number().int().safe().nonnegative() })
export type OperationsHealthCheckState = z.infer<typeof healthCheckStateSchema>

export const operationsSettingsReadRequestSchema = z.object({
	coordinate: z.object({ appId: z.string().min(1), environment: z.string().min(1), serviceKey: z.string().min(1).optional() }),
})
export type OperationsSettingsReadRequest = z.infer<typeof operationsSettingsReadRequestSchema>

export const operationsSettingsSchema = z.object({
	sourceId: z.string().min(1),
	/** Where a health check's path is called; null when the environment has no address, and then no check runs. */
	publicOrigin: z.string().nullable(),
	spike: spikeSettingSchema.nullable(),
	rules: z.array(z.object({ alert: ruledAlertKindSchema, enabled: z.boolean() })),
	channels: z.array(channelStateSchema.extend({
		id: z.string().min(1),
		host: z.string(),
		/** Whether the delivery history names it, and it therefore cannot be removed. */
		notified: z.boolean(),
	})),
	checks: z.array(healthCheckStateSchema.extend({ id: z.string().min(1) })),
})
export type OperationsSettings = z.infer<typeof operationsSettingsSchema>

/** `settings` is null for an environment Operations has no source of. */
export const operationsSettingsReadResponseSchema = z.object({ settings: operationsSettingsSchema.nullable() })
export type OperationsSettingsReadResponse = z.infer<typeof operationsSettingsReadResponseSchema>

/**
 * One change with what it replaces (`expected`, null for nothing): applied only while that holds, refused 409 otherwise.
 * The caller names the id of a new channel or check, so an interrupted change can be looked up.
 */
export const operationsSettingsChangeSchema = z.discriminatedUnion('kind', [
	z.object({ kind: z.literal('spike'), expected: spikeSettingSchema.nullable(), next: spikeSettingSchema }),
	z.object({ kind: z.literal('rule'), alert: ruledAlertKindSchema, expected: z.boolean().nullable(), next: z.boolean() }),
	z.object({
		kind: z.literal('channel'),
		id: z.string().min(1).max(64),
		expected: channelStateSchema.nullable(),
		/** `target` is null to keep the one it has. */
		next: z.object({ alert: applicationAlertKindSchema, enabled: z.boolean(), target: z.string().max(2_048).nullable() }),
	}),
	z.object({ kind: z.literal('channel_removal'), id: z.string().min(1), expected: channelStateSchema }),
	z.object({
		kind: z.literal('check'),
		id: z.string().min(1).max(64),
		expected: healthCheckStateSchema.nullable(),
		next: healthCheckSettingsSchema,
	}),
	z.object({ kind: z.literal('check_removal'), id: z.string().min(1), expected: healthCheckStateSchema }),
])
export type OperationsSettingsChange = z.infer<typeof operationsSettingsChangeSchema>
