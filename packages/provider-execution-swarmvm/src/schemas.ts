import { z } from 'zod'

const integer = z.number().int().safe()
const timestamp = z.iso.datetime({ offset: true })

export const containerSchema = z.object({
	id: z.string(),
	name: z.string(),
	number: integer,
	hostname: z.string(),
	status: z.string(),
	serviceId: z.string(),
	serviceName: z.string(),
	serviceHostname: z.string(),
	stackId: z.string(),
	stackName: z.string(),
	stackNumber: integer,
	instanceId: z.string(),
	instanceNumber: integer,
	ipv4: z.string(),
	ipv6: z.string(),
	appVersionId: z.string(),
	current: z.boolean(),
	lockState: z.enum(['', 'reserved', 'running', 'deleting', 'restoring', 'stopping', 'starting']),
	dirty: z.boolean(),
	created: timestamp.optional(),
	forkedFrom: z.string().optional(),
	lockSince: timestamp.optional(),
	leaseExpiresAt: timestamp.optional(),
	unreachableSince: timestamp.optional(),
	snapshots: integer.optional(),
})
export const acquiredContainerSchema = containerSchema.extend({ lease: z.string().min(1) })
export const poolSchema = z.object({ minimumContainerCount: integer, maximumContainerCount: integer })
export const acquireSchema = z.strictObject({
	start: z.boolean().optional(),
	clean: z.boolean().optional(),
	leaseTtlSeconds: integer.min(1).max(31622400),
})
export const execSchema = z.strictObject({
	command: z.array(z.string()).min(1).refine((command) => command[0] !== ''),
	env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string()).optional(),
	timeoutSeconds: integer.min(1).max(600),
})
export const terminalReasonSchema = z.enum(['preempted', 'command-timeout', 'command-start-failed', 'command-killed'])
export const streamLineSchema = z.discriminatedUnion('type', [
	z.object({ type: z.literal('stdout'), data: z.string() }),
	z.object({ type: z.literal('stderr'), data: z.string() }),
	z.object({ type: z.literal('note'), data: z.string() }),
	z.object({ type: z.literal('exit'), exitCode: integer, reason: z.string().optional() }),
	z.object({ type: z.literal('error'), error: z.string(), reason: z.string().optional() }),
])
export const refusalReasonSchema = z.enum([
	'invalid-request',
	'empty-command',
	'reserved-snapshot-name',
	'unknown-lease',
	'held-by-other',
	'container-busy',
	'command-running',
	'container-deleting',
	'containers-preparing',
	'all-reserved',
	'container-unreachable',
	'pool-capacity-exceeded',
	'container-not-found',
	'snapshot-not-found',
	'no-primary-snapshot',
	'pool-at-minimum',
	'container-not-ready',
	'container-not-running',
	'pool-fixed-size',
	'admin-token-required',
	'admin-token-invalid',
])
export const errorSchema = z.object({
	error: z.object({
		code: z.string(),
		message: z.string(),
		meta: z.array(z.object({
			code: z.string().optional(),
			error: z.string().optional(),
			metadata: z.object({ reason: z.array(z.string()).optional(), retryable: z.array(z.string()).optional() })
				.catchall(z.array(z.string())).optional(),
		})).nullable().optional(),
	}),
})

export type Container = z.infer<typeof containerSchema>
export type AcquiredContainer = z.infer<typeof acquiredContainerSchema>
export type AcquireRequest = z.infer<typeof acquireSchema>
export type ExecRequest = z.infer<typeof execSchema>
export type TerminalReason = z.infer<typeof terminalReasonSchema> | 'unknown'
export type RefusalReason = z.infer<typeof refusalReasonSchema> | 'unknown'
