import { ExecutionContractError } from '@fabrika/provider-contract'
import { z } from 'zod'

export const PROVIDER_ID = 'cloudflare-execution'
export const BASE_BUN_IMAGE = 'oven/bun@sha256:5acc90a93e91ff07bf72aa90a7c9f0fa189765aec90b47bdbf2152d2196383c0'
export const BASE_BUN_VERSION = '1.3.14'
export const digestSchema = z.string().regex(/^[a-f0-9]{64}$/)
export const uuidSchema = z.string().uuid().regex(/^[a-f0-9-]+$/)
const imageSchema = z.string().regex(/^[A-Za-z0-9./:_-]+@sha256:[a-f0-9]{64}$/)
export const targetSchema = z.object({ operatorPresetReference: uuidSchema }).strict()
export const handleSchema = z.object({ reference: uuidSchema }).strict()
export type CloudflareExecutionTarget = z.infer<typeof targetSchema>
export type CloudflareExecutionHandle = z.infer<typeof handleSchema>

export const recipeSchema = z.object({
	image: z.literal(BASE_BUN_IMAGE),
	command: z.literal('bun test src/app.test.ts && bun build src/server.ts --target=bun --outfile=/out/server.js'),
	network: z.literal('none'),
	uidContract: z.literal('non-root'),
	memory: z.literal('256m'),
	cpus: z.literal('1'),
	pids: z.literal(64),
	format: z.literal(1),
}).strict()

export const configSchema = z.object({
	installationId: uuidSchema,
	operatorPresetReference: uuidSchema,
	recipe: recipeSchema,
	recipeDigest: digestSchema,
	brokerImage: imageSchema,
	brokerSourceDigest: digestSchema,
	catalogDigest: digestSchema.optional(),
	bunVersion: z.literal(BASE_BUN_VERSION),
	resources: z.object({
		vcpu: z.literal(1),
		memoryMiB: z.literal(256),
		diskMB: z.number().int().min(1).max(2_000),
		maxInstances: z.number().int().min(1).max(100),
	}).strict(),
}).strict()
export type CloudflareExecutionConfig = z.infer<typeof configSchema>

export const attemptSchema = z.object({
	installationId: uuidSchema,
	operationId: uuidSchema,
	attemptId: uuidSchema,
	projectId: uuidSchema,
	revisionId: uuidSchema,
	revisionDigest: digestSchema,
	holder: z.string().min(1).max(200).refine((value) => !value.includes('\0')),
	fence: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
}).strict()

const sourcePaths = ['src/app.ts', 'src/server.ts', 'src/app.test.ts', '.fabrika/intent/brief.md']
export const checkSchema = z.object({
	kind: z.literal('check'),
	recipe: recipeSchema,
	recipeDigest: digestSchema,
	files: z.array(
		z.object({
			path: z.string().refine((value) => sourcePaths.includes(value)),
			content: z.string().refine((value) => {
				const bytes = new TextEncoder().encode(value)
				return !value.includes('\0') && bytes.length <= 256_000 && new TextDecoder('utf-8', { fatal: true }).decode(bytes) === value
			}),
		}).strict(),
	).length(4).refine((files) => new Set(files.map((file) => file.path)).size === 4),
	timeoutMs: z.number().int().min(1_000).max(300_000),
}).strict().refine((value) => new TextEncoder().encode(JSON.stringify(value)).byteLength <= 256_000)
export type CheckInput = z.infer<typeof checkSchema>

export const artifactSchema = z.object({
	digest: digestSchema,
	revisionDigest: digestSchema,
	recipeDigest: digestSchema,
	executionProvider: z.literal(PROVIDER_ID),
	format: z.literal('bun-server-js-v1'),
	bytes: z.number().int().min(1).max(1_000_000),
}).strict()
export const observationSchema = z.object({
	state: z.enum(['prepared', 'pending', 'running', 'succeeded', 'failed', 'stopped', 'unknown']),
	health: z.enum(['pending', 'healthy', 'unhealthy']).nullable(),
	artifact: artifactSchema.nullable(),
	failure: z.object({
		category: z.enum([
			'denied',
			'invalid-input',
			'ownership-mismatch',
			'incompatible',
			'capacity',
			'transport',
			'command-failed',
			'provider-refused',
			'cleanup-unconfirmed',
		]),
		resolution: z.enum(['none', 'inspect', 'operator']),
	}).strict().nullable(),
}).strict()
export const inventorySchema = z.object({ installationId: uuidSchema, after: uuidSchema.optional(), limit: z.number().int().min(1).max(100) })
	.strict()

export async function hash(value: string | Uint8Array): Promise<string> {
	const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : new Uint8Array(value)
	const digest = await crypto.subtle.digest('SHA-256', bytes)
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

export function parse<T>(schema: z.ZodType<T>, value: unknown): T {
	const result = schema.safeParse(value)
	if (!result.success) throw new ExecutionContractError('invalid-input')
	return result.data
}

export function recipeMatches(left: CheckInput['recipe'], right: CheckInput['recipe']): boolean {
	return Object.entries(left).every(([key, value]) => Object.entries(right).some(([otherKey, otherValue]) => key === otherKey && value === otherValue))
}

export async function inputDigest(input: CheckInput, approvedRecipeJson: string): Promise<string> {
	return hash(JSON.stringify({
		kind: input.kind,
		recipe: approvedRecipeJson,
		recipeDigest: input.recipeDigest,
		files: [...input.files].sort((left, right) => left.path.localeCompare(right.path)),
		timeoutMs: input.timeoutMs,
	}))
}
