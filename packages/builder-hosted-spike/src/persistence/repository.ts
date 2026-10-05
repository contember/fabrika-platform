import { uuidv7 } from '@fabrika/auth-core'
import type { DataDefinition } from '@fabrika/data-contract'
import type { BlobStore, JobQueue, SqlDatabase, SqlStatement } from '@fabrika/platform'
import type { ExecutionHandle, ProviderEnvelope } from '@fabrika/provider-contract'
import { z } from 'zod'
import {
	type BoundCreation,
	boundCreationSchema,
	type BuilderBinding,
	builderBindingSchema,
	type ProjectBinding,
	projectBindingSchema,
} from '../bindings'
import {
	BuilderError,
	canonicalDefinitionJson,
	definitionSchema,
	fileSchema,
	idSchema,
	type Job,
	newRevisionSchema,
	type Plan,
	type Project,
	projectSchema,
	type Review,
	reviewSchema,
	type Revision,
	type Runtime,
	type SourceFile,
} from '../model'
import { starterFiles } from '../template'
import {
	type Artifact,
	artifactSchema,
	type Attempt,
	attemptSchema,
	type Candidate,
	candidateSchema,
	type Claim,
	creationInputDigest,
	type ExecutionAttemptRecord,
	executionAttemptRecordSchema,
	executionAttemptSchema,
	type ExecutionClaim,
	executionHandleSchema,
	executionIdentity,
	type Operation,
	type OperationClaim,
	operationInputHash,
	operationSchema,
	type Page,
	type PolicyEvidence,
	policyEvidenceSchema,
	providerEnvelopeSchema,
	type QueueMessage,
	RECIPE_DIGEST,
	revisionDigest,
	type Selection,
	sha256,
	validateRevision,
} from './contracts'

export interface BuilderLimits {
	maxProjects: number
	maxActiveOperations: number
	maxSourceBytes: number
	maxArtifactBytes: number
	maxAttempts: number
	maxOperations: number
	maxReviews: number
}
export const defaultBuilderLimits: BuilderLimits = {
	maxProjects: 100,
	maxActiveOperations: 20,
	maxSourceBytes: 100_000_000,
	maxArtifactBytes: 1_000_000_000,
	maxAttempts: 3,
	maxOperations: 100_000,
	maxReviews: 100_000,
}
const documentRowSchema = z.object({ document: z.string() })
const operationRowSchema = z.object({
	id: z.string(),
	project_id: z.string(),
	revision_id: z.string(),
	kind: z.string(),
	actor: z.string(),
	created_at: z.string(),
	status: z.string(),
	attempts: z.number(),
	fence: z.number(),
	cancel_requested: z.number(),
	artifact_id: z.string().nullable(),
	finished_at: z.string().nullable(),
	message: z.string(),
})
const pageSchema = z.object({ after: z.string().default(''), limit: z.number().int().min(1).max(100).default(50) })

function document(value: unknown): unknown {
	return JSON.parse(documentRowSchema.parse(value).document)
}
export function readOperation(value: unknown): Operation {
	const row = operationRowSchema.parse(value)
	return operationSchema.parse({
		id: row.id,
		projectId: row.project_id,
		revisionId: row.revision_id,
		kind: row.kind,
		actor: row.actor,
		createdAt: row.created_at,
		status: row.status,
		attempts: row.attempts,
		fence: row.fence,
		cancelRequested: row.cancel_requested === 1,
		artifactId: row.artifact_id,
		finishedAt: row.finished_at,
		message: row.message,
	})
}

export class SqlBuilderStore {
	readonly limits: BuilderLimits
	constructor(readonly db: SqlDatabase, limits: Partial<BuilderLimits> = {}, readonly now: () => number = Date.now) {
		this.limits = z.object({
			maxProjects: z.number().int().positive(),
			maxActiveOperations: z.number().int().positive(),
			maxSourceBytes: z.number().int().positive().max(2_000_000_000),
			maxArtifactBytes: z.number().int().positive().max(2_000_000_000),
			maxAttempts: z.number().int().min(1).max(10),
			maxOperations: z.number().int().positive(),
			maxReviews: z.number().int().positive(),
		}).parse({ ...defaultBuilderLimits, ...limits })
	}

	private statement(sql: string, ...values: unknown[]): SqlStatement {
		return this.db.prepare(sql).bind(...values)
	}
	private guard(predicate: string, ...values: unknown[]): SqlStatement[] {
		const id = uuidv7()
		return [
			this.statement(`INSERT INTO builder_guards (id, ok) SELECT ?, CASE WHEN ${predicate} THEN 1 ELSE 0 END`, id, ...values),
			this.statement('DELETE FROM builder_guards WHERE id = ?', id),
		]
	}
	private async atomic(statements: SqlStatement[], message: string): Promise<void> {
		try {
			await this.db.batch(statements)
		} catch {
			throw new BuilderError(message)
		}
	}
	private async one(table: 'projects' | 'revisions' | 'reviews' | 'candidates' | 'artifacts', id: string): Promise<unknown> {
		const row = await this.statement(`SELECT document FROM builder_${table} WHERE id = ?`, id).first<unknown>()
		if (!row) throw new BuilderError(`${table} not found`, 404)
		return document(row)
	}
	async project(id: string): Promise<Project> {
		return projectSchema.parse(await this.one('projects', id))
	}
	async binding(projectId: string): Promise<ProjectBinding | null> {
		const project = await this.project(projectId)
		const value = await this.statement('SELECT * FROM builder_project_bindings WHERE project_id = ?', projectId).first<unknown>()
		if (!value) {
			if (project.bindingId !== undefined) throw new BuilderError('Project binding metadata missing', 503)
			return null
		}
		const row = z.object({
			project_id: z.string(),
			binding_id: z.string(),
			organization_id: z.string(),
			created_by: z.string(),
			app_id: z.string(),
			environment: z.string(),
			document: z.string(),
		}).parse(value)
		const metadata = projectBindingSchema.parse(JSON.parse(row.document))
		if (
			metadata.projectId !== project.id || metadata.projectId !== row.project_id || metadata.createdBy !== project.createdBy
			|| metadata.createdBy !== row.created_by || metadata.binding.id !== project.bindingId || metadata.binding.id !== row.binding_id
			|| metadata.binding.organizationId !== project.organizationId || metadata.binding.organizationId !== row.organization_id
			|| metadata.binding.application.appId !== row.app_id || metadata.binding.application.environment !== row.environment
		) throw new BuilderError('Project binding metadata mismatch', 503)
		return metadata
	}
	async revision(id: string): Promise<Revision> {
		const revision = validateRevision(await this.one('revisions', id))
		const project = await this.project(revision.projectId)
		if (project.bindingId !== undefined && !revision.definition) throw new BuilderError('Bound revision data definition missing', 503)
		return revision
	}
	async operation(id: string): Promise<Operation> {
		const row = await this.statement('SELECT * FROM builder_operations WHERE id = ?', id).first<unknown>()
		if (!row) throw new BuilderError('Operation not found', 404)
		return readOperation(row)
	}
	async artifact(id: string): Promise<Artifact> {
		return artifactSchema.parse(await this.one('artifacts', id))
	}
	async candidate(id: string): Promise<Candidate> {
		return candidateSchema.parse(await this.one('candidates', id))
	}

	async projects(options: { after?: string; limit?: number } = {}): Promise<Page<Project>> {
		const { after, limit } = pageSchema.parse(options)
		const { results } = await this.statement('SELECT document FROM builder_projects WHERE id > ? ORDER BY id LIMIT ?', after, limit + 1).all<unknown>()
		const items = results.slice(0, limit).map((row) => projectSchema.parse(document(row)))
		return { items, next: results.length > limit ? items.at(-1)?.id ?? null : null }
	}
	async operations(projectId: string, options: { after?: string; limit?: number } = {}): Promise<Page<Operation>> {
		const { after, limit } = pageSchema.parse(options)
		const { results } = await this.statement(
			'SELECT * FROM builder_operations WHERE project_id = ? AND id > ? ORDER BY id LIMIT ?',
			projectId,
			after,
			limit + 1,
		).all<unknown>()
		const items = results.slice(0, limit).map(readOperation)
		return { items, next: results.length > limit ? items.at(-1)?.id ?? null : null }
	}
	async reviews(projectId: string, options: { after?: string; limit?: number } = {}): Promise<Page<Review>> {
		const { after, limit } = pageSchema.parse(options)
		const { results } = await this.statement(
			'SELECT document FROM builder_reviews WHERE project_id = ? AND id > ? ORDER BY id LIMIT ?',
			projectId,
			after,
			limit + 1,
		).all<unknown>()
		const items = results.slice(0, limit).map((row) => reviewSchema.parse(document(row)))
		return { items, next: results.length > limit ? items.at(-1)?.id ?? null : null }
	}
	async latestReview(projectId: string, revisionId: string): Promise<Review | null> {
		const row = await this.statement(
			'SELECT document FROM builder_reviews WHERE project_id = ? AND revision_id = ? ORDER BY id DESC LIMIT 1',
			projectId,
			revisionId,
		).first<unknown>()
		return row ? reviewSchema.parse(document(row)) : null
	}

	async createProject(name: string, brief: string, plan: Plan, actor: string): Promise<Project> {
		const projectId = uuidv7()
		const revision = this.newRevision(projectId, null, starterFiles(brief), plan, actor)
		const project = projectSchema.parse({ id: projectId, name, brief, createdBy: actor, createdAt: revision.createdAt, currentRevision: revision.id })
		const bytes = Buffer.byteLength(JSON.stringify(revision))
		const token = uuidv7()
		await this.atomic([
			this.statement(
				'UPDATE builder_quota SET projects = projects + 1, source_bytes = source_bytes + ?, mutation_token = ? WHERE id = 1 AND projects < ? AND source_bytes + ? <= ?',
				bytes,
				token,
				this.limits.maxProjects,
				bytes,
				this.limits.maxSourceBytes,
			),
			...this.guard('EXISTS (SELECT 1 FROM builder_quota WHERE mutation_token = ?)', token),
			this.statement('INSERT INTO builder_projects (id, current_revision, document) VALUES (?, ?, ?)', project.id, revision.id, JSON.stringify(project)),
			this.statement('INSERT INTO builder_revisions (id, project_id, document) VALUES (?, ?, ?)', revision.id, project.id, JSON.stringify(revision)),
			...['preview', 'staging'].map((kind) => this.statement('INSERT INTO builder_selections VALUES (?, ?, 0, NULL)', project.id, kind)),
		], 'Project or source quota exceeded')
		return project
	}

	async createBoundProject(input: BoundCreation, binding: BuilderBinding, actor: string, files: SourceFile[]): Promise<Project> {
		const parsed = boundCreationSchema.parse(input)
		const preset = builderBindingSchema.parse(binding)
		const creator = z.string().min(1).max(200).parse(actor)
		if (parsed.bindingId !== preset.id) throw new BuilderError('Binding selection mismatch', 400)
		const hash = creationInputDigest(parsed, preset, files)
		const existing = await this.createdProject(creator, parsed.idempotencyKey, hash)
		if (existing) return existing
		const projectId = uuidv7()
		const revision = this.newRevision(projectId, null, files, parsed.plan, creator, parsed.definition)
		const project = projectSchema.parse({
			id: projectId,
			name: parsed.name,
			brief: parsed.brief,
			createdBy: creator,
			createdAt: revision.createdAt,
			currentRevision: revision.id,
			bindingId: preset.id,
			organizationId: preset.organizationId,
		})
		const metadata = projectBindingSchema.parse({ formatVersion: 1, projectId, createdBy: creator, binding: preset })
		const bytes = Buffer.byteLength(JSON.stringify(revision)) + Buffer.byteLength(JSON.stringify(metadata))
		const token = uuidv7()
		try {
			await this.db.batch([
				this.statement(
					'UPDATE builder_quota SET projects = projects + 1, source_bytes = source_bytes + ?, mutation_token = ? WHERE id = 1 AND projects < ? AND source_bytes + ? <= ?',
					bytes,
					token,
					this.limits.maxProjects,
					bytes,
					this.limits.maxSourceBytes,
				),
				...this.guard('EXISTS (SELECT 1 FROM builder_quota WHERE mutation_token = ?)', token),
				this.statement('INSERT INTO builder_projects (id, current_revision, document) VALUES (?, ?, ?)', projectId, revision.id, JSON.stringify(project)),
				this.statement('INSERT INTO builder_revisions (id, project_id, document) VALUES (?, ?, ?)', revision.id, projectId, JSON.stringify(revision)),
				this.statement(
					'INSERT INTO builder_project_bindings (project_id, binding_id, organization_id, created_by, app_id, environment, document) VALUES (?, ?, ?, ?, ?, ?, ?)',
					projectId,
					preset.id,
					preset.organizationId,
					creator,
					preset.application.appId,
					preset.application.environment,
					JSON.stringify(metadata),
				),
				this.statement(
					'INSERT INTO builder_project_creations (actor, idempotency_key, input_hash, project_id) VALUES (?, ?, ?, ?)',
					creator,
					parsed.idempotencyKey,
					hash,
					projectId,
				),
				...['preview', 'staging'].map((kind) => this.statement('INSERT INTO builder_selections VALUES (?, ?, 0, NULL)', projectId, kind)),
			])
		} catch {
			const raced = await this.createdProject(creator, parsed.idempotencyKey, hash)
			if (raced) return raced
			throw new BuilderError('Binding unavailable or project/source quota exceeded')
		}
		return project
	}

	private async createdProject(actor: string, key: string, hash: string): Promise<Project | null> {
		const value = await this.statement(
			'SELECT input_hash, project_id FROM builder_project_creations WHERE actor = ? AND idempotency_key = ?',
			actor,
			key,
		)
			.first<unknown>()
		if (!value) return null
		const row = z.object({ input_hash: z.string(), project_id: z.string().uuid() }).parse(value)
		if (row.input_hash !== hash) throw new BuilderError('Idempotency key was used for a different input')
		return this.project(row.project_id)
	}

	private newRevision(
		projectId: string,
		parentId: string | null,
		files: SourceFile[],
		plan: Plan,
		actor: string,
		definition?: DataDefinition,
	): Revision {
		const sorted = files.map((file) => fileSchema.parse(file)).sort((a, b) => a.path.localeCompare(b.path))
		return validateRevision(newRevisionSchema.parse({
			id: uuidv7(),
			projectId,
			parentId,
			files: sorted,
			plan,
			...(definition === undefined ? {} : { definition: definitionSchema.parse(definition) }),
			digest: revisionDigest(sorted, plan, definition),
			createdBy: actor,
			createdAt: new Date(this.now()).toISOString(),
		}))
	}
	async applyChanges(
		projectId: string,
		baseRevision: string,
		changes: SourceFile[],
		plan: Plan,
		actor: string,
		definition?: DataDefinition,
	): Promise<Revision> {
		const project = await this.project(projectId)
		if (project.currentRevision !== baseRevision) throw new BuilderError('Revision conflict. Read the project again before editing.')
		const previous = await this.revision(baseRevision)
		if (project.bindingId !== undefined && (!previous.definition || definition === undefined)) {
			throw new BuilderError('Bound projects require a complete data definition for each revision', 400)
		}
		const nextDefinition = definition === undefined ? previous.definition : definitionSchema.parse(definition)
		if (
			previous.definition && nextDefinition && previous.definition.schemaRevisionId === nextDefinition.schemaRevisionId
			&& canonicalDefinitionJson(previous.definition) !== canonicalDefinitionJson(nextDefinition)
		) throw new BuilderError('A changed data definition requires a new schemaRevisionId; preserve entity, field and action IDs', 400)
		if (new Set(changes.map((change) => change.path)).size !== changes.length) throw new BuilderError('Duplicate source path', 400)
		const parsed = changes.map((change) => fileSchema.parse(change))
		const revision = this.newRevision(
			projectId,
			previous.id,
			previous.files.map((file) => parsed.find((change) => change.path === file.path) ?? file),
			plan,
			actor,
			nextDefinition,
		)
		const bytes = Buffer.byteLength(JSON.stringify(revision))
		const token = uuidv7()
		await this.atomic([
			this.statement(
				'UPDATE builder_quota SET source_bytes = source_bytes + ?, mutation_token = ? WHERE id = 1 AND source_bytes + ? <= ?',
				bytes,
				token,
				bytes,
				this.limits.maxSourceBytes,
			),
			...this.guard('EXISTS (SELECT 1 FROM builder_quota WHERE mutation_token = ?)', token),
			this.statement(
				'UPDATE builder_projects SET current_revision = ?, document = ? WHERE id = ? AND current_revision = ?',
				revision.id,
				JSON.stringify({ ...project, currentRevision: revision.id }),
				projectId,
				baseRevision,
			),
			...this.guard('EXISTS (SELECT 1 FROM builder_projects WHERE id = ? AND current_revision = ?)', projectId, revision.id),
			this.statement('INSERT INTO builder_revisions (id, project_id, document) VALUES (?, ?, ?)', revision.id, projectId, JSON.stringify(revision)),
		], 'Revision conflict or source quota exceeded')
		return revision
	}

	async addReview(
		projectId: string,
		revisionId: string,
		decision: Review['decision'],
		note: string,
		reviewerId: string,
		reviewerLabel: string,
	): Promise<Review> {
		const review = reviewSchema.parse({
			id: uuidv7(),
			projectId,
			revisionId,
			decision,
			note,
			reviewerId,
			reviewerLabel,
			createdAt: new Date(this.now()).toISOString(),
		})
		await this.atomic([
			this.statement('UPDATE builder_quota SET mutation_token = mutation_token WHERE id = 1'),
			...this.guard('(SELECT COUNT(*) FROM builder_reviews) < ?', this.limits.maxReviews),
			this.statement('UPDATE builder_projects SET current_revision = current_revision WHERE id = ? AND current_revision = ?', projectId, revisionId),
			...this.guard('EXISTS (SELECT 1 FROM builder_projects WHERE id = ? AND current_revision = ?)', projectId, revisionId),
			this.statement('INSERT INTO builder_reviews VALUES (?, ?, ?, ?)', review.id, projectId, revisionId, JSON.stringify(review)),
		], 'This review is stale. Open the current revision.')
		return review
	}

	async accept(input: { projectId: string; revisionId: string; kind: Operation['kind']; actor: string; idempotencyKey: string }): Promise<Operation> {
		const parsed = z.object({
			projectId: z.string().uuid(),
			revisionId: z.string().uuid(),
			kind: z.enum(['check', 'preview', 'staging']),
			actor: z.string().min(1).max(200),
			idempotencyKey: z.string().min(1).max(200),
		}).strict().parse(input)
		const hash = operationInputHash(parsed)
		const existing = await this.idempotent(parsed.actor, parsed.idempotencyKey, hash)
		if (existing) return existing
		const revision = await this.revision(parsed.revisionId)
		if (revision.projectId !== parsed.projectId) throw new BuilderError('Revision belongs to another project', 404)
		if (parsed.kind !== 'check') await this.checkedJob(parsed.projectId, parsed.revisionId)
		const id = uuidv7()
		const createdAt = new Date(this.now()).toISOString()
		const token = uuidv7()
		try {
			await this.db.batch([
				this.statement(
					'UPDATE builder_quota SET active_operations = active_operations + 1, mutation_token = ? WHERE id = 1 AND active_operations < ?',
					token,
					this.limits.maxActiveOperations,
				),
				...this.guard('EXISTS (SELECT 1 FROM builder_quota WHERE mutation_token = ?)', token),
				...this.guard('(SELECT COUNT(*) FROM builder_operations) < ?', this.limits.maxOperations),
				this.statement(
					`INSERT INTO builder_operations (id, project_id, revision_id, kind, actor, idempotency_key, input_hash, status, attempts, fence, holder, lease_until, cancel_requested, artifact_id, created_at, finished_at, message)
					VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', 0, 0, NULL, 0, 0, NULL, ?, NULL, '')`,
					id,
					parsed.projectId,
					parsed.revisionId,
					parsed.kind,
					parsed.actor,
					parsed.idempotencyKey,
					hash,
					createdAt,
				),
				this.statement('INSERT INTO builder_outbox VALUES (?, 0)', id),
			])
		} catch {
			const raced = await this.idempotent(parsed.actor, parsed.idempotencyKey, hash)
			if (raced) return raced
			throw new BuilderError('Active operation quota exceeded')
		}
		return this.operation(id)
	}
	private async idempotent(actor: string, key: string, hash: string): Promise<Operation | null> {
		const row = await this.statement('SELECT * FROM builder_operations WHERE actor = ? AND idempotency_key = ?', actor, key).first<unknown>()
		if (!row) return null
		if (z.object({ input_hash: z.string() }).parse(row).input_hash !== hash) throw new BuilderError('Idempotency key was used for a different input')
		return readOperation(row)
	}

	/** Send-before-mark permits duplicate delivery after a crash; operation claims fence those duplicates. */
	async dispatch(queue: JobQueue<QueueMessage>, limit = 50): Promise<number> {
		z.number().int().min(1).max(100).parse(limit)
		const { results } = await this.statement(
			`SELECT o.operation_id FROM builder_outbox o JOIN builder_operations p ON p.id = o.operation_id WHERE o.next_dispatch <= ? AND p.status IN ('queued', 'running') ORDER BY o.operation_id LIMIT ?`,
			this.now(),
			limit,
		).all<unknown>()
		for (const row of results) {
			const { operation_id } = z.object({ operation_id: z.string().uuid() }).parse(row)
			await queue.send({ operationId: operation_id })
			await this.statement('UPDATE builder_outbox SET next_dispatch = ? WHERE operation_id = ?', this.now() + 30_000, operation_id).run()
		}
		return results.length
	}

	async claim(id: string, holder: string, ttlMs: number): Promise<Claim | null> {
		z.string().uuid().parse(holder)
		z.number().int().min(1_000).max(300_000).parse(ttlMs)
		const now = this.now()
		const { results } = await this.statement(
			`UPDATE builder_operations SET status = 'running', attempts = attempts + 1, fence = fence + 1, holder = ?, lease_until = ?
			WHERE id = ? AND status IN ('queued', 'running') AND lease_until <= ? RETURNING *`,
			holder,
			now + ttlMs,
			id,
			now,
		).all<unknown>()
		const row = results[0]
		if (!row) return null
		const operation = readOperation(row)
		const attempt: Attempt = { operationId: id, holder, fence: operation.fence, container: `fabrika-builder-${id}-${operation.fence}`, stopped: false }
		// A crash here is recoverable: no external effect is allowed before this record exists.
		await this.statement('INSERT INTO builder_attempts VALUES (?, ?, ?, ?, 0)', id, attempt.fence, holder, attempt.container).run()
		return { ...attempt, operation }
	}
	async claimExecution(input: {
		operationId: string
		holder: string
		ttlMs: number
		installationId: string
		target: ProviderEnvelope
	}): Promise<ExecutionClaim | null> {
		const parsed = z.object({
			operationId: z.string().uuid(),
			holder: z.string().uuid(),
			ttlMs: z.number().int().min(1_000).max(300_000),
			installationId: z.string().min(1).max(100),
			target: providerEnvelopeSchema,
		}).strict().parse(input)
		const operation = await this.operation(parsed.operationId)
		if (operation.kind !== 'check') throw new BuilderError('Generic preview execution is unavailable', 503)
		const project = await this.project(operation.projectId)
		if (project.bindingId !== undefined) {
			const metadata = await this.binding(project.id)
			if (!metadata || JSON.stringify(metadata.binding.executionTarget) !== JSON.stringify(parsed.target)) {
				throw new BuilderError('Execution target does not match the project binding', 503)
			}
		}
		const revision = await this.revision(operation.revisionId)
		const attemptId = uuidv7()
		const identity = executionAttemptSchema.parse({
			installationId: parsed.installationId,
			operationId: operation.id,
			attemptId,
			projectId: revision.projectId,
			revisionId: revision.id,
			revisionDigest: revision.digest,
			holder: parsed.holder,
			fence: operation.fence + 1,
		})
		const results = await this.db.batch<unknown>([
			this.statement(
				`UPDATE builder_operations SET status = 'running', attempts = attempts + 1, fence = fence + 1, holder = ?, lease_until = ?, execution_claim_token = ?
				WHERE id = ? AND status IN ('queued', 'running') AND lease_until <= ? AND fence = ? RETURNING *`,
				parsed.holder,
				this.now() + parsed.ttlMs,
				attemptId,
				operation.id,
				this.now(),
				operation.fence,
			),
			this.statement(
				`INSERT INTO builder_execution_attempts (attempt_id, operation_id, fence, holder, installation_id, execution_target, handle, stopped, identity, artifact_id, artifact_content)
				SELECT ?, id, fence, holder, ?, ?, NULL, 0, ?, NULL, NULL FROM builder_operations WHERE id = ? AND holder = ? AND fence = ? AND execution_claim_token = ? AND status = 'running'`,
				attemptId,
				parsed.installationId,
				JSON.stringify(parsed.target),
				JSON.stringify(identity),
				operation.id,
				parsed.holder,
				identity.fence,
				attemptId,
			),
		])
		const row = results[0]?.results[0]
		if (!row) return null
		return {
			operationId: operation.id,
			holder: parsed.holder,
			fence: identity.fence,
			operation: readOperation(row),
			attempt: executionAttemptRecordSchema.parse({
				...identity,
				target: parsed.target,
				handle: null,
				stopped: false,
				artifactId: null,
				artifactContent: null,
				checkFailed: false,
			}),
		}
	}
	async executionAttempts(operationId?: string, installationId?: string): Promise<ExecutionAttemptRecord[]> {
		const { results } = await this.statement(
			'SELECT * FROM builder_execution_attempts WHERE (CAST(? AS TEXT) IS NULL OR operation_id = ?) AND (CAST(? AS TEXT) IS NULL OR installation_id = ?) ORDER BY operation_id, fence',
			operationId ?? null,
			operationId ?? null,
			installationId ?? null,
			installationId ?? null,
		).all<unknown>()
		return results.map((value) => {
			const row = z.object({
				attempt_id: z.string(),
				operation_id: z.string(),
				fence: z.number().int(),
				holder: z.string(),
				installation_id: z.string(),
				execution_target: z.string(),
				handle: z.string().nullable(),
				stopped: z.number().int().min(0).max(1),
				identity: z.string(),
				artifact_id: z.string().nullable(),
				artifact_content: z.string().nullable(),
				check_failed: z.number().int().min(0).max(1),
			}).parse(value)
			const identity = executionAttemptSchema.parse(JSON.parse(row.identity))
			if (
				identity.attemptId !== row.attempt_id || identity.operationId !== row.operation_id || identity.holder !== row.holder
				|| identity.fence !== row.fence || identity.installationId !== row.installation_id
			) throw new BuilderError('Execution identity mismatch', 503)
			return executionAttemptRecordSchema.parse({
				...identity,
				target: JSON.parse(row.execution_target),
				handle: row.handle === null ? null : JSON.parse(row.handle),
				stopped: row.stopped === 1,
				artifactId: row.artifact_id,
				artifactContent: row.artifact_content,
				checkFailed: row.check_failed === 1,
			})
		})
	}
	async unresolvedProjectExecution(projectId: string, operationId: string): Promise<boolean> {
		return await this.statement(
			`SELECT p.id FROM builder_operations p WHERE p.project_id = ? AND
			(EXISTS (SELECT 1 FROM builder_attempts a WHERE a.operation_id = p.id AND a.stopped = 0)
			OR (p.id <> ? AND EXISTS (SELECT 1 FROM builder_execution_attempts a WHERE a.operation_id = p.id AND a.stopped = 0 AND a.handle IS NOT NULL))) LIMIT 1`,
			projectId,
			operationId,
		).first() !== null
	}
	private executionRecordGuard(claim: OperationClaim, attempt: ExecutionAttemptRecord): SqlStatement[] {
		return [
			...this.heldGuard(claim),
			...this.targetHeldGuard(claim),
			...this.guard(
				'EXISTS (SELECT 1 FROM builder_execution_attempts WHERE attempt_id = ? AND operation_id = ? AND identity = ? AND execution_target = ?)',
				attempt.attemptId,
				claim.operationId,
				JSON.stringify(executionIdentity(attempt)),
				JSON.stringify(attempt.target),
			),
		]
	}
	async persistExecutionHandle(claim: OperationClaim, attempt: ExecutionAttemptRecord, value: ExecutionHandle): Promise<ExecutionAttemptRecord> {
		const handle = executionHandleSchema.parse(value)
		if (handle.provider !== attempt.target.provider) throw new BuilderError('Execution provider mismatch', 503)
		await this.atomic([
			...this.executionRecordGuard(claim, attempt),
			...this.guard(
				'NOT EXISTS (SELECT 1 FROM builder_execution_attempts WHERE handle = ? AND attempt_id <> ?)',
				JSON.stringify(handle),
				attempt.attemptId,
			),
			this.statement(
				'UPDATE builder_execution_attempts SET handle = ? WHERE attempt_id = ? AND stopped = 0 AND (handle IS NULL OR handle = ?)',
				JSON.stringify(handle),
				attempt.attemptId,
				JSON.stringify(handle),
			),
			...this.guard(
				'EXISTS (SELECT 1 FROM builder_execution_attempts WHERE attempt_id = ? AND handle = ? AND stopped = 0)',
				attempt.attemptId,
				JSON.stringify(handle),
			),
		], 'Execution handle persistence rejected')
		return { ...attempt, handle }
	}
	async markExecutionStopped(claim: OperationClaim, attempt: ExecutionAttemptRecord): Promise<void> {
		await this.atomic([
			...this.executionRecordGuard(claim, attempt),
			...this.guard(
				'EXISTS (SELECT 1 FROM builder_execution_attempts WHERE attempt_id = ? AND ((handle IS NULL AND CAST(? AS TEXT) IS NULL) OR handle = ?))',
				attempt.attemptId,
				attempt.handle === null ? null : JSON.stringify(attempt.handle),
				JSON.stringify(attempt.handle),
			),
			this.statement('UPDATE builder_execution_attempts SET stopped = 1 WHERE attempt_id = ?', attempt.attemptId),
		], 'Execution stop marker rejected')
	}
	async markExecutionFailed(claim: OperationClaim, attempt: ExecutionAttemptRecord): Promise<ExecutionAttemptRecord> {
		if (!attempt.handle || attempt.artifactId) throw new BuilderError('Execution failure marker binding mismatch', 503)
		await this.atomic([
			...this.executionRecordGuard(claim, attempt),
			...this.guard(
				'EXISTS (SELECT 1 FROM builder_execution_attempts WHERE attempt_id = ? AND handle = ? AND stopped = 0 AND artifact_id IS NULL)',
				attempt.attemptId,
				JSON.stringify(attempt.handle),
			),
			this.statement('UPDATE builder_execution_attempts SET check_failed = 1 WHERE attempt_id = ?', attempt.attemptId),
		], 'Execution failure marker rejected')
		return { ...attempt, checkFailed: true }
	}
	async heartbeat(claim: OperationClaim, ttlMs: number): Promise<boolean> {
		const now = this.now()
		const result = await this.statement(
			"UPDATE builder_operations SET lease_until = ? WHERE id = ? AND holder = ? AND fence = ? AND lease_until > ? AND status = 'running'",
			now + ttlMs,
			claim.operationId,
			claim.holder,
			claim.fence,
			now,
		).run()
		return result.meta.changes === 1
	}
	async stillHeld(claim: OperationClaim): Promise<boolean> {
		return (await this.statement(
			"SELECT id FROM builder_operations WHERE id = ? AND holder = ? AND fence = ? AND lease_until > ? AND status = 'running'",
			claim.operationId,
			claim.holder,
			claim.fence,
			this.now(),
		).first()) !== null
	}
	async attempts(operationId: string): Promise<Attempt[]> {
		const { results } = await this.statement('SELECT * FROM builder_attempts WHERE operation_id = ? ORDER BY fence', operationId).all<unknown>()
		return results.map((value) => {
			const row = z.object({ operation_id: z.string(), fence: z.number(), holder: z.string(), container: z.string(), stopped: z.number() }).parse(value)
			return attemptSchema.parse({
				operationId: row.operation_id,
				fence: row.fence,
				holder: row.holder,
				container: row.container,
				stopped: row.stopped === 1,
			})
		})
	}
	async markStopped(attempt: Attempt): Promise<void> {
		await this.db.batch([
			this.statement(
				'UPDATE builder_attempts SET stopped = 1 WHERE operation_id = ? AND fence = ? AND holder = ?',
				attempt.operationId,
				attempt.fence,
				attempt.holder,
			),
			this.statement("UPDATE builder_candidates SET state = 'stopped' WHERE container = ?", attempt.container),
		])
	}
	async markContainerStopped(container: string): Promise<void> {
		await this.db.batch([
			this.statement('UPDATE builder_attempts SET stopped = 1 WHERE container = ?', container),
			this.statement("UPDATE builder_candidates SET state = 'stopped' WHERE container = ?", container),
		])
	}
	async requestCancel(id: string): Promise<Operation> {
		await this.statement("UPDATE builder_operations SET cancel_requested = 1 WHERE id = ? AND status IN ('queued', 'running')", id).run()
		await this.statement('UPDATE builder_outbox SET next_dispatch = 0 WHERE operation_id = ?', id).run()
		return this.operation(id)
	}

	async reserveArtifact(claim: Claim, bytes: Uint8Array): Promise<Artifact> {
		return this.reserveArtifactBinding(claim, bytes)
	}
	async reserveExecutionArtifact(claim: OperationClaim, bytes: Uint8Array, executionProvider: string): Promise<Artifact> {
		z.string().min(1).max(100).parse(executionProvider)
		const { results } = await this.statement('SELECT document FROM builder_artifacts WHERE operation_id = ? ORDER BY id', claim.operationId).all<
			unknown
		>()
		if (results.length) {
			if (results.length !== 1) throw new BuilderError('Ambiguous artifact reservation', 503)
			const artifact = artifactSchema.parse(document(results[0]))
			const revision = await this.revision(claim.operation.revisionId)
			if (
				artifact.executionProvider !== executionProvider || artifact.format !== 'bun-server-js-v1' || artifact.operationId !== claim.operationId
				|| artifact.revisionId !== revision.id || artifact.revisionDigest !== revision.digest || artifact.recipeDigest !== RECIPE_DIGEST
				|| artifact.digest !== sha256(bytes) || artifact.bytes !== bytes.byteLength || await this.artifactState(artifact.id) !== 'pending'
			) {
				throw new BuilderError('Artifact reservation binding mismatch', 503)
			}
			await this.atomic(this.heldGuard(claim), 'Artifact reservation lease lost')
			return artifact
		}
		return this.reserveArtifactBinding(claim, bytes, executionProvider)
	}
	async captureExecutionArtifact(
		claim: OperationClaim,
		attempt: ExecutionAttemptRecord,
		artifact: Artifact,
		bytes: Uint8Array,
	): Promise<ExecutionAttemptRecord> {
		if (
			!attempt.handle || artifact.executionProvider !== attempt.handle.provider || artifact.operationId !== claim.operationId
			|| artifact.revisionId !== attempt.revisionId || artifact.revisionDigest !== attempt.revisionDigest || artifact.recipeDigest !== RECIPE_DIGEST
			|| artifact.format !== 'bun-server-js-v1' || artifact.bytes !== bytes.byteLength || artifact.digest !== sha256(bytes)
		) {
			throw new BuilderError('Execution capture binding mismatch', 503)
		}
		const content = Buffer.from(bytes).toString('base64')
		await this.atomic([
			...this.executionRecordGuard(claim, attempt),
			...this.guard(
				"EXISTS (SELECT 1 FROM builder_artifacts WHERE id = ? AND document = ? AND state = 'pending')",
				artifact.id,
				JSON.stringify(artifact),
			),
			this.statement(
				'UPDATE builder_execution_attempts SET artifact_id = ?, artifact_content = ? WHERE attempt_id = ? AND stopped = 0 AND (artifact_id IS NULL OR (artifact_id = ? AND artifact_content = ?))',
				artifact.id,
				content,
				attempt.attemptId,
				artifact.id,
				content,
			),
			...this.guard(
				'EXISTS (SELECT 1 FROM builder_execution_attempts WHERE attempt_id = ? AND artifact_id = ? AND artifact_content = ? AND stopped = 0)',
				attempt.attemptId,
				artifact.id,
				content,
			),
		], 'Execution capture rejected')
		return { ...attempt, artifactId: artifact.id, artifactContent: content }
	}
	private async reserveArtifactBinding(claim: OperationClaim, bytes: Uint8Array, executionProvider?: string): Promise<Artifact> {
		const revision = await this.revision(claim.operation.revisionId)
		const id = uuidv7()
		const digest = sha256(bytes)
		const artifact = artifactSchema.parse({
			id,
			operationId: claim.operationId,
			revisionId: revision.id,
			revisionDigest: revision.digest,
			recipeDigest: RECIPE_DIGEST,
			digest,
			bytes: bytes.byteLength,
			key: `builder/artifacts/${id}/${digest}`,
			createdAt: new Date(this.now()).toISOString(),
			...(executionProvider === undefined ? {} : { executionProvider, format: 'bun-server-js-v1' }),
		})
		const token = uuidv7()
		await this.atomic([
			this.statement(
				'UPDATE builder_quota SET artifact_bytes = artifact_bytes + ?, mutation_token = ? WHERE id = 1 AND artifact_bytes + ? <= ?',
				artifact.bytes,
				token,
				artifact.bytes,
				this.limits.maxArtifactBytes,
			),
			...this.guard('EXISTS (SELECT 1 FROM builder_quota WHERE mutation_token = ?)', token),
			...this.heldGuard(claim),
			this.statement(
				"INSERT INTO builder_artifacts VALUES (?, ?, ?, ?, 'pending', ?)",
				artifact.id,
				artifact.operationId,
				artifact.revisionId,
				artifact.bytes,
				JSON.stringify(artifact),
			),
		], 'Artifact quota exceeded or lease lost')
		return artifact
	}
	private heldGuard(claim: OperationClaim): SqlStatement[] {
		return [
			this.statement(
				"UPDATE builder_operations SET holder = holder WHERE id = ? AND holder = ? AND fence = ? AND lease_until > ? AND status = 'running'",
				claim.operationId,
				claim.holder,
				claim.fence,
				this.now(),
			),
			...this.guard(
				"EXISTS (SELECT 1 FROM builder_operations WHERE id = ? AND holder = ? AND fence = ? AND lease_until > ? AND status = 'running')",
				claim.operationId,
				claim.holder,
				claim.fence,
				this.now(),
			),
		]
	}
	async readArtifact(blobs: BlobStore, id: string): Promise<Uint8Array> {
		const artifact = await this.artifact(id)
		const row = await this.statement("SELECT id FROM builder_artifacts WHERE id = ? AND state = 'available'", id).first()
		if (!row) throw new BuilderError('Artifact is not available')
		return this.verifyBlob(blobs, artifact)
	}
	async verifyBlob(blobs: BlobStore, artifact: Artifact): Promise<Uint8Array> {
		const object = await blobs.get(artifact.key)
		if (!object) throw new BuilderError('Artifact object missing')
		const reader = object.body.getReader()
		const chunks: Uint8Array[] = []
		let size = 0
		try {
			for (;;) {
				const chunk = await reader.read()
				if (chunk.done) break
				size += chunk.value.byteLength
				if (size > artifact.bytes) throw new BuilderError('Artifact size mismatch')
				chunks.push(chunk.value)
			}
		} finally {
			await reader.cancel()
			reader.releaseLock()
		}
		const bytes = new Uint8Array(size)
		let offset = 0
		for (const chunk of chunks) {
			bytes.set(chunk, offset)
			offset += chunk.byteLength
		}
		if (size !== artifact.bytes || sha256(bytes) !== artifact.digest) throw new BuilderError('Artifact digest mismatch')
		return bytes
	}
	async finishCheck(claim: OperationClaim, blobs: BlobStore, artifactId: string): Promise<void> {
		const artifact = await this.artifact(artifactId)
		const revision = await this.revision(claim.operation.revisionId)
		if (artifact.operationId !== claim.operationId || artifact.revisionDigest !== revision.digest || artifact.recipeDigest !== RECIPE_DIGEST) {
			throw new BuilderError('Artifact binding mismatch')
		}
		const executionAttempts = await this.executionAttempts(claim.operationId)
		if (
			executionAttempts.length && (!artifact.executionProvider || artifact.format !== 'bun-server-js-v1'
				|| !executionAttempts.some((attempt) =>
					attempt.stopped && attempt.handle?.provider === artifact.executionProvider && attempt.artifactId === artifactId
				))
		) {
			throw new BuilderError('Execution artifact provider binding mismatch', 503)
		}
		await this.verifyBlob(blobs, artifact)
		await this.complete(claim, 'passed', 'Checks passed.', artifactId, [
			...(executionAttempts.length ? this.targetHeldGuard(claim) : []),
			this.statement("UPDATE builder_artifacts SET state = 'available' WHERE id = ? AND state = 'pending'", artifactId),
		])
	}
	async finishExecutionCheck(claim: OperationClaim, blobs: BlobStore, artifactId: string, executionProvider: string): Promise<void> {
		const artifact = await this.artifact(artifactId)
		const attempts = await this.executionAttempts(claim.operationId)
		if (
			claim.operation.kind !== 'check' || artifact.executionProvider !== executionProvider || artifact.format !== 'bun-server-js-v1'
			|| !attempts.some((attempt) => attempt.stopped && attempt.handle?.provider === executionProvider && attempt.artifactId === artifact.id)
		) {
			throw new BuilderError('Execution artifact provider binding mismatch', 503)
		}
		await this.finishCheck(claim, blobs, artifactId)
	}
	async finish(claim: OperationClaim, status: 'passed' | 'failed' | 'cancelled', message: string): Promise<void> {
		if (status === 'passed') throw new BuilderError('Passed write rejected; verified check or selected runtime evidence required')
		const attempts = await this.executionAttempts(claim.operationId)
		await this.complete(claim, status, message, null, attempts.length ? this.targetHeldGuard(claim) : [])
	}
	async finishRuntime(claim: Claim, candidate: Candidate, evidence: PolicyEvidence): Promise<void> {
		if (
			claim.operation.kind === 'check' || candidate.operationId !== claim.operationId || candidate.projectId !== claim.operation.projectId
			|| candidate.revisionId !== claim.operation.revisionId || !evidence.allowed || evidence.operationId !== claim.operationId
			|| evidence.fence !== claim.fence
		) throw new BuilderError('Runtime finish evidence mismatch')
		await this.complete(claim, 'passed', 'Runtime selected and reconciled.', null, [
			...this.targetHeldGuard(claim),
			this.statement('UPDATE builder_projects SET current_revision = current_revision WHERE id = ?', candidate.projectId),
			...this.activationEvidenceGuard(candidate, evidence),
			...this.guard(
				"EXISTS (SELECT 1 FROM builder_selections s JOIN builder_candidates c ON s.candidate_id = c.id WHERE s.project_id = ? AND s.kind = ? AND c.id = ? AND c.state = 'selected')",
				candidate.projectId,
				candidate.kind,
				candidate.id,
			),
		])
	}
	private async complete(
		claim: OperationClaim,
		status: 'passed' | 'failed' | 'cancelled',
		message: string,
		artifactId: string | null,
		preceding: SqlStatement[],
	): Promise<void> {
		z.string().max(500).parse(message)
		const token = uuidv7()
		await this.atomic([
			this.statement('UPDATE builder_quota SET mutation_token = mutation_token WHERE id = 1'),
			...preceding,
			...this.guard('NOT EXISTS (SELECT 1 FROM builder_execution_attempts WHERE operation_id = ? AND stopped = 0)', claim.operationId),
			...(status === 'cancelled'
				? this.guard('NOT EXISTS (SELECT 1 FROM builder_attempts WHERE operation_id = ? AND stopped = 0)', claim.operationId)
				: []),
			this.statement(
				`UPDATE builder_operations SET status = ?, finished_at = ?, message = ?, artifact_id = ?, terminal_token = ? WHERE id = ? AND holder = ? AND fence = ? AND lease_until > ? AND status = 'running' AND (cancel_requested = 0 OR ? = 'cancelled')`,
				status,
				new Date(this.now()).toISOString(),
				message,
				artifactId,
				token,
				claim.operationId,
				claim.holder,
				claim.fence,
				this.now(),
				status,
			),
			...this.guard('EXISTS (SELECT 1 FROM builder_operations WHERE id = ? AND terminal_token = ?)', claim.operationId, token),
			this.statement('UPDATE builder_quota SET active_operations = active_operations - 1 WHERE id = 1'),
			this.statement('DELETE FROM builder_outbox WHERE operation_id = ?', claim.operationId),
		], 'Lease lost or cancellation requested; terminal write rejected')
	}

	async job(id: string): Promise<Job> {
		const operation = await this.operation(id)
		if (operation.kind !== 'check') throw new BuilderError('Operation is not a check', 404)
		return {
			id,
			projectId: operation.projectId,
			revisionId: operation.revisionId,
			status: operation.status,
			log: operation.message,
			createdAt: operation.createdAt,
			finishedAt: operation.finishedAt,
			artifact: operation.artifactId,
		}
	}
	async latestJob(projectId: string, revisionId: string): Promise<Job | null> {
		const row = await this.statement(
			"SELECT * FROM builder_operations WHERE project_id = ? AND revision_id = ? AND kind = 'check' ORDER BY id DESC LIMIT 1",
			projectId,
			revisionId,
		).first<unknown>()
		return row ? this.job(readOperation(row).id) : null
	}
	async checkedJob(projectId: string, revisionId: string, checkId?: string): Promise<Job> {
		const row = await this.statement(
			`SELECT * FROM builder_operations WHERE project_id = ? AND revision_id = ? AND kind = 'check' AND status = 'passed' AND artifact_id IS NOT NULL AND EXISTS (SELECT 1 FROM builder_artifacts WHERE id = artifact_id AND state = 'available')${
				checkId === undefined ? '' : ' AND id = ?'
			} ORDER BY id DESC LIMIT 1`,
			projectId,
			revisionId,
			...(checkId === undefined ? [] : [idSchema.parse(checkId)]),
		).first<unknown>()
		if (!row) throw new BuilderError('Run checks successfully on this exact revision first.')
		const operation = readOperation(row)
		if (!operation.artifactId) throw new BuilderError('Artifact binding missing')
		const artifact = await this.artifact(operation.artifactId)
		const revision = await this.revision(revisionId)
		if (artifact.revisionDigest !== revision.digest || artifact.recipeDigest !== RECIPE_DIGEST) {
			throw new BuilderError('Artifact recipe or revision no longer matches')
		}
		return this.job(operation.id)
	}

	async selection(projectId: string, kind: Runtime['kind']): Promise<Selection> {
		const value = await this.statement('SELECT version, candidate_id FROM builder_selections WHERE project_id = ? AND kind = ?', projectId, kind).first<
			unknown
		>()
		if (!value) throw new BuilderError('Project runtime selection not found', 404)
		const row = z.object({ version: z.number().int(), candidate_id: z.string().nullable() }).parse(value)
		return { version: row.version, candidate: row.candidate_id ? await this.candidate(row.candidate_id) : null }
	}
	async runtime(projectId: string, kind: Runtime['kind']): Promise<Runtime | null> {
		const { candidate } = await this.selection(projectId, kind)
		return candidate
			? { projectId, kind, revisionId: candidate.revisionId, jobId: candidate.jobId, container: candidate.container, createdAt: candidate.createdAt }
			: null
	}
	async persistCandidate(claim: Claim, job: Job, selection: Selection): Promise<Candidate> {
		if (claim.operation.kind === 'check' || !job.artifact) throw new BuilderError('Candidate requires a checked artifact')
		const storedJob = await this.job(job.id)
		if (
			storedJob.status !== 'passed' || storedJob.artifact !== job.artifact || storedJob.projectId !== claim.operation.projectId
			|| storedJob.revisionId !== claim.operation.revisionId
		) throw new BuilderError('Candidate job binding mismatch')
		const candidate = candidateSchema.parse({
			id: uuidv7(),
			operationId: claim.operationId,
			projectId: job.projectId,
			revisionId: job.revisionId,
			jobId: job.id,
			artifactId: job.artifact,
			kind: claim.operation.kind,
			container: claim.container,
			fence: claim.fence,
			expectedVersion: selection.version,
			createdAt: new Date(this.now()).toISOString(),
		})
		await this.atomic([
			...this.heldGuard(claim),
			this.statement(
				"INSERT INTO builder_candidates VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)",
				candidate.id,
				candidate.operationId,
				candidate.projectId,
				candidate.kind,
				candidate.artifactId,
				candidate.container,
				JSON.stringify(candidate),
			),
		], 'Lease lost before candidate persistence')
		return candidate
	}
	async savePolicyEvidence(value: PolicyEvidence): Promise<void> {
		const evidence = policyEvidenceSchema.parse(value)
		await this.statement(
			'INSERT INTO builder_policy_evidence VALUES (?, ?, ?, ?)',
			evidence.id,
			evidence.operationId,
			evidence.fence,
			JSON.stringify(evidence),
		).run()
	}
	async policyEvidence(operationId: string, options: { after?: string; limit?: number } = {}): Promise<Page<PolicyEvidence>> {
		const { after, limit } = pageSchema.parse(options)
		const { results } = await this.statement(
			'SELECT document FROM builder_policy_evidence WHERE operation_id = ? AND id > ? ORDER BY id LIMIT ?',
			operationId,
			after,
			limit + 1,
		).all<unknown>()
		const items = results.slice(0, limit).map((row) => policyEvidenceSchema.parse(document(row)))
		return { items, next: results.length > limit ? items.at(-1)?.id ?? null : null }
	}
	async artifactState(id: string): Promise<'pending' | 'available' | 'deleting'> {
		const row = await this.statement('SELECT state FROM builder_artifacts WHERE id = ?', id).first<unknown>()
		if (!row) throw new BuilderError('Artifact not found', 404)
		return z.object({ state: z.enum(['pending', 'available', 'deleting']) }).parse(row).state
	}
	async select(claim: Claim, candidate: Candidate, evidence: PolicyEvidence): Promise<void> {
		if (!evidence.allowed || evidence.operationId !== claim.operationId || evidence.fence !== claim.fence) {
			throw new BuilderError('Activation policy denied')
		}
		if (
			candidate.operationId !== claim.operationId || candidate.fence !== claim.fence || candidate.container !== claim.container
			|| candidate.projectId !== claim.operation.projectId || candidate.revisionId !== claim.operation.revisionId
			|| candidate.kind !== claim.operation.kind
		) throw new BuilderError('Candidate attempt binding mismatch')
		await this.atomic([
			...this.targetHeldGuard(claim),
			// This row lock also serializes edits/reviews with the final activation snapshot.
			this.statement('UPDATE builder_projects SET current_revision = current_revision WHERE id = ?', candidate.projectId),
			...this.heldGuard(claim),
			...this.guard(
				"EXISTS (SELECT 1 FROM builder_candidates WHERE id = ? AND document = ? AND state = 'pending')",
				candidate.id,
				JSON.stringify(candidate),
			),
			...this.activationEvidenceGuard(candidate, evidence),
			...this.guard('EXISTS (SELECT 1 FROM builder_operations WHERE id = ? AND cancel_requested = 0)', claim.operationId),
			this.statement(
				'UPDATE builder_selections SET candidate_id = ?, version = version + 1 WHERE project_id = ? AND kind = ? AND version = ?',
				candidate.id,
				candidate.projectId,
				candidate.kind,
				candidate.expectedVersion,
			),
			...this.guard(
				'EXISTS (SELECT 1 FROM builder_selections WHERE project_id = ? AND kind = ? AND candidate_id = ? AND version = ?)',
				candidate.projectId,
				candidate.kind,
				candidate.id,
				candidate.expectedVersion + 1,
			),
			this.statement("UPDATE builder_candidates SET state = 'selected' WHERE id = ? AND state = 'pending'", candidate.id),
		], 'Concurrent runtime selection or lease loss')
	}
	private activationEvidenceGuard(candidate: Candidate, evidence: PolicyEvidence): SqlStatement[] {
		return [
			...this.guard(
				'EXISTS (SELECT 1 FROM builder_policy_evidence WHERE id = ? AND document = ?) AND EXISTS (SELECT 1 FROM builder_projects WHERE id = ? AND current_revision = ?)',
				evidence.id,
				JSON.stringify(evidence),
				candidate.projectId,
				evidence.currentRevision,
			),
			...(evidence.reviewId === null
				? this.guard('NOT EXISTS (SELECT 1 FROM builder_reviews WHERE project_id = ? AND revision_id = ?)', candidate.projectId, candidate.revisionId)
				: this.guard(
					'(SELECT id FROM builder_reviews WHERE project_id = ? AND revision_id = ? ORDER BY id DESC LIMIT 1) = ?',
					candidate.projectId,
					candidate.revisionId,
					evidence.reviewId,
				)),
		]
	}
	private targetHeldGuard(claim: OperationClaim): SqlStatement[] {
		const key = `${claim.operation.projectId}:${claim.operation.kind}`
		return [
			this.statement(
				'UPDATE builder_deploy_locks SET holder = holder WHERE lock_key = ? AND holder = ? AND expires_at > ?',
				key,
				claim.holder,
				this.now(),
			),
			...this.guard('EXISTS (SELECT 1 FROM builder_deploy_locks WHERE lock_key = ? AND holder = ? AND expires_at > ?)', key, claim.holder, this.now()),
		]
	}
	async candidates(options: { after?: string; limit?: number } = {}): Promise<Page<Candidate>> {
		const { after, limit } = pageSchema.parse(options)
		const { results } = await this.statement(
			"SELECT document FROM builder_candidates WHERE state <> 'stopped' AND id > ? ORDER BY id LIMIT ?",
			after,
			limit + 1,
		).all<unknown>()
		const items = results.slice(0, limit).map((row) => candidateSchema.parse(document(row)))
		return { items, next: results.length > limit ? items.at(-1)?.id ?? null : null }
	}
	async stopCandidate(candidate: Candidate): Promise<void> {
		await this.statement("UPDATE builder_candidates SET state = 'stopped' WHERE id = ?", candidate.id).run()
	}
	async clearSelection(claim: Claim, candidate: Candidate): Promise<void> {
		await this.atomic([
			...this.targetHeldGuard(claim),
			...this.heldGuard(claim),
			this.statement(
				'UPDATE builder_selections SET candidate_id = NULL, version = version + 1 WHERE project_id = ? AND kind = ? AND candidate_id = ?',
				candidate.projectId,
				candidate.kind,
				candidate.id,
			),
		], 'Lease lost while clearing selection')
	}
	async inventory(options: { after?: string; limit?: number } = {}): Promise<Page<Artifact>> {
		const { after, limit } = pageSchema.parse(options)
		const { results } = await this.statement('SELECT document FROM builder_artifacts WHERE id > ? ORDER BY id LIMIT ?', after, limit + 1).all<unknown>()
		const items = results.slice(0, limit).map((row) => artifactSchema.parse(document(row)))
		return { items, next: results.length > limit ? items.at(-1)?.id ?? null : null }
	}
	async retireArtifact(blobs: BlobStore, id: string, before: string): Promise<boolean> {
		z.string().datetime().parse(before)
		const artifact = await this.artifact(id)
		if (artifact.createdAt >= before) return false
		const result = await this.statement(
			`UPDATE builder_artifacts SET state = 'deleting' WHERE id = ?
			AND NOT EXISTS (SELECT 1 FROM builder_operations WHERE status IN ('queued', 'running') AND (id = ? OR revision_id = ?))
			AND NOT EXISTS (SELECT 1 FROM builder_candidates WHERE artifact_id = ? AND state <> 'stopped')`,
			id,
			artifact.operationId,
			artifact.revisionId,
			id,
		).run()
		if (result.meta.changes !== 1) return false
		await blobs.delete(artifact.key)
		await this.atomic([
			this.statement(
				"UPDATE builder_operations SET artifact_id = NULL, status = 'failed', message = 'Check artifact expired under retention policy.' WHERE artifact_id = ?",
				id,
			),
			this.statement("UPDATE builder_candidates SET artifact_id = NULL WHERE artifact_id = ? AND state = 'stopped'", id),
			this.statement('UPDATE builder_execution_attempts SET artifact_id = NULL, artifact_content = NULL WHERE artifact_id = ? AND stopped = 1', id),
			this.statement(
				"UPDATE builder_quota SET artifact_bytes = artifact_bytes - (SELECT COALESCE(SUM(bytes), 0) FROM builder_artifacts WHERE id = ? AND state = 'deleting') WHERE id = 1",
				id,
			),
			this.statement("DELETE FROM builder_artifacts WHERE id = ? AND state = 'deleting'", id),
		], 'Could not finalize artifact retention')
		return true
	}
}
