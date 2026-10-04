import { DATA_LIMITS, jsonObjectSchema, stableIdSchema } from '@fabrika/data-contract'
import { z } from 'zod'
import { generationSchema } from './invocation-schema.js'

export const integrationSchema = z.strictObject({
	id: stableIdSchema,
	targetId: stableIdSchema,
	url: z.string().max(2048).refine(value => {
		try {
			const url = new URL(value)
			return url.protocol === 'https:' && url.username === '' && url.password === '' && url.hash === ''
		} catch {
			return false
		}
	}),
	method: z.literal('POST'),
	headers: z.array(z.strictObject({
		name: z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/).max(200).refine(value =>
			![
				'cookie',
				'host',
				'content-length',
				'connection',
				'transfer-encoding',
				'idempotency-key',
			].includes(value.toLowerCase())
		),
		value: z.string().max(8192).regex(/^[\x20-\x7e]*$/),
	})).max(32),
	maxPayloadBytes: z.int().positive().max(DATA_LIMITS.maxRequestBytes),
	timeoutMs: z.int().min(1).max(30_000),
	maxAttempts: z.int().min(1).max(3),
	maxAgeSeconds: z.int().min(1).max(86_400),
})
export type TrustedIntegration = z.infer<typeof integrationSchema>

export const outboxStatusSchema = z.enum(['pending', 'sending', 'sent', 'cancelled', 'unknown', 'failed'])
export type OutboxStatus = z.infer<typeof outboxStatusSchema>
export const outboxEventSchema = z.strictObject({
	id: stableIdSchema,
	dataset_id: stableIdSchema,
	revision_id: stableIdSchema,
	action_id: stableIdSchema,
	actor_id: z.string().min(1),
	invocation_id: stableIdSchema,
	operation_id: stableIdSchema,
	integration_id: stableIdSchema,
	target_id: stableIdSchema,
	payload_json: z.string(),
	payload_digest: generationSchema,
	authority_ref: z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/),
	authority_generation: generationSchema,
	policy_generation: generationSchema,
	expires_at: z.int().positive(),
	max_attempts: z.int().min(1).max(3),
	status: outboxStatusSchema,
	attempts: z.int().min(0).max(3),
	fence: z.int().nonnegative(),
	owner_token: z.string().nullable(),
	cancel_requested: z.union([z.literal(0), z.literal(1)]),
})
export type OutboxEvent = z.infer<typeof outboxEventSchema>
export const effectPayloadSchema = jsonObjectSchema

export const custodyDdl: readonly string[] = [
	'CREATE TABLE IF NOT EXISTS data_invocation_custody (id TEXT PRIMARY KEY REFERENCES data_invocations(id), token_hash TEXT NOT NULL UNIQUE, authority_ref TEXT NOT NULL, snapshot_json TEXT NOT NULL, initial_permission_json TEXT NOT NULL)',
	`CREATE TABLE IF NOT EXISTS data_outbox_events (
		id TEXT PRIMARY KEY, dataset_id TEXT NOT NULL REFERENCES data_dataset_state(dataset_id), revision_id TEXT NOT NULL,
		action_id TEXT NOT NULL, actor_id TEXT NOT NULL, invocation_id TEXT NOT NULL REFERENCES data_invocations(id), operation_id TEXT NOT NULL REFERENCES data_receipts(operation_id),
		integration_id TEXT NOT NULL, target_id TEXT NOT NULL, payload_json TEXT NOT NULL, payload_digest TEXT NOT NULL,
		authority_ref TEXT NOT NULL, authority_generation TEXT NOT NULL, policy_generation TEXT NOT NULL,
		expires_at INTEGER NOT NULL, max_attempts INTEGER NOT NULL CHECK (max_attempts BETWEEN 1 AND 3),
		status TEXT NOT NULL CHECK (status IN ('pending', 'sending', 'sent', 'cancelled', 'unknown', 'failed')),
		attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3), fence INTEGER NOT NULL DEFAULT 0 CHECK (fence >= 0),
		owner_token TEXT, cancel_requested INTEGER NOT NULL DEFAULT 0 CHECK (cancel_requested IN (0, 1)))`,
	'CREATE INDEX IF NOT EXISTS data_outbox_invocation ON data_outbox_events (invocation_id, status)',
]
