import { z } from 'zod'

export const idSchema = z.string().uuid()
export const sourcePathSchema = z.enum(['src/app.ts', 'src/server.ts', 'src/app.test.ts', '.fabrika/intent/brief.md'])
export const fileSchema = z.object({ path: sourcePathSchema, content: z.string().max(32_000) }).strict()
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
})
export const revisionSchema = z.object({
	id: idSchema,
	projectId: idSchema,
	parentId: idSchema.nullable(),
	createdBy: z.string(),
	createdAt: z.string(),
	files: z.array(fileSchema),
	plan: planSchema,
	digest: z.string().regex(/^[a-f0-9]{64}$/),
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
