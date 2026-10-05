import type { ProviderEnvelope } from '@fabrika/provider-contract'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { BoundCreation, BuilderBinding } from '../bindings'
import { BuilderError, canonicalDefinitionJson, idSchema, planSchema, type Revision, revisionSchema, type SourceFile } from '../model'

export const digestSchema = z.string().regex(/^[a-f0-9]{64}$/)
export const environmentSchema = z.enum(['preview', 'staging'])
export const operationStatusSchema = z.enum(['queued', 'running', 'passed', 'failed', 'cancelled'])
export const operationSchema = z.object({
	id: idSchema,
	projectId: idSchema,
	revisionId: idSchema,
	kind: z.enum(['check', 'preview', 'staging']),
	actor: z.string().min(1).max(200),
	createdAt: z.string().datetime(),
	status: operationStatusSchema,
	attempts: z.number().int().nonnegative(),
	fence: z.number().int().nonnegative(),
	cancelRequested: z.boolean(),
	artifactId: idSchema.nullable(),
	finishedAt: z.string().datetime().nullable(),
	message: z.string().max(500),
}).strict()
export const artifactSchema = z.object({
	id: idSchema,
	operationId: idSchema,
	revisionId: idSchema,
	revisionDigest: digestSchema,
	recipeDigest: digestSchema,
	digest: digestSchema,
	bytes: z.number().int().min(1).max(1_000_000),
	key: z.string().regex(/^builder\/artifacts\/[a-f0-9-]+\/[a-f0-9]{64}$/),
	createdAt: z.string().datetime(),
	executionProvider: z.string().min(1).max(100).optional(),
	format: z.literal('bun-server-js-v1').optional(),
}).strict().refine(
	(artifact) => (artifact.executionProvider === undefined) === (artifact.format === undefined),
	'Artifact provider binding is incomplete',
)
export const candidateSchema = z.object({
	id: idSchema,
	operationId: idSchema,
	projectId: idSchema,
	revisionId: idSchema,
	jobId: idSchema,
	artifactId: idSchema,
	kind: environmentSchema,
	container: z.string().regex(/^fabrika-builder-[a-f0-9-]+-\d+$/),
	fence: z.number().int().positive(),
	expectedVersion: z.number().int().nonnegative(),
	createdAt: z.string().datetime(),
}).strict()
export const attemptSchema = z.object({
	operationId: idSchema,
	fence: z.number().int().positive(),
	holder: idSchema,
	container: z.string().regex(/^fabrika-builder-[a-f0-9-]+-\d+$/),
	stopped: z.boolean(),
}).strict()
export const queueMessageSchema = z.object({ operationId: idSchema }).strict()
export type QueueMessage = z.infer<typeof queueMessageSchema>
export type Operation = z.infer<typeof operationSchema>
export type Artifact = z.infer<typeof artifactSchema>
export type Candidate = z.infer<typeof candidateSchema>
export type Attempt = z.infer<typeof attemptSchema>
export interface OperationClaim {
	operationId: string
	fence: number
	holder: string
	operation: Operation
}
export interface Claim extends Attempt, OperationClaim {}

export const providerEnvelopeSchema = z.object({
	provider: z.string().min(1).max(100),
	version: z.number().int().positive(),
	payload: z.json(),
}).strict()
export const executionHandleSchema = providerEnvelopeSchema.extend({
	version: z.literal(1),
	payload: z.object({ reference: idSchema }).strict(),
}).strict()
export function parseProviderEnvelope(value: unknown): ProviderEnvelope {
	return providerEnvelopeSchema.parse(value)
}
export const executionAttemptSchema = z.object({
	installationId: z.string().min(1).max(100),
	operationId: idSchema,
	attemptId: idSchema,
	projectId: idSchema,
	revisionId: idSchema,
	revisionDigest: digestSchema,
	holder: idSchema,
	fence: z.number().int().positive(),
}).strict()
export const executionAttemptRecordSchema = executionAttemptSchema.extend({
	target: providerEnvelopeSchema,
	handle: executionHandleSchema.nullable(),
	stopped: z.boolean(),
	artifactId: idSchema.nullable(),
	artifactContent: z.string().max(1_333_336).nullable(),
	checkFailed: z.boolean(),
}).strict().refine(
	(attempt) => (attempt.artifactId === null) === (attempt.artifactContent === null) && !(attempt.checkFailed && attempt.artifactId !== null),
	'Execution capture invariant mismatch',
)
export type ExecutionAttemptRecord = z.infer<typeof executionAttemptRecordSchema>
export function executionIdentity(attempt: ExecutionAttemptRecord): z.infer<typeof executionAttemptSchema> {
	return executionAttemptSchema.parse({
		installationId: attempt.installationId,
		operationId: attempt.operationId,
		attemptId: attempt.attemptId,
		projectId: attempt.projectId,
		revisionId: attempt.revisionId,
		revisionDigest: attempt.revisionDigest,
		holder: attempt.holder,
		fence: attempt.fence,
	})
}
export interface ExecutionClaim extends OperationClaim {
	attempt: ExecutionAttemptRecord
}
export interface Selection {
	version: number
	candidate: Candidate | null
}
export interface Page<T> {
	items: T[]
	next: string | null
}
export const policyEvidenceSchema = z.object({
	id: idSchema,
	operationId: idSchema,
	fence: z.number().int().positive(),
	policyId: z.string().min(1).max(100),
	currentRevision: idSchema,
	reviewId: idSchema.nullable(),
	allowed: z.boolean(),
	evaluatedAt: z.string().datetime(),
}).strict()
export type PolicyEvidence = z.infer<typeof policyEvidenceSchema>

export const CHECK_RECIPE = {
	image: 'oven/bun@sha256:5acc90a93e91ff07bf72aa90a7c9f0fa189765aec90b47bdbf2152d2196383c0',
	command: 'bun test src/app.test.ts && bun build src/server.ts --target=bun --outfile=/out/server.js',
	network: 'none',
	uidContract: 'non-root',
	memory: '256m',
	cpus: '1',
	pids: 64,
	format: 1,
}
export const RECIPE_DIGEST = sha256(JSON.stringify(CHECK_RECIPE))

export function sha256(value: string | Uint8Array): string {
	return createHash('sha256').update(value).digest('hex')
}

export function revisionDigest(files: SourceFile[], plan: unknown, definition?: unknown): string {
	const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path))
	return sha256(JSON.stringify({
		files: sorted,
		plan: planSchema.parse(plan),
		...(definition === undefined ? {} : { definition: canonicalDefinitionJson(definition) }),
	}))
}

export function creationInputDigest(input: BoundCreation, binding: BuilderBinding, files: SourceFile[]): string {
	return sha256(JSON.stringify({
		input: { ...input, definition: canonicalDefinitionJson(input.definition) },
		binding,
		files: [...files].sort((a, b) => a.path.localeCompare(b.path)),
	}))
}

export function validateRevision(value: unknown): Revision {
	const revision = revisionSchema.parse(value)
	if (new Set(revision.files.map((file) => file.path)).size !== revision.files.length) throw new BuilderError('Duplicate source path', 400)
	if (revision.definition && revision.files.length !== 4) throw new BuilderError('A model revision requires all four source files', 400)
	if (revision.digest !== revisionDigest(revision.files, revision.plan, revision.definition)) throw new BuilderError('Revision digest mismatch', 400)
	return revision
}

export function operationInputHash(input: { projectId: string; revisionId: string; kind: Operation['kind']; actor: string }): string {
	return sha256(JSON.stringify({ projectId: input.projectId, revisionId: input.revisionId, kind: input.kind, actor: input.actor }))
}
