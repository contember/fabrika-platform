import { SqlDeployLocks } from '@fabrika/platform'
import { afterEach, expect, test } from 'bun:test'
import type { Revision } from '../model'
import { type Candidate, type Claim, type PolicyEvidence } from '../persistence/contracts'
import { MemoryBlobs, sqliteHarness } from '../persistence/test-harness'
import { DockerRuntime } from '../runtime'
import type { ExecutionHost } from './host'

const fixtures: ReturnType<typeof sqliteHarness>[] = []
afterEach(() => {
	for (const fixture of fixtures.splice(0)) fixture.sqlite.close()
})
class Host implements ExecutionHost {
	readonly running = new Set<string>()
	readonly events: string[] = []
	failStop = false
	onHealth: (() => Promise<void>) | null = null
	async check(claim: Claim, _revision: Revision, signal: AbortSignal) {
		signal.throwIfAborted()
		this.events.push(`check:${claim.container}`)
		return new TextEncoder().encode('console.log("built")')
	}
	async start(candidate: Candidate, _artifact: Uint8Array, signal: AbortSignal): Promise<void> {
		signal.throwIfAborted()
		this.events.push(`start:${candidate.container}`)
		this.running.add(candidate.container)
	}
	async healthy(container: string, signal: AbortSignal): Promise<boolean> {
		signal.throwIfAborted()
		if (this.onHealth) await this.onHealth()
		return this.running.has(container)
	}
	async stop(container: string): Promise<void> {
		if (this.failStop) throw new Error('Stop not confirmed')
		this.events.push(`stop:${container}`)
		this.running.delete(container)
	}
	async containers(): Promise<string[]> {
		return [...this.running]
	}
}
async function fixture() {
	let now = 1_800_000_000_000
	const fixture = sqliteHarness({}, () => now)
	fixtures.push(fixture)
	const blobs = new MemoryBlobs()
	const host = new Host()
	const runtime = new DockerRuntime({ store: fixture.store, blobs, host, policy: async () => ({ policyId: 'trusted-org', allowed: true }) })
	const project = await fixture.store.createProject('Requests', 'Track requests.', {
		summary: 'Requests.',
		decisions: [],
		acceptance: ['Requests persist.'],
	}, 'creator')
	const revision = await fixture.store.revision(project.currentRevision)
	const job = await runtime.check(revision, 'creator', 'check')
	await runtime.execute({ operationId: job.id })
	return {
		...fixture,
		blobs,
		host,
		runtime,
		project,
		revision,
		job: await fixture.store.job(job.id),
		advance: (ms: number) => {
			now += ms
		},
	}
}

test('check delivery is idempotent and replacement stops the old SQLite writer before starting the new one', async () => {
	const { store, runtime, host, project, revision, job } = await fixture()
	expect(job.status).toBe('passed')
	const count = host.events.length
	await runtime.execute({ operationId: job.id })
	expect(host.events.length).toBe(count)
	const first = await runtime.start(project.id, revision.id, 'preview', 'creator', 'preview-1')
	await runtime.execute({ operationId: first.id })
	const old = await store.runtime(project.id, 'preview')
	if (!old) throw new Error('Expected selected runtime')
	const second = await runtime.start(project.id, revision.id, 'preview', 'creator', 'preview-2')
	await runtime.execute({ operationId: second.id })
	const next = await store.runtime(project.id, 'preview')
	if (!next) throw new Error('Expected replacement runtime')
	expect(host.events.indexOf(`stop:${old.container}`)).toBeLessThan(host.events.indexOf(`start:${next.container}`))
	expect(host.running.size).toBe(1)
})

test('policy is rechecked after health and candidate is persisted before external start', async () => {
	const { store, runtime, host, blobs, project, revision } = await fixture()
	const op = await runtime.start(project.id, revision.id, 'staging', 'creator', 'staging')
	host.onHealth = async () => {
		const page = await store.candidates()
		expect(page.items.some((candidate) => candidate.operationId === op.id)).toBe(true)
		await store.addReview(project.id, revision.id, 'changes_requested', 'Changed policy evidence.', 'person', 'Reviewer')
	}
	const policyRuntime = new DockerRuntime({
		store,
		blobs,
		host,
		policy: async (context) => ({ policyId: 'review-config', allowed: context.review?.decision !== 'changes_requested' }),
	})
	await policyRuntime.execute({ operationId: op.id })
	expect((await store.operation(op.id)).status).toBe('failed')
	expect(await store.runtime(project.id, 'staging')).toBeNull()
	expect(host.running.size).toBe(0)
})

test('cancellation does not become terminal until the host confirms stop', async () => {
	const { store, runtime, host, revision, advance } = await fixture()
	const job = await runtime.check(revision, 'creator', 'cancel')
	await runtime.cancel(job.id)
	host.failStop = true
	await expect(runtime.execute({ operationId: job.id })).rejects.toThrow()
	expect((await store.operation(job.id)).status).toBe('running')
	host.failStop = false
	advance(30_001)
	await runtime.execute({ operationId: job.id })
	expect((await store.operation(job.id)).status).toBe('cancelled')
})

test('a crashed selected attempt is reconciled without starting another writer', async () => {
	const { store, runtime, host, project, revision, job, advance } = await fixture()
	const op = await runtime.start(project.id, revision.id, 'preview', 'creator', 'crash-select')
	const claim = await store.claim(op.id, Bun.randomUUIDv7(), 30_000)
	if (!claim) throw new Error('Expected claim')
	const candidate = await store.persistCandidate(claim, job, await store.selection(project.id, 'preview'))
	await new SqlDeployLocks(store.db, { table: 'builder_deploy_locks', now: store.now }).acquire(`${project.id}:preview`, claim.holder, 30_000)
	host.running.add(candidate.container)
	const evidence: PolicyEvidence = {
		id: Bun.randomUUIDv7(),
		operationId: op.id,
		fence: claim.fence,
		policyId: 'trusted-org',
		currentRevision: revision.id,
		reviewId: null,
		allowed: true,
		evaluatedAt: project.createdAt,
	}
	await store.savePolicyEvidence(evidence)
	await store.select(claim, candidate, evidence)
	advance(30_001)
	await runtime.execute({ operationId: op.id })
	expect((await store.operation(op.id)).status).toBe('passed')
	expect(host.running).toEqual(new Set([candidate.container]))
	expect(host.events.some((event) => event.startsWith('start:'))).toBe(false)
})

test('expired crash recovery has a bounded terminal failure and removes orphan attempts', async () => {
	const { store, runtime, host, revision, advance } = await fixture()
	const job = await runtime.check(revision, 'creator', 'crash-before-exec')
	for (let i = 0; i < store.limits.maxAttempts; i++) {
		const claim = await store.claim(job.id, Bun.randomUUIDv7(), 30_000)
		if (!claim) throw new Error('Expected claim')
		host.running.add(claim.container)
		advance(30_001)
	}
	await runtime.execute({ operationId: job.id })
	expect((await store.operation(job.id)).status).toBe('failed')
	expect(host.running.size).toBe(0)
})
