import type { AuthContext } from '@fabrika/auth'
import type { DataDefinition } from '@fabrika/data-contract'
import {
	bindingView,
	boundCreationSchema,
	boundStarterFiles,
	type BuilderBinding,
	canCreateWithBinding,
	configuredBindings,
	selectBinding,
} from './bindings'
import { authorizeBindingCreation, authorizeProject, requireInteractiveSession, resolveBoundProjectAuthorization } from './consumer/authorization'
import { idempotencyKeySchema, listProjectsInputSchema } from './consumer/inputs'
import { readableProjects } from './consumer/queries'
import type { BuilderExecutionRuntime } from './execution-coordinator'
import { HostedBuilderLifecycle, hostedOperationView } from './hosted-lifecycle'
import type {
	HostedDecisionInput,
	HostedMergeInput,
	HostedPublicationInput,
	HostedPublishInput,
	HostedPullRequestInput,
} from './hosted-lifecycle-contracts'
import { BuilderError, type Job, type Plan, type Review, type SourceFile } from './model'
import type { Operation } from './persistence/contracts'
import type { SqlBuilderStore } from './persistence/repository'
import { BUILDER_ORIGIN } from './schema'

export interface BuilderServiceOptions {
	bindings: readonly BuilderBinding[]
	lifecycle?: HostedBuilderLifecycle
}

export function authorize(auth: AuthContext, action: string, projectId?: string): string {
	if (projectId !== undefined) return authorizeProject(auth, action, projectId)
	if (!auth.principal || !auth.can(action)) throw new BuilderError('You do not have permission for this action.', 403)
	return auth.principal.id
}

function jobView(job: Job) {
	return {
		id: job.id,
		projectId: job.projectId,
		revisionId: job.revisionId,
		status: job.status,
		log: job.log,
		createdAt: job.createdAt,
		finishedAt: job.finishedAt,
	}
}

function operationView(operation: Operation) {
	return {
		id: operation.id,
		projectId: operation.projectId,
		revisionId: operation.revisionId,
		kind: operation.kind,
		status: operation.status,
		attempts: operation.attempts,
		cancelRequested: operation.cancelRequested,
		createdAt: operation.createdAt,
		finishedAt: operation.finishedAt,
		message: operation.message,
	}
}

export class BuilderService {
	readonly builderOrigin: string
	readonly bindings: readonly BuilderBinding[]
	readonly lifecycle: HostedBuilderLifecycle | undefined
	constructor(
		readonly store: SqlBuilderStore,
		readonly runtime: BuilderExecutionRuntime,
		options: BuilderServiceOptions | string = { bindings: [] },
		builderOrigin = BUILDER_ORIGIN,
	) {
		this.builderOrigin = typeof options === 'string' ? options : builderOrigin
		this.bindings = configuredBindings(typeof options === 'string' ? [] : options.bindings)
		this.lifecycle = typeof options === 'string' ? undefined : options.lifecycle
		if (this.lifecycle && this.lifecycle.options.store !== store) throw new Error('Builder lifecycle store mismatch')
	}

	listBindings(auth: AuthContext) {
		return { bindings: this.bindings.filter((binding) => canCreateWithBinding(auth, binding)).map(bindingView) }
	}

	async list(auth: AuthContext, options: { after?: string; limit?: number } = {}) {
		const page = await readableProjects(this.store, auth, listProjectsInputSchema.parse(options))
		return { projects: page.items, ...(page.next ? { next: page.next } : {}) }
	}

	async create(auth: AuthContext, name: string, brief: string, plan: Plan, bindingId?: string, definition?: DataDefinition, idempotencyKey?: string) {
		if (bindingId === undefined || this.bindings.length === 0) {
			throw new BuilderError('Select an authorized operator-configured binding to create a project.', 503)
		}
		const binding = selectBinding(auth, this.bindings, bindingId)
		const actor = authorizeBindingCreation(auth, binding)
		const input = boundCreationSchema.parse({ bindingId, name, brief, plan, definition, idempotencyKey })
		const project = await this.store.createBoundProject(input, binding, actor, boundStarterFiles(input.name, input.brief, input.definition))
		return this.get(auth, project.id)
	}

	async get(auth: AuthContext, projectId: string) {
		await resolveBoundProjectAuthorization(this.store, auth, 'project.read', projectId)
		const project = await this.store.project(projectId)
		const revision = await this.store.revision(project.currentRevision)
		const metadata = project.bindingId === undefined ? null : await this.store.binding(projectId)
		const [job, reviews, operations, review] = await Promise.all([
			this.store.latestJob(projectId, revision.id),
			this.store.reviews(projectId),
			this.store.operations(projectId),
			this.store.latestReview(projectId, revision.id),
		])
		const preview = this.lifecycle ? await this.lifecycle.selection(projectId) : null
		const lifecycleOperations = this.lifecycle ? (await this.lifecycle.journal.list(projectId)).map(hostedOperationView) : []
		return {
			project,
			...(metadata ? { binding: bindingView(metadata.binding) } : {}),
			revision: { ...revision, files: revision.files.map((file) => ({ path: file.path, bytes: Buffer.byteLength(file.content) })) },
			job: job ? jobView(job) : null,
			reviews: reviews.items,
			...(reviews.next ? { reviewsNext: reviews.next } : {}),
			operations: operations.items.map(operationView),
			...(operations.next ? { operationsNext: operations.next } : {}),
			latestReview: review,
			preview,
			lifecycleOperations,
			staging: null,
			reviewUrl: `${this.builderOrigin}/projects/${projectId}`,
			nextStep: job?.status !== 'passed'
				? 'Run check_revision with a stable idempotencyKey and poll get_job. Correct failures through apply_changes.'
				: !this.lifecycle
				? 'Checks passed. Hosted lifecycle is not configured.'
				: preview?.revisionId !== revision.id
				? 'Start a trusted preview of this exact checked revision and poll get_operation.'
				: 'Preview selected. Create an immutable publication, then obtain a separate live Control decision for each delivery effect. Developer feedback is not delivery approval.',
		}
	}

	async reviews(auth: AuthContext, projectId: string, options: { after?: string; limit?: number } = {}) {
		await resolveBoundProjectAuthorization(this.store, auth, 'project.read', projectId)
		const page = await this.store.reviews(projectId, listProjectsInputSchema.parse(options))
		return { reviews: page.items, ...(page.next ? { next: page.next } : {}) }
	}

	async operations(auth: AuthContext, projectId: string, options: { after?: string; limit?: number } = {}) {
		await resolveBoundProjectAuthorization(this.store, auth, 'project.read', projectId)
		const page = await this.store.operations(projectId, listProjectsInputSchema.parse(options))
		return { operations: page.items.map(operationView), ...(page.next ? { next: page.next } : {}) }
	}

	async readFiles(auth: AuthContext, projectId: string, paths: SourceFile['path'][]) {
		await resolveBoundProjectAuthorization(this.store, auth, 'project.read', projectId)
		const project = await this.store.project(projectId)
		return {
			revisionId: project.currentRevision,
			files: (await this.store.revision(project.currentRevision)).files.filter((file) => paths.includes(file.path)),
		}
	}

	async apply(auth: AuthContext, projectId: string, baseRevision: string, changes: SourceFile[], plan: Plan, definition?: DataDefinition) {
		const actor = await resolveBoundProjectAuthorization(this.store, auth, 'project.write', projectId)
		await this.store.applyChanges(projectId, baseRevision, changes, plan, actor, definition)
		return this.get(auth, projectId)
	}

	async check(auth: AuthContext, projectId: string, revisionId: string, idempotencyKey: string) {
		const actor = await resolveBoundProjectAuthorization(this.store, auth, 'project.write', projectId)
		const key = idempotencyKeySchema.parse(idempotencyKey)
		const revision = await this.store.revision(revisionId)
		if (revision.projectId !== projectId) throw new BuilderError('Revision not found.', 404)
		return jobView(await this.runtime.check(revision, actor, key))
	}

	async job(auth: AuthContext, projectId: string, jobId: string) {
		await resolveBoundProjectAuthorization(this.store, auth, 'project.read', projectId)
		const operation = await this.store.operation(jobId)
		if (operation.projectId !== projectId || operation.kind !== 'check') throw new BuilderError('Job not found.', 404)
		return { ...jobView(await this.store.job(jobId)), operation: operationView(operation) }
	}

	async operation(auth: AuthContext, projectId: string, operationId: string) {
		await resolveBoundProjectAuthorization(this.store, auth, 'project.read', projectId)
		const hosted = this.lifecycle ? await this.lifecycle.journal.find(operationId) : null
		if (hosted) {
			if (hosted.projectId !== projectId) throw new BuilderError('Operation not found.', 404)
			return hostedOperationView(hosted)
		}
		const operation = await this.store.operation(operationId)
		if (operation.projectId !== projectId) throw new BuilderError('Operation not found.', 404)
		return operationView(operation)
	}

	async cancel(auth: AuthContext, projectId: string, operationId: string) {
		await resolveBoundProjectAuthorization(this.store, auth, 'project.write', projectId)
		if (this.lifecycle && await this.lifecycle.journal.find(operationId)) {
			return hostedOperationView(await this.lifecycle.cancel(projectId, operationId))
		}
		const operation = await this.store.operation(operationId)
		if (operation.projectId !== projectId) throw new BuilderError('Operation not found.', 404)
		return operationView(await this.runtime.cancel(operationId))
	}

	async preview(auth: AuthContext, projectId: string, revisionId: string, idempotencyKey: string) {
		const actor = await resolveBoundProjectAuthorization(this.store, auth, 'project.write', projectId)
		return hostedOperationView(await this.hosted().preview(projectId, revisionId, actor, idempotencyKeySchema.parse(idempotencyKey)))
	}

	async review(auth: AuthContext, projectId: string, revisionId: string, decision: Review['decision'], note: string) {
		const actor = requireInteractiveSession(auth)
		await resolveBoundProjectAuthorization(this.store, auth, 'project.review', projectId)
		return this.store.addReview(projectId, revisionId, decision, note, actor, auth.principal?.label ?? actor)
	}

	private hosted(): HostedBuilderLifecycle {
		if (!this.lifecycle) throw new BuilderError('Hosted preview and private Control delivery are not configured.', 503)
		return this.lifecycle
	}
	async publication(auth: AuthContext, projectId: string, revisionId: string, input: HostedPublicationInput, sourceJwt?: string) {
		await resolveBoundProjectAuthorization(this.store, auth, 'project.pull-request.create', projectId)
		return hostedOperationView(await this.hosted().publication(auth, projectId, revisionId, input, sourceJwt))
	}
	async decideDelivery(auth: AuthContext, projectId: string, revisionId: string, input: HostedDecisionInput, sourceJwt?: string) {
		await resolveBoundProjectAuthorization(
			this.store,
			auth,
			input.action === 'merge' ? 'project.pull-request.merge' : input.action === 'deploy' ? 'project.deploy' : 'project.pull-request.create',
			projectId,
		)
		return hostedOperationView(await this.hosted().decide(auth, projectId, revisionId, input, sourceJwt))
	}
	async publish(auth: AuthContext, projectId: string, revisionId: string, input?: HostedPublishInput, sourceJwt?: string) {
		await resolveBoundProjectAuthorization(this.store, auth, 'project.pull-request.create', projectId)
		const lifecycle = this.hosted()
		if (!input) throw new BuilderError('Publication reference, stable idempotencyKey and live Control decision are required.', 400)
		return hostedOperationView(await lifecycle.publish(auth, projectId, revisionId, input, sourceJwt))
	}
	async pullRequest(auth: AuthContext, projectId: string, revisionId: string, input: HostedPullRequestInput, sourceJwt?: string) {
		await resolveBoundProjectAuthorization(this.store, auth, 'project.pull-request.create', projectId)
		return hostedOperationView(await this.hosted().pullRequest(auth, projectId, revisionId, input, sourceJwt))
	}
	async merge(auth: AuthContext, projectId: string, revisionId: string, input: HostedMergeInput, sourceJwt?: string) {
		await resolveBoundProjectAuthorization(this.store, auth, 'project.pull-request.merge', projectId)
		return hostedOperationView(await this.hosted().merge(auth, projectId, revisionId, input, sourceJwt))
	}
	async deploy(auth: AuthContext, projectId: string, revisionId: string, input: HostedPublishInput, sourceJwt?: string) {
		await resolveBoundProjectAuthorization(this.store, auth, 'project.deploy', projectId)
		return hostedOperationView(await this.hosted().deploy(auth, projectId, revisionId, input, sourceJwt))
	}
	async reconcileLifecycle(auth: AuthContext, projectId: string, operationId: string, sourceJwt?: string) {
		await resolveBoundProjectAuthorization(this.store, auth, 'project.write', projectId)
		return hostedOperationView(await this.hosted().reconcile(auth, projectId, operationId, sourceJwt))
	}
}
