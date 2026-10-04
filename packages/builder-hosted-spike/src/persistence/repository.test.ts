import { afterEach, expect, test } from 'bun:test'
import { SqlDeployLocks } from '../../../platform/src/deploy-locks-sql'
import type { Plan } from '../model'
import { builderRestoreHasNoReplays, exportBuilderBackup, restoreBuilderBackup } from './backup'
import { type Claim, type QueueMessage } from './contracts'
import { MemoryBlobs, sqliteHarness } from './test-harness'

const plan: Plan = { summary: 'Track requests.', decisions: ['SQLite storage.'], acceptance: ['Requests persist.'] }
const harnesses: ReturnType<typeof sqliteHarness>[] = []
afterEach(() => {
	for (const item of harnesses.splice(0)) item.sqlite.close()
})
function harness(limits: Parameters<typeof sqliteHarness>[0] = {}, now: () => number = Date.now) {
	const item = sqliteHarness(limits, now)
	harnesses.push(item)
	return item
}
function requiredClaim(claim: Claim | null): Claim {
	if (!claim) throw new Error('Expected claim')
	return claim
}

test('acceptance is durable, retries return the same ID, and differing inputs reject the key', async () => {
	const { store } = harness()
	const project = await store.createProject('Requests', 'Track requests.', plan, 'creator')
	const input = { projectId: project.id, revisionId: project.currentRevision, kind: 'check', actor: 'creator', idempotencyKey: 'request-1' }
	const first = await store.accept({ ...input, kind: 'check' })
	expect((await store.accept({ ...input, kind: 'check' })).id).toBe(first.id)
	await expect(store.accept({ ...input, kind: 'preview' })).rejects.toThrow('different input')
	const messages: QueueMessage[] = []
	await expect(store.dispatch({
		send: async (message) => {
			messages.push(message)
			throw new Error('Crash after send')
		},
	})).rejects.toThrow()
	expect(
		await store.dispatch({
			send: async (message) => {
				messages.push(message)
			},
		}),
	).toBe(1)
	expect(messages).toEqual([{ operationId: first.id }, { operationId: first.id }])
	expect((await store.projects({ limit: 1 })).items).toEqual([project])
})

test('revision CAS, immutable source and exact plan-inclusive digest survive concurrent edits', async () => {
	const { store } = harness()
	const project = await store.createProject('Requests', 'Track requests.', plan, 'creator')
	const first = await store.revision(project.currentRevision)
	const results = await Promise.allSettled([
		store.applyChanges(project.id, first.id, [], { ...plan, decisions: ['Different plan.'] }, 'coder'),
		store.applyChanges(project.id, first.id, [{ path: 'src/app.ts', content: 'stale' }], plan, 'coder'),
	])
	expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
	expect(await store.revision(first.id)).toEqual(first)
	expect((await store.revision((await store.project(project.id)).currentRevision)).digest).not.toBe(first.digest)
})

test('stale attempts cannot renew or finish, and artifact digest verification precedes passed status', async () => {
	let now = 1_800_000_000_000
	const { store } = harness({}, () => now)
	const blobs = new MemoryBlobs()
	const project = await store.createProject('Requests', 'Track requests.', plan, 'creator')
	const op = await store.accept({
		projectId: project.id,
		revisionId: project.currentRevision,
		kind: 'check',
		actor: 'creator',
		idempotencyKey: 'check',
	})
	const first = requiredClaim(await store.claim(op.id, Bun.randomUUIDv7(), 1_000))
	now += 1_001
	const second = requiredClaim(await store.claim(op.id, Bun.randomUUIDv7(), 1_000))
	expect(second.fence).toBe(first.fence + 1)
	expect(await store.heartbeat(first, 1_000)).toBe(false)
	await expect(store.finish(first, 'failed', 'Old worker.')).rejects.toThrow('rejected')
	const bytes = new TextEncoder().encode('console.log("built")')
	const artifact = await store.reserveArtifact(second, bytes)
	await blobs.put(artifact.key, 'wrong')
	await expect(store.finishCheck(second, blobs, artifact.id)).rejects.toThrow('mismatch')
	expect((await store.operation(op.id)).status).toBe('running')
	await blobs.put(artifact.key, new Uint8Array(bytes).buffer)
	await store.finishCheck(second, blobs, artifact.id)
	expect((await store.checkedJob(project.id, project.currentRevision)).artifact).toBe(artifact.id)
})

test('quota misses roll back acceptance and source writes, including multibyte source', async () => {
	const { store } = harness({ maxProjects: 1, maxActiveOperations: 1, maxSourceBytes: 20_000, maxArtifactBytes: 2 })
	const project = await store.createProject('Requests', 'Track requests.', plan, 'creator')
	await expect(store.createProject('More', 'Track more.', plan, 'creator')).rejects.toThrow('quota')
	await expect(store.applyChanges(project.id, project.currentRevision, [{ path: 'src/app.ts', content: '😀'.repeat(7_000) }], plan, 'coder')).rejects
		.toThrow('quota')
	expect((await store.project(project.id)).currentRevision).toBe(project.currentRevision)
	const op = await store.accept({ projectId: project.id, revisionId: project.currentRevision, kind: 'check', actor: 'creator', idempotencyKey: '1' })
	await expect(store.accept({ projectId: project.id, revisionId: project.currentRevision, kind: 'check', actor: 'creator', idempotencyKey: '2' }))
		.rejects.toThrow('quota')
	const claim = requiredClaim(await store.claim(op.id, Bun.randomUUIDv7(), 30_000))
	await expect(store.reserveArtifact(claim, new Uint8Array([1, 2, 3]))).rejects.toThrow('quota')
	await store.requestCancel(op.id)
	await expect(store.finish(claim, 'passed', 'Cannot ignore cancel.')).rejects.toThrow('rejected')
	await expect(store.finish(claim, 'cancelled', 'Stop is not confirmed.')).rejects.toThrow('rejected')
	await store.markStopped(claim)
	await store.finish(claim, 'cancelled', 'External stop confirmed by worker.')
	expect(
		(await store.accept({ projectId: project.id, revisionId: project.currentRevision, kind: 'check', actor: 'creator', idempotencyKey: '2' })).status,
	).toBe('queued')
})

test('backup validates inventory before restore and isolates restored pending operations from replay', async () => {
	const source = harness()
	const target = harness()
	const blobs = new MemoryBlobs()
	const restoredBlobs = new MemoryBlobs()
	const project = await source.store.createProject('Requests', 'Track requests.', plan, 'creator')
	await source.store.addReview(project.id, project.currentRevision, 'changes_requested', 'Improve form.', 'reviewer', 'Reviewer')
	const op = await source.store.accept({
		projectId: project.id,
		revisionId: project.currentRevision,
		kind: 'check',
		actor: 'creator',
		idempotencyKey: 'pending',
	})
	const backup = await exportBuilderBackup(source.store, blobs, 'sqlite')
	await expect(
		restoreBuilderBackup(target.store, restoredBlobs, {
			...backup,
			revisions: backup.revisions.map((revision) => ({ ...revision, digest: '0'.repeat(64) })),
		}),
	).rejects.toThrow('digest')
	expect((await target.store.projects()).items).toHaveLength(0)
	await restoreBuilderBackup(target.store, restoredBlobs, backup)
	expect(await target.store.project(project.id)).toEqual(project)
	expect((await target.store.reviews(project.id)).items[0]?.note).toBe('Improve form.')
	expect((await target.store.operation(op.id)).status).toBe('failed')
	expect(await builderRestoreHasNoReplays(target.db)).toBe(true)
	expect(
		await target.store.dispatch({
			send: async () => {
				throw new Error('Must not replay')
			},
		}),
	).toBe(0)
})

test('selection CAS rejects concurrent candidates and changed review policy evidence', async () => {
	const { store } = harness()
	const blobs = new MemoryBlobs()
	const project = await store.createProject('Requests', 'Track requests.', plan, 'creator')
	const check = await store.accept({
		projectId: project.id,
		revisionId: project.currentRevision,
		kind: 'check',
		actor: 'creator',
		idempotencyKey: 'check',
	})
	const checked = requiredClaim(await store.claim(check.id, Bun.randomUUIDv7(), 30_000))
	const bytes = new Uint8Array([1, 2, 3])
	const artifact = await store.reserveArtifact(checked, bytes)
	await blobs.put(artifact.key, new Uint8Array(bytes).buffer)
	await store.finishCheck(checked, blobs, artifact.id)
	const job = await store.job(check.id)
	const first = await store.accept({
		projectId: project.id,
		revisionId: project.currentRevision,
		kind: 'preview',
		actor: 'creator',
		idempotencyKey: 'first',
	})
	const second = await store.accept({
		projectId: project.id,
		revisionId: project.currentRevision,
		kind: 'preview',
		actor: 'creator',
		idempotencyKey: 'second',
	})
	const a = requiredClaim(await store.claim(first.id, Bun.randomUUIDv7(), 30_000))
	const b = requiredClaim(await store.claim(second.id, Bun.randomUUIDv7(), 30_000))
	const locks = new SqlDeployLocks(store.db, { table: 'builder_deploy_locks', now: store.now })
	const key = `${project.id}:preview`
	await locks.acquire(key, a.holder, 30_000)
	const snapshot = await store.selection(project.id, 'preview')
	const ca = await store.persistCandidate(a, job, snapshot)
	const cb = await store.persistCandidate(b, job, snapshot)
	const ea = {
		id: Bun.randomUUIDv7(),
		operationId: a.operationId,
		fence: a.fence,
		policyId: 'trusted-org',
		currentRevision: project.currentRevision,
		reviewId: null,
		allowed: true,
		evaluatedAt: project.createdAt,
	}
	const eb = { ...ea, id: Bun.randomUUIDv7(), operationId: b.operationId, fence: b.fence }
	await store.savePolicyEvidence(ea)
	await store.savePolicyEvidence(eb)
	await store.select(a, ca, ea)
	await locks.release(key, a.holder)
	await expect(store.finishRuntime(a, ca, ea)).rejects.toThrow('rejected')
	await locks.acquire(key, b.holder, 30_000)
	await expect(store.select(b, cb, eb)).rejects.toThrow('Concurrent')
	expect((await store.selection(project.id, 'preview')).candidate?.id).toBe(ca.id)
	await store.addReview(project.id, project.currentRevision, 'changes_requested', 'New evidence.', 'person', 'Reviewer')
	await store.clearSelection(b, ca)
	const third = await store.accept({
		projectId: project.id,
		revisionId: project.currentRevision,
		kind: 'preview',
		actor: 'creator',
		idempotencyKey: 'third',
	})
	const c = requiredClaim(await store.claim(third.id, Bun.randomUUIDv7(), 30_000))
	await locks.release(key, b.holder)
	await locks.acquire(key, c.holder, 30_000)
	const changedCandidate = await store.persistCandidate(c, job, await store.selection(project.id, 'preview'))
	const ec = { ...ea, id: Bun.randomUUIDv7(), operationId: c.operationId, fence: c.fence }
	await store.savePolicyEvidence(ec)
	await expect(store.select(c, changedCandidate, ec)).rejects.toThrow('Concurrent')
})

test('verified artifact restore retains bindings, and retention frees quota without leaving a passed check', async () => {
	const { store } = harness({ maxArtifactBytes: 3 })
	const target = harness()
	const rejectedTarget = harness()
	const blobs = new MemoryBlobs()
	const project = await store.createProject('Requests', 'Track requests.', plan, 'creator')
	const op = await store.accept({
		projectId: project.id,
		revisionId: project.currentRevision,
		kind: 'check',
		actor: 'creator',
		idempotencyKey: 'first',
	})
	const claim = requiredClaim(await store.claim(op.id, Bun.randomUUIDv7(), 30_000))
	const bytes = new Uint8Array([1, 2, 3])
	const artifact = await store.reserveArtifact(claim, bytes)
	await blobs.put(artifact.key, new Uint8Array(bytes).buffer)
	await store.finishCheck(claim, blobs, artifact.id)
	const backup = await exportBuilderBackup(store, blobs, 'sqlite')
	const restoredBlobs = new MemoryBlobs()
	await expect(
		restoreBuilderBackup(rejectedTarget.store, new MemoryBlobs(), {
			...backup,
			artifacts: backup.artifacts.map((item) => ({ ...item, base64: 'BAUG' })),
		}),
	).rejects.toThrow('inventory')
	expect((await rejectedTarget.store.projects()).items).toHaveLength(0)
	await restoreBuilderBackup(target.store, restoredBlobs, backup)
	expect(await target.store.readArtifact(restoredBlobs, artifact.id)).toEqual(bytes)
	expect((await target.store.checkedJob(project.id, project.currentRevision)).artifact).toBe(artifact.id)
	expect(await store.retireArtifact(blobs, artifact.id, new Date(store.now() + 1_000).toISOString())).toBe(true)
	expect((await store.job(op.id)).status).toBe('failed')
	await expect(store.checkedJob(project.id, project.currentRevision)).rejects.toThrow('exact revision')
	const next = await store.accept({
		projectId: project.id,
		revisionId: project.currentRevision,
		kind: 'check',
		actor: 'creator',
		idempotencyKey: 'next',
	})
	expect((await store.reserveArtifact(requiredClaim(await store.claim(next.id, Bun.randomUUIDv7(), 30_000)), bytes)).bytes).toBe(3)
})
