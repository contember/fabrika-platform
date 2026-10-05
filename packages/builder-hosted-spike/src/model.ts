import { dataDefinitionSchema } from '@fabrika/data-contract'
import { canonicalJson, validateDataDefinition } from '@fabrika/data-core'
import { z } from 'zod'

export const idSchema = z.string().uuid()
export const sourcePathSchema = z.enum(['src/app.ts', 'src/server.ts', 'src/app.test.ts', '.fabrika/intent/brief.md'])
const storedLegacyFileSchema = z.object({ path: sourcePathSchema, content: z.string().max(32_000) }).strict()
export const fileSchema = storedLegacyFileSchema.extend({
	content: z.string().max(32_000).refine(
		(value) => !value.includes('\u0000') && new TextEncoder().encode(value).byteLength <= 32_000,
		'Source must be bounded UTF-8 text without NUL bytes',
	),
}).strict()
export const definitionSchema = dataDefinitionSchema.superRefine((definition, context) => {
	if (new TextEncoder().encode(JSON.stringify(definition)).byteLength > 64_000) {
		context.addIssue({ code: 'custom', message: 'Data definition exceeds the revision budget' })
	}
	try {
		validateDataDefinition(definition)
	} catch {
		context.addIssue({ code: 'custom', message: 'Invalid data definition references or policy' })
	}
})
export function canonicalDefinitionJson(value: unknown): string {
	return canonicalJson(definitionSchema.parse(value))
}
export const planSchema = z.object({
	summary: z.string().trim().min(1).max(2_000),
	decisions: z.array(z.string().trim().min(1).max(500)).max(10),
	acceptance: z.array(z.string().trim().min(1).max(500)).min(1).max(10),
}).strict()
export const projectSchema = z.object({
	id: idSchema,
	name: z.string().min(1).max(100),
	brief: z.string().min(1).max(4_000),
	createdBy: z.string(),
	createdAt: z.string(),
	currentRevision: idSchema,
	bindingId: idSchema.optional(),
	organizationId: z.string().min(1).max(200).optional(),
}).refine((project) => (project.bindingId === undefined) === (project.organizationId === undefined), 'Project binding metadata is incomplete')
export const newRevisionSchema = z.object({
	id: idSchema,
	projectId: idSchema,
	parentId: idSchema.nullable(),
	createdBy: z.string(),
	createdAt: z.string(),
	files: z.array(fileSchema),
	plan: planSchema,
	definition: definitionSchema.optional(),
	digest: z.string().regex(/^[a-f0-9]{64}$/),
})
// Historical definition-free records used a character limit and allowed NUL bytes.
export const storedLegacyRevisionSchema = newRevisionSchema.extend({
	files: z.array(storedLegacyFileSchema),
	definition: z.undefined().optional(),
})
export const revisionSchema = storedLegacyRevisionSchema.extend({ definition: definitionSchema.optional() }).superRefine((revision, context) => {
	if (revision.definition === undefined) return
	for (const [index, file] of revision.files.entries()) {
		const parsed = fileSchema.safeParse(file)
		if (!parsed.success) {
			for (const issue of parsed.error.issues) context.addIssue({ ...issue, path: ['files', index, ...issue.path] })
		}
	}
})
export const jobSchema = z.object({
	id: idSchema,
	projectId: idSchema,
	revisionId: idSchema,
	status: z.enum(['queued', 'running', 'passed', 'failed', 'interrupted', 'cancelled']),
	log: z.string(),
	createdAt: z.string(),
	finishedAt: z.string().nullable(),
	artifact: z.string().nullable(),
})
export const reviewSchema = z.object({
	id: idSchema,
	projectId: idSchema,
	revisionId: idSchema,
	decision: z.enum(['approve', 'changes_requested']),
	note: z.string().max(4_000),
	reviewerId: z.string(),
	reviewerLabel: z.string(),
	createdAt: z.string(),
})
export const runtimeSchema = z.object({
	projectId: idSchema,
	kind: z.enum(['preview', 'staging']),
	revisionId: idSchema,
	jobId: idSchema,
	container: z.string(),
	createdAt: z.string(),
})

export type SourceFile = z.infer<typeof fileSchema>
export type SourcePath = z.infer<typeof sourcePathSchema>
export type Plan = z.infer<typeof planSchema>
export type Project = z.infer<typeof projectSchema>
export type Revision = z.infer<typeof revisionSchema>
export type Job = z.infer<typeof jobSchema>
export type Review = z.infer<typeof reviewSchema>
export type Runtime = z.infer<typeof runtimeSchema>

export class BuilderError extends Error {
	constructor(message: string, readonly status: number = 409) {
		super(message)
	}
}
