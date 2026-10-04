import { type DataAuthoritySnapshot, parseDataAuthoritySnapshot } from '@fabrika/auth-core'
import {
	actionSchema,
	DATA_LIMITS,
	type DataRequest,
	dataRequestSchema,
	type DataResult,
	dataResultSchema,
	entityAccessSchema,
	jsonObjectSchema,
	jsonValueSchema,
	stableIdSchema,
} from '@fabrika/data-contract'
import { z } from 'zod'
import { DataKernelError, fail } from './sql-seam.js'

export const generationSchema = z.string().regex(/^[0-9a-f]{64}$/)
export const scopeSchema = z.strictObject({ type: z.string().min(1).max(200), value: z.string().min(1).max(200) })
export const bindingSchema = z.strictObject({
	projectId: stableIdSchema,
	appId: z.string().min(1).max(200),
	environment: z.string().min(1).max(200),
	datasetId: stableIdSchema,
	revisionId: stableIdSchema,
	generation: generationSchema,
	executionFence: z.int().positive(),
	constraintsDigest: generationSchema,
	scope: scopeSchema.optional(),
})
export type DataBinding = z.infer<typeof bindingSchema>

export const operatorPolicySchema = z.strictObject({
	entityAccess: z.array(entityAccessSchema).max(DATA_LIMITS.maxEntities),
	owner: z.enum(['actor', 'any']),
	scopes: z.array(scopeSchema).max(64).nullable(),
	integrationIds: z.array(stableIdSchema).max(64).optional(),
})

export const invocationSnapshotSchema = z.strictObject({
	binding: bindingSchema,
	action: actionSchema,
	input: jsonObjectSchema,
	readOnly: z.boolean(),
	authority: z.unknown().transform((value, context): DataAuthoritySnapshot => {
		const parsed = parseDataAuthoritySnapshot(value)
		if (parsed !== null && parsed.provenance.kind !== 'legacy' && parsed.provenance.kind !== 'capability') return parsed
		context.addIssue({ code: 'custom', message: 'Invalid authority' })
		return z.NEVER
	}),
})
export type InvocationSnapshot = z.infer<typeof invocationSnapshotSchema>

export function boundedJson(value: unknown, maximum: number): string {
	try {
		const json = jsonValueSchema.safeParse(value)
		if (!json.success) return fail('invalid_input')
		const encoded = JSON.stringify(json.data)
		if (new TextEncoder().encode(encoded).byteLength > maximum) return fail('too_large')
		return encoded
	} catch (error) {
		if (error instanceof DataKernelError) throw error
		return fail('invalid_input')
	}
}

export function parseDataRequest(value: unknown): DataRequest {
	try {
		const encoded = boundedJson(value, DATA_LIMITS.maxRequestBytes)
		const decoded: unknown = JSON.parse(encoded)
		const parsed = dataRequestSchema.safeParse(decoded)
		return parsed.success ? parsed.data : fail('invalid_input')
	} catch (error) {
		if (error instanceof DataKernelError) throw error
		return fail('invalid_input')
	}
}

export function parseDataResult(value: unknown): DataResult {
	try {
		const encoded = boundedJson(value, DATA_LIMITS.maxResponseBytes)
		const decoded: unknown = JSON.parse(encoded)
		const parsed = dataResultSchema.safeParse(decoded)
		return parsed.success ? parsed.data : fail('unavailable')
	} catch (error) {
		if (error instanceof DataKernelError && error.code === 'too_large') throw error
		return fail('unavailable')
	}
}

export async function capabilityHash(capability: string): Promise<string> {
	const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(capability))
	return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('')
}

export function createCapability(randomBytes: (length: number) => Uint8Array = length => crypto.getRandomValues(new Uint8Array(length))): string {
	const bytes = randomBytes(32)
	if (!(bytes instanceof Uint8Array) || bytes.byteLength !== 32) return fail('unavailable')
	return btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join('')).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}
