import { uuidv7 } from '@fabrika/auth-core'
import { type BlobStore, SqlDeployLocks } from '@fabrika/platform'
import type { ExecutionAccess, ExecutionInput, ExecutionProvider, ProviderEnvelope } from '@fabrika/provider-contract'
import { setTimeout as sleep } from 'node:timers/promises'
import { z } from 'zod'
import { BuilderError, type Job, type Revision } from './model'
import {
	CHECK_RECIPE,
	digestSchema,
	type ExecutionAttemptRecord,
	executionAttemptSchema,
	type ExecutionClaim,
	executionHandleSchema,
	executionIdentity,
	type Operation,
	parseProviderEnvelope,
	type QueueMessage,
	queueMessageSchema,
	RECIPE_DIGEST,
	sha256,
	validateRevision,
} from './persistence/contracts'
import type { SqlBuilderStore } from './persistence/repository'

const observationSchema = z.object({
	state: z.enum(['prepared', 'pending', 'running', 'succeeded', 'failed', 'stopped', 'unknown']),
	health: z.enum(['pending', 'healthy', 'unhealthy']).nullable(),
	artifact: z.object({
		digest: digestSchema,
		revisionDigest: digestSchema,
		recipeDigest: digestSchema,
		executionProvider: z.string().min(1).max(100),
		format: z.string().min(1).max(100),
		bytes: z.number().int().min(1).max(1_000_000),
	}).strict().nullable(),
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

export interface BuilderExecutionRuntimeOptions {
	store: SqlBuilderStore
	blobs: BlobStore
	execution: ExecutionProvider
	installationId: string
	target: ProviderEnvelope
	leaseMs?: number
	maxOperationAgeMs?: number
}

export class BuilderExecutionRuntime {
	readonly store: SqlBuilderStore
	readonly leaseMs: number
	readonly maxOperationAgeMs: number
	private readonly blobs: BlobStore
	private readonly execution: ExecutionProvider
	private readonly installationId: string
	private readonly target: ProviderEnvelope
	private readonly locks: SqlDeployLocks

	constructor(options: BuilderExecutionRuntimeOptions) {
		this.store = options.store
		this.blobs = options.blobs
		this.execution = options.execution
		this.installationId = z.string().min(1).max(100).parse(options.installationId)
		this.target = parseProviderEnvelope(options.target)
		if (this.target.provider !== this.execution.id) throw new BuilderError('Execution target provider mismatch', 400)
		this.leaseMs = z.number().int().min(3_000).max(300_000).parse(options.leaseMs ?? 30_000)
		this.maxOperationAgeMs = z.number().int().min(this.leaseMs).parse(options.maxOperationAgeMs ?? 3_600_000)
		this.locks = new SqlDeployLocks(this.store.db, { table: 'builder_deploy_locks', now: this.store.now })
	}

	async check(value: Revision, actor: string, idempotencyKey: string): Promise<Job> {
		const revision = validateRevision(value)
		const stored = await this.store.revision(revision.id)
		if (stored.projectId !== revision.projectId || stored.digest !== revision.digest) throw new BuilderError('Stored revision binding mismatch', 400)
		const operation = await this.store.accept({ projectId: revision.projectId, revisionId: revision.id, kind: 'check', actor, idempotencyKey })
		return this.store.job(operation.id)
	}
	async start(_projectId: string, _revisionId: string, _kind: 'preview' | 'staging', _actor: string, _idempotencyKey: string): Promise<Operation> {
		throw new BuilderError('Preview and staging require trusted preview, data provisioning, and Control integration.', 503)
	}
	async cancel(operationId: string): Promise<Operation> {
		return this.store.requestCancel(operationId)
	}

	async execute(message: QueueMessage): Promise<void> {
		const operation = await this.store.operation(queueMessageSchema.parse(message).operationId)
		if (operation.status !== 'queued' && operation.status !== 'running') return
		if (operation.kind !== 'check') throw new BuilderError('Preview and staging execution is unavailable.', 503)
		const key = `${operation.projectId}:check`
		const holder = uuidv7()
		if (!await this.locks.acquire(key, holder, this.leaseMs)) throw this.deferred()
		try {
			const claim = await this.store.claimExecution({
				operationId: operation.id,
				holder,
				ttlMs: this.leaseMs,
				installationId: this.installationId,
				target: this.target,
			})
			if (!claim) return
			const execution = new AbortController()
			const ownership = new AbortController()
			const done = new AbortController()
			const heartbeat = this.heartbeat(claim, key, execution, ownership, done.signal)
			try {
				await this.run(claim, execution, ownership.signal)
			} catch {
				throw this.deferred()
			} finally {
				done.abort()
				await heartbeat
			}
		} finally {
			await this.locks.release(key, holder)
		}
	}
	private deferred(): BuilderError {
		return new BuilderError('Execution requires durable recovery; unresolved provider state remains non-terminal.', 503)
	}
	private async heartbeat(
		claim: ExecutionClaim,
		key: string,
		execution: AbortController,
		ownership: AbortController,
		done: AbortSignal,
	): Promise<void> {
		try {
			while (!done.aborted) {
				await sleep(Math.floor(this.leaseMs / 3), undefined, { signal: done })
				const [target, operation] = await Promise.all([this.locks.renew(key, claim.holder, this.leaseMs), this.store.heartbeat(claim, this.leaseMs)])
				if (!target || !operation) {
					ownership.abort()
					execution.abort()
					return
				}
				if ((await this.store.operation(claim.operationId)).cancelRequested || this.expired(claim)) execution.abort()
			}
		} catch {
			if (!done.aborted) {
				ownership.abort()
				execution.abort()
			}
		}
	}
	private expired(claim: ExecutionClaim): boolean {
		return this.store.now() - Date.parse(claim.operation.createdAt) >= this.maxOperationAgeMs
	}
	private access(claim: ExecutionClaim, signal: AbortSignal, cleanup: boolean): ExecutionAccess {
		return {
			signal,
			assertCurrent: async () => {
				signal.throwIfAborted()
				if (!await this.store.stillHeld(claim)) throw this.deferred()
				const row = await this.store.db.prepare('SELECT lock_key FROM builder_deploy_locks WHERE lock_key = ? AND holder = ? AND expires_at > ?')
					.bind(`${claim.operation.projectId}:check`, claim.holder, this.store.now()).first()
				if (!row || (!cleanup && (await this.store.operation(claim.operationId)).cancelRequested)) throw this.deferred()
			},
		}
	}
	private validateAttempt(claim: ExecutionClaim, attempt: ExecutionAttemptRecord): void {
		if (
			attempt.installationId !== this.installationId || attempt.operationId !== claim.operationId || attempt.projectId !== claim.operation.projectId
			|| attempt.revisionId !== claim.operation.revisionId || attempt.revisionDigest !== claim.attempt.revisionDigest
			|| attempt.target.provider !== this.execution.id || (attempt.handle !== null && attempt.handle.provider !== this.execution.id)
		) throw this.deferred()
	}
	private async prepare(claim: ExecutionClaim, attempt: ExecutionAttemptRecord, ownership: AbortSignal): Promise<ExecutionAttemptRecord> {
		await this.access(claim, ownership, true).assertCurrent()
		const handle = executionHandleSchema.parse(await this.execution.prepare({ attempt: executionIdentity(attempt), target: attempt.target }))
		return this.store.persistExecutionHandle(claim, attempt, handle)
	}
	private async stop(claim: ExecutionClaim, attempt: ExecutionAttemptRecord, ownership: AbortSignal): Promise<void> {
		const access = this.access(claim, AbortSignal.any([ownership, AbortSignal.timeout(15_000)]), true)
		await access.assertCurrent()
		if (attempt.handle && await this.execution.stop(attempt.handle, access) !== 'confirmed') throw this.deferred()
		await access.assertCurrent()
		await this.store.markExecutionStopped(claim, attempt)
	}
	private async capture(
		claim: ExecutionClaim,
		attempt: ExecutionAttemptRecord,
		observation: z.infer<typeof observationSchema>,
		signal: AbortSignal,
	): Promise<ExecutionAttemptRecord> {
		const metadata = observation.artifact
		if (
			!attempt.handle || !metadata || metadata.executionProvider !== this.execution.id || metadata.format !== 'bun-server-js-v1'
			|| metadata.revisionDigest !== attempt.revisionDigest || metadata.recipeDigest !== RECIPE_DIGEST
		) throw this.deferred()
		await this.access(claim, signal, true).assertCurrent()
		const bytes = await this.execution.readArtifact(attempt.handle, signal)
		if (!(bytes instanceof Uint8Array) || bytes.byteLength !== metadata.bytes || sha256(bytes) !== metadata.digest) throw this.deferred()
		const artifact = await this.store.reserveExecutionArtifact(claim, bytes, this.execution.id)
		return this.store.captureExecutionArtifact(claim, attempt, artifact, bytes)
	}
	private async publish(claim: ExecutionClaim, attempt: ExecutionAttemptRecord, ownership: AbortSignal): Promise<void> {
		if (!attempt.artifactId || !attempt.artifactContent) throw this.deferred()
		await this.access(claim, ownership, true).assertCurrent()
		const artifact = await this.store.artifact(attempt.artifactId)
		const bytes = new Uint8Array(Buffer.from(attempt.artifactContent, 'base64'))
		if (
			Buffer.from(bytes).toString('base64') !== attempt.artifactContent || artifact.operationId !== claim.operationId
			|| artifact.revisionDigest !== attempt.revisionDigest || artifact.executionProvider !== this.execution.id || artifact.format !== 'bun-server-js-v1'
			|| artifact.bytes !== bytes.byteLength || artifact.digest !== sha256(bytes)
		) throw this.deferred()
		const object = await this.blobs.get(artifact.key)
		if (object) {
			await object.body.cancel()
			await this.store.verifyBlob(this.blobs, artifact)
		} else await this.blobs.put(artifact.key, new Uint8Array(bytes).buffer)
		await this.store.finishExecutionCheck(claim, this.blobs, artifact.id, this.execution.id)
	}
	private async cancelled(claim: ExecutionClaim): Promise<boolean> {
		return (await this.store.operation(claim.operationId)).cancelRequested
	}
	private async run(claim: ExecutionClaim, execution: AbortController, ownership: AbortSignal): Promise<void> {
		if (await this.store.unresolvedProjectExecution(claim.operation.projectId, claim.operationId)) {
			throw new BuilderError('Unresolved project execution requires operator-verified recovery.', 503)
		}
		let current = claim.attempt
		let captured: ExecutionAttemptRecord | null = null
		let failed = false
		for (let attempt of await this.store.executionAttempts(claim.operationId)) {
			this.validateAttempt(claim, attempt)
			if (attempt.attemptId === current.attemptId) continue
			if (!attempt.stopped) {
				if (!attempt.handle) attempt = await this.prepare(claim, attempt, ownership)
				if (!attempt.artifactId && !attempt.checkFailed && !await this.cancelled(claim)) {
					if (!attempt.handle) throw this.deferred()
					const observation = observationSchema.parse(await this.execution.inspect(attempt.handle, ownership))
					if (observation.state === 'unknown') throw this.deferred()
					if (observation.state === 'succeeded') attempt = await this.capture(claim, attempt, observation, ownership)
					if (observation.state === 'failed') attempt = await this.store.markExecutionFailed(claim, attempt)
				}
				await this.stop(claim, attempt, ownership)
			}
			if (attempt.artifactId) captured = attempt
			if (attempt.checkFailed) failed = true
		}
		if (await this.cancelled(claim) || captured || failed || this.expired(claim) || claim.operation.attempts > this.store.limits.maxAttempts) {
			await this.stop(claim, current, ownership)
			if (await this.cancelled(claim)) await this.store.finish(claim, 'cancelled', 'Cancelled after confirmed external stop.')
			else if (captured) await this.publish(claim, captured, ownership)
			else {
				await this.store.finish(
					claim,
					'failed',
					failed ? 'Offline checks failed after confirmed cleanup.' : 'Execution recovery budget exhausted after confirmed cleanup.',
				)
			}
			return
		}
		current = await this.prepare(claim, current, ownership)
		if (!current.handle) throw this.deferred()
		const revision = validateRevision(await this.store.revision(claim.operation.revisionId))
		const input: ExecutionInput = {
			kind: 'check',
			recipe: { ...CHECK_RECIPE, network: 'none', uidContract: 'non-root' },
			recipeDigest: RECIPE_DIGEST,
			files: revision.files,
			timeoutMs: Math.min(60_000, Math.max(1_000, this.maxOperationAgeMs - (this.store.now() - Date.parse(claim.operation.createdAt)))),
		}
		const access = this.access(claim, execution.signal, false)
		const handle = current.handle
		await access.assertCurrent()
		try {
			await this.execution.dispatch(handle, input, access)
		} catch {
			// A lost response is evidence to inspect, never permission to redispatch.
		}
		for (;;) {
			if (await this.cancelled(claim)) {
				await this.stop(claim, current, ownership)
				await this.store.finish(claim, 'cancelled', 'Cancelled after confirmed external stop.')
				return
			}
			await this.access(claim, ownership, true).assertCurrent()
			const observation = observationSchema.parse(await this.execution.inspect(handle, ownership))
			if (observation.state === 'unknown' || observation.state === 'prepared') throw this.deferred()
			if (observation.state === 'succeeded') {
				current = await this.capture(claim, current, observation, ownership)
				await this.stop(claim, current, ownership)
				if (await this.cancelled(claim)) await this.store.finish(claim, 'cancelled', 'Cancelled after confirmed external stop.')
				else await this.publish(claim, current, ownership)
				return
			}
			if (observation.state === 'failed' || observation.state === 'stopped' || this.expired(claim)) {
				if (observation.state === 'failed') current = await this.store.markExecutionFailed(claim, current)
				await this.stop(claim, current, ownership)
				await this.store.finish(claim, 'failed', 'Offline checks failed after confirmed cleanup.')
				return
			}
			const renewed = await this.execution.renew(handle, access)
			if (renewed === 'unknown' || renewed === 'expired') throw this.deferred()
			await sleep(100, undefined, { signal: ownership })
		}
	}

	async reconcile(): Promise<void> {
		try {
			await this.reconcileOwned()
		} catch {
			throw new BuilderError('Execution inventory requires operator recovery.', 503)
		}
	}
	private async reconcileOwned(): Promise<void> {
		const known = await this.store.executionAttempts(undefined, this.installationId)
		const byId = new Map(known.map((attempt) => [attempt.attemptId, attempt]))
		let after: string | undefined
		const seen = new Set<string>()
		do {
			const inventory = z.object({
				items: z.array(z.object({ handle: executionHandleSchema, attempt: executionAttemptSchema, observation: observationSchema }).strict()).max(100),
				next: z.string().min(1).max(200).nullable(),
			}).strict().parse(
				await this.execution.inventory({ installationId: this.installationId, limit: 100, ...(after ? { after } : {}) }, AbortSignal.timeout(15_000)),
			)
			for (const item of inventory.items) {
				const handle = executionHandleSchema.parse(item.handle)
				const attempt = byId.get(item.attempt.attemptId)
				if (
					!attempt || handle.provider !== this.execution.id || JSON.stringify(executionIdentity(attempt)) !== JSON.stringify(item.attempt)
					|| (attempt.handle && JSON.stringify(attempt.handle) !== JSON.stringify(handle))
				) {
					throw new BuilderError('Unmatched execution inventory requires operator recovery.', 503)
				}
				const operation = await this.store.operation(attempt.operationId)
				if ((operation.status !== 'queued' && operation.status !== 'running') && !attempt.stopped) throw this.deferred()
				if (attempt.stopped && item.observation.state !== 'stopped') throw this.deferred()
			}
			if (inventory.next !== null) {
				if (seen.has(inventory.next)) throw this.deferred()
				seen.add(inventory.next)
			}
			after = inventory.next ?? undefined
		} while (after)
		for (const operationId of new Set(known.map((attempt) => attempt.operationId))) await this.execute({ operationId })
	}
}
