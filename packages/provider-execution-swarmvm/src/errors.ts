import { z } from 'zod'
import { type RefusalReason, refusalReasonSchema } from './schemas'

export type SwarmErrorCategory =
	| 'invalid-input'
	| 'transport'
	| 'deadline'
	| 'aborted'
	| 'redirect'
	| 'protocol'
	| 'body-limit'
	| 'unauthorized'
	| 'container-action'
	| 'upstream'

const swarmCategorySchema = z.enum([
	'invalid-input',
	'transport',
	'deadline',
	'aborted',
	'redirect',
	'protocol',
	'body-limit',
	'unauthorized',
	'container-action',
	'upstream',
])
const custodyCategorySchema = z.enum([
	'invalid-input',
	'binding-mismatch',
	'input-mismatch',
	'not-found',
	'admission-denied',
	'owner-mismatch',
	'corrupt-record',
	'storage-fault',
])

/** Private structured diagnostics: no upstream text, credential, URL, or exception cause. */
export class SwarmError extends Error {
	constructor(
		readonly category: SwarmErrorCategory,
		readonly status: number | null = null,
		readonly reasons: readonly RefusalReason[] | null = null,
		readonly retryable: readonly boolean[] | null = null,
	) {
		super('Swarm request did not complete successfully')
		this.name = 'SwarmError'
	}
}

export class CustodyError extends Error {
	readonly outcome: 'unknown' | null
	constructor(
		readonly category: z.infer<typeof custodyCategorySchema>,
	) {
		super('Swarm custody rejected the operation')
		this.name = 'CustodyError'
		this.outcome = category === 'storage-fault' ? 'unknown' : null
	}
}

export function normalizeCustodyError(error: unknown, fallback: CustodyError['category'] = 'storage-fault'): CustodyError {
	try {
		if (error instanceof CustodyError) {
			const value: unknown = error.category
			if (typeof value === 'string' && value.length <= 32) {
				const category = custodyCategorySchema.safeParse(value)
				if (category.success) return new CustodyError(category.data)
			}
		}
	} catch {}
	return new CustodyError(fallback)
}

export function normalizeSwarmError(error: unknown): SwarmError {
	try {
		if (!(error instanceof SwarmError)) return new SwarmError('transport')
		const value: unknown = error.category
		if (typeof value !== 'string' || value.length > 32) return new SwarmError('transport')
		const category = swarmCategorySchema.safeParse(value)
		if (!category.success) return new SwarmError('transport')
		const status: unknown = error.status
		if (status !== null && (typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599)) return new SwarmError('transport')
		const rawReasons: unknown = error.reasons
		const rawRetryable: unknown = error.retryable
		if (rawReasons !== null && (!Array.isArray(rawReasons) || rawReasons.length > 32)) return new SwarmError('transport')
		if (rawRetryable !== null && (!Array.isArray(rawRetryable) || rawRetryable.length > 32)) return new SwarmError('transport')
		const reasons: RefusalReason[] = []
		if (Array.isArray(rawReasons)) {
			for (let index = 0; index < 32 && index < rawReasons.length; index++) {
				const reason: unknown = rawReasons[index]
				if (typeof reason !== 'string' || reason.length > 64) continue
				const known = refusalReasonSchema.safeParse(reason)
				if (known.success) reasons.push(known.data)
			}
		}
		const retryable: boolean[] = []
		if (Array.isArray(rawRetryable)) {
			for (let index = 0; index < 32 && index < rawRetryable.length; index++) {
				const flag: unknown = rawRetryable[index]
				if (typeof flag !== 'boolean') return new SwarmError('transport')
				retryable.push(flag)
			}
		}
		return new SwarmError(category.data, status, reasons.length === 0 ? null : reasons, retryable.length === 0 ? null : retryable)
	} catch {
		return new SwarmError('transport')
	}
}
