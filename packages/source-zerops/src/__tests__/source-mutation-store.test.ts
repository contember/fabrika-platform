import type { Database } from 'bun:sqlite'
import { afterEach, expect, test } from 'bun:test'
import { SqlSourceMutationStore } from '../mutation-store'
import { SourceTestDatabase } from './mutation-database'

const databases: Database[] = []
afterEach(() => {
	for (const db of databases.splice(0)) db.close()
})

function testDatabase(): SourceTestDatabase {
	const db = new SourceTestDatabase()
	databases.push(db.sqlite)
	return db
}

test('durable operation identity rejects changed requests and serializes repository mutations across owners', async () => {
	const database = testDatabase()
	const first = new SqlSourceMutationStore(database)
	const second = new SqlSourceMutationStore(database)
	await first.initialize()
	await first.reserve('operation-1', 'repository-1', { actor: 'actor', content: 'a' })
	await expect(second.reserve('operation-1', 'repository-1', { actor: 'actor', content: 'b' })).rejects.toThrow('conflict')
	await expect(second.reserve('operation-2', 'repository-1', { content: 'a' })).rejects.toThrow('busy')
	await first.claim('operation-1', 'worker-1')
	await expect(second.claim('operation-1', 'worker-2')).rejects.toThrow('busy')
	await first.save('operation-1', 'worker-1', 'unknown', null)
	await first.release('operation-1', 'worker-1')
	expect((await second.read('operation-1'))?.state).toBe('unknown')
	await second.claim('operation-1', 'worker-2')
	await second.save('operation-1', 'worker-2', 'complete', 'a'.repeat(40), { commit: 'a'.repeat(40) })
	await second.release('operation-1', 'worker-2')
	await first.reserve('operation-2', 'repository-1', { content: 'b' })
	expect((await first.read('operation-1'))?.receipt).toBe(JSON.stringify({ commit: 'a'.repeat(40) }))
})

test('worker crash requires explicit fenced recovery and retains unknown external intent', async () => {
	const database = testDatabase()
	const store = new SqlSourceMutationStore(database)
	await store.initialize()
	await store.reserve('operation-1', 'repository-1', { author: 'immutable', date: '2026-10-02T00:00:00.000Z' })
	await store.claim('operation-1', 'dead-worker')
	await store.save('operation-1', 'dead-worker', 'unknown', null)
	const restored = new SqlSourceMutationStore(database)
	await expect(restored.claim('operation-1', 'replacement-worker')).rejects.toThrow('busy')
	const recovery = {
		operationId: 'operation-1',
		workerId: 'dead-worker',
		confirmedStoppedWorkerId: 'dead-worker',
		operatorId: 'operator',
		stopEvidenceId: 'container-stop-1',
	}
	await expect(restored.recoverStoppedWorker({ ...recovery, workerId: 'wrong-worker', confirmedStoppedWorkerId: 'wrong-worker' })).rejects.toThrow(
		'conflict',
	)
	await restored.recoverStoppedWorker(recovery)
	expect((await restored.read('operation-1'))?.state).toBe('unknown')
	await restored.claim('operation-1', 'replacement-worker')
	await expect(store.save('operation-1', 'dead-worker', 'complete', null, {})).rejects.toThrow('conflict')
})

test('claim returns current owned state after a reserve snapshot becomes stale', async () => {
	const database = testDatabase()
	const store = new SqlSourceMutationStore(database)
	await store.initialize()
	const snapshot = await store.reserve('operation-1', 'repository-1', { content: 'immutable' })
	await store.claim('operation-1', 'worker-1')
	await store.save('operation-1', 'worker-1', 'unknown', 'a'.repeat(40))
	await store.release('operation-1', 'worker-1')
	const claimed = await store.claim('operation-1', 'worker-2')
	expect(snapshot.state).toBe('intent')
	expect(claimed.state).toBe('unknown')
	expect(claimed.commitSha).toBe('a'.repeat(40))
	expect(claimed.workerId).toBe('worker-2')
})

test('recovery preserves pre-dispatch intent and atomically audits the exact stopped worker', async () => {
	const database = testDatabase()
	const store = new SqlSourceMutationStore(database)
	await store.initialize()
	await store.reserve('operation-1', 'repository-1', { content: 'immutable' })
	await store.claim('operation-1', 'worker-1')
	const recovery = {
		operationId: 'operation-1',
		workerId: 'worker-1',
		confirmedStoppedWorkerId: 'worker-1',
		operatorId: 'operator',
		stopEvidenceId: 'process-exit-1',
	}
	await expect(store.recoverStoppedWorker({ ...recovery, confirmedStoppedWorkerId: 'other' })).rejects.toThrow('forbidden')
	expect((await store.read('operation-1'))?.workerId).toBe('worker-1')
	const receipt = await store.recoverStoppedWorker(recovery)
	expect(receipt.state).toBe('intent')
	expect((await store.read('operation-1'))?.workerId).toBeNull()
	expect(
		await database.prepare(
			'SELECT operation_id, stopped_worker_id, operator_id, stop_evidence_id, prior_state FROM source_mutation_worker_recoveries WHERE audit_id = ?',
		).bind(receipt.auditId).first<unknown>(),
	).toEqual({
		operation_id: 'operation-1',
		stopped_worker_id: 'worker-1',
		operator_id: 'operator',
		stop_evidence_id: 'process-exit-1',
		prior_state: 'intent',
	})
	await expect(store.recoverStoppedWorker(recovery)).rejects.toThrow('conflict')
})

test('audit persistence failure rolls back worker recovery', async () => {
	const database = testDatabase()
	const store = new SqlSourceMutationStore(database)
	await store.initialize()
	await store.reserve('operation-1', 'repository-1', { content: 'immutable' })
	await store.claim('operation-1', 'worker-1')
	database.sqlite.exec(
		`CREATE TRIGGER fail_recovery_audit BEFORE INSERT ON source_mutation_worker_recoveries BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END`,
	)
	await expect(
		store.recoverStoppedWorker({
			operationId: 'operation-1',
			workerId: 'worker-1',
			confirmedStoppedWorkerId: 'worker-1',
			operatorId: 'operator',
			stopEvidenceId: 'process-exit-1',
		}),
	).rejects.toThrow()
	expect((await store.read('operation-1'))?.workerId).toBe('worker-1')
})

test('prepareDispatch requires current ownership and preserves checkpoints, receipt and identity', async () => {
	const database = testDatabase()
	const store = new SqlSourceMutationStore(database)
	await store.initialize()
	await store.reserve('operation', 'repository', { author: 'immutable', timestamp: 1790899200 })
	await store.claim('operation', 'worker')
	await expect(store.prepareDispatch('operation', 'other')).rejects.toThrow('conflict')
	expect((await store.read('operation'))?.state).toBe('intent')
	await store.prepareDispatch('operation', 'worker')
	await store.save('operation', 'worker', 'unknown', 'a'.repeat(40), { checkpoint: 'preserved' })
	const previous = await store.read('operation')
	await store.prepareDispatch('operation', 'worker')
	expect(await store.read('operation')).toEqual(previous)
	await store.save('operation', 'worker', 'complete', 'a'.repeat(40), {})
	await expect(store.prepareDispatch('operation', 'worker')).rejects.toThrow('conflict')
})
