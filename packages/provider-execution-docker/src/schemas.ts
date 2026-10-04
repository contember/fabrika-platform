import { ExecutionContractError } from '@fabrika/provider-contract'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { z } from 'zod'

export const PROVIDER_ID = 'docker-execution'
export const digestSchema = z.string().regex(/^[a-f0-9]{64}$/)
const uuidSchema = z.string().uuid().regex(/^[a-f0-9-]+$/)
const absolutePathSchema = z.string().regex(/^\/[A-Za-z0-9_./-]+$/).refine((path) => resolve(path) === path && path !== '/')

export const dockerExecutionTargetSchema = z.object({ operatorPresetReference: uuidSchema }).strict()
export type DockerExecutionTarget = z.infer<typeof dockerExecutionTargetSchema>
export const dockerExecutionHandleSchema = z.object({ reference: uuidSchema }).strict()
export type DockerExecutionHandle = z.infer<typeof dockerExecutionHandleSchema>

export const offlineRecipeSchema = z.object({
	image: z.string().regex(/^[a-zA-Z0-9./:_-]+@sha256:[a-f0-9]{64}$/),
	command: z.string().min(1).max(4_000).refine((value) => !value.includes('\0')),
	network: z.literal('none'),
	uidContract: z.literal('non-root'),
	memory: z.string().regex(/^[1-9][0-9]{0,5}[mk]$/),
	cpus: z.string().regex(/^(?:[1-9][0-9]?|0\.[1-9][0-9]?)$/),
	pids: z.number().int().min(1).max(1024),
	format: z.literal(1),
}).strict()

export const dockerExecutionConfigSchema = z.object({
	installationId: uuidSchema,
	operatorPresetReference: uuidSchema,
	dataRoot: absolutePathSchema,
	hostDataRoot: absolutePathSchema,
	dockerHost: z.string().regex(/^unix:\/\/\/[A-Za-z0-9_./-]+$/),
	uid: z.number().int().min(1).max(2_147_483_647),
	gid: z.number().int().min(1).max(2_147_483_647),
	recipe: offlineRecipeSchema,
	recipeDigest: digestSchema,
	path: z.string().min(1).refine((value) => !value.includes('\0')).default('/usr/bin:/bin'),
	home: absolutePathSchema.default('/var/empty'),
}).strict()
export type DockerExecutionConfig = z.infer<typeof dockerExecutionConfigSchema>
export type DockerExecutionConfigInput = z.input<typeof dockerExecutionConfigSchema>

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
export const checkInputSchema = z.object({
	kind: z.literal('check'),
	recipe: offlineRecipeSchema,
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
}).strict()
export type CheckInput = z.infer<typeof checkInputSchema>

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

export function hash(value: string | Uint8Array): string {
	return createHash('sha256').update(value).digest('hex')
}

export function parse<T>(schema: z.ZodType<T>, value: unknown): T {
	const result = schema.safeParse(value)
	if (!result.success) throw new ExecutionContractError('invalid-input')
	return result.data
}

export function recipeMatches(left: z.infer<typeof offlineRecipeSchema>, right: z.infer<typeof offlineRecipeSchema>): boolean {
	return Object.entries(left).every(([key, value]) => Object.entries(right).some(([otherKey, otherValue]) => key === otherKey && value === otherValue))
}
