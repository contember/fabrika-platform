import { z } from 'zod'
import { fileSchema, idSchema, planSchema, sourcePathSchema } from '../model'

export const idempotencyKeySchema = z.string().min(1).max(200).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/)
export const bindingIdSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/)
export const environmentNameSchema = z.string().min(1).max(31).regex(/^[a-z0-9][a-z0-9-]*$/)
const editableFileInputSchema = fileSchema.refine(
	(file) => !file.content.includes('\u0000') && new TextEncoder().encode(file.content).byteLength <= 32_000,
	'Editable source must be bounded UTF-8 text without NUL bytes',
)

export const listProjectsInputSchema = z.object({
	after: idSchema.optional(),
	limit: z.number().int().min(1).max(100).default(25),
}).strict()

export const feedbackPageQuerySchema = z.object({
	feedbackAfter: idSchema.optional(),
	feedbackLimit: z.coerce.number().int().min(1).max(100).default(50),
}).strict()

export const createProjectInputSchema = z.object({
	bindingId: bindingIdSchema,
	name: z.string().trim().min(1).max(100),
	brief: z.string().trim().min(1).max(4_000),
	plan: planSchema,
	idempotencyKey: idempotencyKeySchema,
}).strict()

export const projectInputSchema = z.object({ projectId: idSchema }).strict()
export const readFilesInputSchema = z.object({
	projectId: idSchema,
	revisionId: idSchema,
	paths: z.array(sourcePathSchema).min(1).max(4).refine((paths) => new Set(paths).size === paths.length, 'Duplicate source path'),
}).strict()

export const applyChangesInputSchema = z.object({
	projectId: idSchema,
	baseRevision: idSchema,
	changes: z.array(editableFileInputSchema).min(1).max(4).refine(
		(files) => new Set(files.map((file) => file.path)).size === files.length,
		'Duplicate source path',
	),
	plan: planSchema,
}).strict()

export const revisionOperationInputSchema = z.object({
	projectId: idSchema,
	revisionId: idSchema,
	idempotencyKey: idempotencyKeySchema,
}).strict()
export const jobInputSchema = z.object({ projectId: idSchema, jobId: idSchema }).strict()
export const operationInputSchema = z.object({ projectId: idSchema, operationId: idSchema }).strict()
export const createPullRequestInputSchema = revisionOperationInputSchema.extend({
	title: z.string().trim().min(1).max(256),
	body: z.string().max(4_000),
}).strict()
export const mergePullRequestInputSchema = z.object({
	projectId: idSchema,
	publicationId: idSchema,
	idempotencyKey: idempotencyKeySchema,
}).strict()
export const deployEnvironmentInputSchema = mergePullRequestInputSchema.extend({ env: environmentNameSchema }).strict()

export const feedbackInputSchema = z.object({
	projectId: idSchema,
	revisionId: idSchema,
	decision: z.enum(['approve', 'changes_requested']),
	note: z.string().max(4_000),
}).strict()

export const deliveryApprovalInputSchema = z.object({
	decisionId: bindingIdSchema,
	outcome: z.enum(['approved', 'rejected']),
}).strict()
