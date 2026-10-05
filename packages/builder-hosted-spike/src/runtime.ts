import type { BlobStore, DeployLocks, JobQueue } from '@fabrika/platform'
import { SqlDeployLocks } from '@fabrika/platform'
import { PostgresJobConsumer, PostgresJobQueue } from '@fabrika/platform-node'
import { setTimeout as sleep } from 'node:timers/promises'
import type { ExecutionHost } from './execution/host'
import { BuilderError, type Job, type Project, type Review, type Revision } from './model'
import { type Candidate, type Claim, type Operation, type PolicyEvidence, type QueueMessage, queueMessageSchema } from './persistence/contracts'
import type { SqlBuilderStore } from './persistence/repository'

export interface ActivationContext {
	operation: Operation
	project: Project
	revision: Revision
	job: Job
	review: Review | null
}
export interface PolicyDecision {
	policyId: string
	allowed: boolean
}
export type ActivationPolicy = (context: ActivationContext, signal: AbortSignal) => Promise<PolicyDecision>
export interface DockerRuntimeOptions {
	store: SqlBuilderStore
	blobs: BlobStore
	host: ExecutionHost
	policy: ActivationPolicy
	leaseMs?: number
	maxOperationAgeMs?: number
}

export class DockerRuntime {
	readonly store: SqlBuilderStore
	private readonly blobs: BlobStore
	private readonly host: ExecutionHost
	private readonly policy: ActivationPolicy
	private readonly locks: DeployLocks
	readonly leaseMs: number
	readonly maxOperationAgeMs: number
	constructor(options: DockerRuntimeOptions) {
		this.store = options.store
		this.blobs = options.blobs
		this.host = options.host
		this.policy = options.policy
		this.locks = new SqlDeployLocks(this.store.db, { table: 'builder_deploy_locks', now: this.store.now })
		this.leaseMs = options.leaseMs ?? 30_000
		this.maxOperationAgeMs = options.maxOperationAgeMs ?? 3_600_000
		if (this.leaseMs < 3_000 || this.leaseMs > 300_000 || this.maxOperationAgeMs < this.leaseMs) {
			throw new BuilderError('Invalid runtime lease configuration', 400)
		}
	}

	async check(revision: Revision, actor: string, idempotencyKey: string): Promise<Job> {
		const operation = await this.store.accept({ projectId: revision.projectId, revisionId: revision.id, kind: 'check', actor, idempotencyKey })
		return this.store.job(operation.id)
	}
	async start(projectId: string, revisionId: string, kind: Candidate['kind'], actor: string, idempotencyKey: string): Promise<Operation> {
		return this.store.accept({ projectId, revisionId, kind, actor, idempotencyKey })
	}
	async cancel(operationId: string): Promise<Operation> {
		return this.store.requestCancel(operationId)
	}

	/** The queue handler owns this promise until execution and the heartbeat both settle. */
	async execute(message: QueueMessage): Promise<void> {
		const operation = await this.store.operation(queueMessageSchema.parse(message).operationId)
		if (operation.status !== 'queued' && operation.status !== 'running') return
		const holder = Bun.randomUUIDv7()
		const key = `${operation.projectId}:${operation.kind === 'check' ? 'check' : operation.kind}`
		if (!(await this.locks.acquire(key, holder, this.leaseMs))) throw new BuilderError('Execution target has a live lease')
		let claim: Claim | null = null
		try {
			claim = await this.store.claim(operation.id, holder, this.leaseMs)
			if (!claim) return
			const execution = new AbortController()
			const heartbeatDone = new AbortController()
			const heartbeat = this.heartbeat(claim, key, execution, heartbeatDone.signal)
			try {
				await this.run(claim, execution.signal)
			} finally {
				heartbeatDone.abort()
				await heartbeat
			}
		} finally {
			await this.locks.release(key, holder)
		}
	}
	private async heartbeat(claim: Claim, key: string, execution: AbortController, done: AbortSignal): Promise<void> {
		try {
			while (!done.aborted) {
				await sleep(Math.floor(this.leaseMs / 3), undefined, { signal: done })
				if (this.store.now() - Date.parse(claim.operation.createdAt) >= this.maxOperationAgeMs) {
					execution.abort()
					return
				}
				const [target, operation] = await Promise.all([this.locks.renew(key, claim.holder, this.leaseMs), this.store.heartbeat(claim, this.leaseMs)])
				if (!target || !operation || (await this.store.operation(claim.operationId)).cancelRequested) {
					execution.abort()
					return
				}
			}
		} catch {
			if (!done.aborted) execution.abort()
		}
	}
	private async stopAttempt(claim: Claim): Promise<void> {
		await this.host.stop(claim.container)
		await this.store.markStopped(claim)
	}
	private async run(claim: Claim, signal: AbortSignal): Promise<void> {
		let selected = false
		try {
			const selection = claim.operation.kind === 'check' ? null : await this.store.selection(claim.operation.projectId, claim.operation.kind)
			const recovered = selection?.candidate?.operationId === claim.operationId ? selection.candidate : null
			for (const attempt of await this.store.attempts(claim.operationId)) {
				if (attempt.container !== recovered?.container && attempt.fence !== claim.fence && !attempt.stopped) {
					await this.host.stop(attempt.container)
					await this.store.markStopped(attempt)
				}
			}
			const current = await this.store.operation(claim.operationId)
			if (current.cancelRequested) {
				if (recovered) await this.stopSelected(claim, recovered)
				await this.stopAttempt(claim)
				await this.store.finish(claim, 'cancelled', 'Cancelled after confirmed external stop.')
				return
			}
			if (
				claim.operation.attempts > this.store.limits.maxAttempts || this.store.now() - Date.parse(claim.operation.createdAt) > this.maxOperationAgeMs
			) {
				if (recovered) await this.stopSelected(claim, recovered)
				await this.stopAttempt(claim)
				await this.store.finish(claim, 'failed', 'Execution recovery budget exhausted.')
				return
			}
			if (recovered) {
				selected = true
				await this.evaluate(claim, signal)
				if (!(await this.host.healthy(recovered.container, signal))) throw new BuilderError('Selected runtime requires recovery')
				const activation = await this.evaluate(claim, signal)
				await this.stopAttempt(claim)
				await this.store.finishRuntime(claim, recovered, activation.evidence)
				return
			}
			if (claim.operation.kind === 'check') {
				const artifact = await this.host.check(claim, await this.store.revision(claim.operation.revisionId), signal)
				await this.stopAttempt(claim)
				if (!artifact) {
					await this.store.finish(claim, 'failed', 'Offline checks failed.')
					return
				}
				const binding = await this.store.reserveArtifact(claim, artifact)
				await this.blobs.put(binding.key, new Uint8Array(artifact).buffer)
				await this.store.finishCheck(claim, this.blobs, binding.id)
				return
			}
			if (!selection) throw new BuilderError('Selection snapshot missing')
			const context = await this.evaluate(claim, signal)
			if (!context.job.artifact) throw new BuilderError('Checked artifact missing')
			const bytes = await this.store.readArtifact(this.blobs, context.job.artifact)
			// Writable application state has exactly one writer. A failed replacement can leave downtime.
			if (selection.candidate) {
				await this.host.stop(selection.candidate.container)
				await this.store.markContainerStopped(selection.candidate.container)
				await this.store.clearSelection(claim, selection.candidate)
				await this.store.stopCandidate(selection.candidate)
			}
			const candidate = await this.store.persistCandidate(
				claim,
				context.job,
				await this.store.selection(claim.operation.projectId, claim.operation.kind),
			)
			if (!(await this.store.stillHeld(claim))) throw new BuilderError('Lease lost before external start')
			signal.throwIfAborted()
			await this.host.start(candidate, bytes, signal)
			if (!(await this.host.healthy(candidate.container, signal))) throw new BuilderError('Candidate health failed')
			const activation = await this.evaluate(claim, signal)
			signal.throwIfAborted()
			await this.store.select(claim, candidate, activation.evidence)
			selected = true
			await this.store.finishRuntime(claim, candidate, activation.evidence)
		} catch {
			if (!selected) await this.stopAttempt(claim)
			const current = await this.store.operation(claim.operationId)
			if (!(await this.store.stillHeld(claim))) throw new BuilderError('Execution lease lost; recovery will reconcile')
			if (current.cancelRequested) {
				if (claim.operation.kind !== 'check') {
					const { candidate } = await this.store.selection(claim.operation.projectId, claim.operation.kind)
					if (candidate?.operationId === claim.operationId) await this.stopSelected(claim, candidate)
				}
				await this.stopAttempt(claim)
				await this.store.finish(claim, 'cancelled', 'Cancelled after confirmed external stop.')
				return
			}
			if (selected && claim.operation.kind !== 'check') {
				const { candidate } = await this.store.selection(claim.operation.projectId, claim.operation.kind)
				if (candidate?.operationId === claim.operationId) await this.stopSelected(claim, candidate)
				await this.stopAttempt(claim)
			}
			await this.store.finish(claim, 'failed', 'Execution failed. Inspect host availability and source; no process output was retained.')
		}
	}
	private async stopSelected(claim: Claim, candidate: Candidate): Promise<void> {
		await this.host.stop(candidate.container)
		await this.store.markContainerStopped(candidate.container)
		await this.store.clearSelection(claim, candidate)
		await this.store.stopCandidate(candidate)
	}
	private async evaluate(claim: Claim, signal: AbortSignal): Promise<ActivationContext & { evidence: PolicyEvidence }> {
		const project = await this.store.project(claim.operation.projectId)
		const revision = await this.store.revision(claim.operation.revisionId)
		const job = await this.store.checkedJob(project.id, revision.id)
		const review = await this.store.latestReview(project.id, revision.id)
		const context: ActivationContext = { operation: await this.store.operation(claim.operationId), project, revision, job, review }
		signal.throwIfAborted()
		const decision = await this.policy(context, signal)
		signal.throwIfAborted()
		const evidence: PolicyEvidence = {
			id: Bun.randomUUIDv7(),
			operationId: claim.operationId,
			fence: claim.fence,
			policyId: decision.policyId,
			currentRevision: project.currentRevision,
			reviewId: review?.id ?? null,
			allowed: decision.allowed,
			evaluatedAt: new Date(this.store.now()).toISOString(),
		}
		await this.store.savePolicyEvidence(evidence)
		if (!decision.allowed) throw new BuilderError('Activation policy denied')
		return { ...context, evidence }
	}

	/** Run only while execution consumers are stopped and their leases have expired. */
	async reconcile(): Promise<void> {
		const selected = new Set<string>()
		let after = ''
		do {
			const page = await this.store.candidates({ after })
			for (const candidate of page.items) {
				const desired = await this.store.selection(candidate.projectId, candidate.kind)
				const operation = await this.store.operation(candidate.operationId)
				if (desired.candidate?.id === candidate.id && operation.status !== 'cancelled' && operation.status !== 'failed') {
					selected.add(candidate.container)
					if (!(await this.host.healthy(candidate.container, AbortSignal.timeout(15_000)))) {
						await this.start(candidate.projectId, candidate.revisionId, candidate.kind, 'system:reconcile', `recover:${candidate.id}`)
					}
				} else {
					await this.host.stop(candidate.container)
					await this.store.stopCandidate(candidate)
				}
			}
			after = page.next ?? ''
		} while (after)
		for (const container of await this.host.containers()) if (!selected.has(container)) await this.host.stop(container)
	}
}

export function createBuilderConsumer(runtime: DockerRuntime): {
	queue: PostgresJobQueue<QueueMessage>
	consumer: PostgresJobConsumer<QueueMessage>
	dispatch: () => Promise<number>
} {
	const queue = new PostgresJobQueue<QueueMessage>(runtime.store.db, { queue: 'builder', maxAttempts: 5 })
	const consumer = new PostgresJobConsumer(queue, {
		decode: (value) => queueMessageSchema.parse(value),
		handler: (job) => runtime.execute(job.payload),
		visibilityTimeoutMs: runtime.maxOperationAgeMs + runtime.leaseMs,
		onError: () => console.warn('Builder execution deferred.'),
		onAbandoned: () => console.warn('Builder queue delivery exhausted; durable outbox will redispatch.'),
	})
	return { queue, consumer, dispatch: () => runtime.store.dispatch(queue) }
}

export async function dispatchBuilderOutbox(runtime: DockerRuntime, queue: JobQueue<QueueMessage>): Promise<number> {
	return runtime.store.dispatch(queue)
}
