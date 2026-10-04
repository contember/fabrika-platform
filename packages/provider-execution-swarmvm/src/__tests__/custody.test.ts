import type { ExecutionInput } from '@fabrika/provider-contract'
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { SwarmClient } from '../client'
import { CustodyStore, requestDigest } from '../custody'
import { CustodyError, SwarmError } from '../errors'
import { swarmVmMigrationBundle, swarmVmMigrationPlan } from '../migrations'
import { attemptFixture, containerFixture, inputFixture, leaseKey } from './fixtures'
import { TestDatabase } from './sqlite'

const databases: TestDatabase[] = []
const directories: string[] = []
afterEach(() => {
	for (const db of databases.splice(0)) db.sqlite.close()
	for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true })
})

async function setup() {
	const db = new TestDatabase()
	databases.push(db)
	for (const migration of swarmVmMigrationBundle().migrations) db.sqlite.exec(migration.sql)
	const key = await leaseKey()
	let now = 1000
	const options = { db, installationId: 'installation-one', poolBindingId: 'pool-one', leaseKey: key, now: () => now }
	const first = new CustodyStore(options)
	const second = new CustodyStore(options)
	const preparation = { attempt: attemptFixture, target: { poolBindingId: 'pool-one' }, input: inputFixture }
	const handle = await first.prepare(preparation)
	return {
		db,
		first,
		second,
		options,
		handle,
		preparation,
		advanceClock: () => {
			now += 40000000
		},
	}
}

async function category(operation: Promise<unknown>) {
	try {
		await operation
	} catch (error) {
		if (error instanceof CustodyError) return error.category
		throw error
	}
	throw new Error('Expected custody error')
}

describe('immutable local custody', () => {
	test('contract-style preparation is local and cannot admit any mutation before complete input binding', async () => {
		const { first, second, preparation } = await setup()
		const handle = await first.prepare({ attempt: { ...attemptFixture, attemptId: 'unbound-attempt' }, target: preparation.target })
		expect(await first.read(handle)).toMatchObject({ input: null, inputHash: null })
		for (const kind of ['allocate', 'execute', 'renew', 'cleanup']) {
			if (kind !== 'allocate' && kind !== 'execute' && kind !== 'renew' && kind !== 'cleanup') throw new Error('Bad test kind')
			expect(await category(second.admit(handle, kind, 'a'.repeat(64)))).toBe('admission-denied')
		}
		const competingInput = { ...inputFixture, timeoutMs: 2000 }
		const races = await Promise.allSettled([first.bindInput(handle, inputFixture), second.bindInput(handle, competingInput)])
		expect(races.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
		expect(races.filter((result) => result.status === 'rejected')).toHaveLength(1)
		expect((await first.read(handle)).input).toEqual(races[0]?.status === 'fulfilled' ? inputFixture : competingInput)
		const allocation = await second.admit(handle, 'allocate', 'a'.repeat(64))
		await second.closeNotSent(allocation)
		expect(await category(first.bindInput(handle, races[0]?.status === 'fulfilled' ? competingInput : inputFixture))).toBe('input-mismatch')
	})

	test('prepare is deterministic, idempotent, complete, and rejects attempt/input/binding drift', async () => {
		const { first, second, options, handle, preparation } = await setup()
		expect(await second.prepare(preparation)).toEqual(handle)
		expect(await first.read(handle)).toMatchObject({ attempt: attemptFixture, target: preparation.target, input: inputFixture, tombstoned: false })
		const modified: ExecutionInput = { ...inputFixture, timeoutMs: 2000 }
		expect(await category(first.prepare({ ...preparation, input: modified }))).toBe('input-mismatch')
		expect(await category(first.prepare({ ...preparation, attempt: { ...attemptFixture, fence: 2 } }))).toBe('input-mismatch')
		expect(await category(first.prepare({ ...preparation, target: { poolBindingId: 'different-pool' } }))).toBe('binding-mismatch')
		const rebound = new CustodyStore({ ...options, poolBindingId: 'different-pool' })
		expect(await category(rebound.prepare({ ...preparation, target: { poolBindingId: 'different-pool' } }))).toBe('binding-mismatch')
	})

	test('digest is canonical and includes complete preview bytes', async () => {
		expect(await requestDigest({ b: 2, a: 1 })).toBe(await requestDigest({ a: 1, b: 2 }))
		const { first, preparation } = await setup()
		const preview: ExecutionInput = {
			kind: 'preview',
			artifact: {
				digest: 'artifact-digest',
				revisionDigest: 'revision-digest',
				recipeDigest: 'recipe-digest',
				executionProvider: 'provider',
				format: 'tar',
				bytes: 2,
			},
			content: Uint8Array.of(0, 255),
			placement: { provider: 'provider', version: 1, payload: {} },
			dataAllocationId: 'data-one',
		}
		const handle = await first.prepare({ ...preparation, attempt: { ...attemptFixture, attemptId: 'preview-attempt' }, input: preview })
		expect((await first.read(handle)).input).toMatchObject({ contentBase64: 'AP8=' })
		expect(
			await category(
				first.prepare({
					...preparation,
					attempt: { ...attemptFixture, attemptId: 'preview-attempt' },
					input: { ...preview, content: Uint8Array.of(1, 255) },
				}),
			),
		).toBe('input-mismatch')
	})

	test('stable additive migration metadata is exposed without application side effects', () => {
		const plan = swarmVmMigrationPlan()
		expect(plan.ledgerTable).toBe('execution_swarmvm_schema_migrations')
		expect(plan.bundles.map((bundle) => bundle.name)).toEqual(['execution-swarmvm'])
		expect(plan.bundles[0]?.migrations.map((migration) => migration.name)).toEqual(['0001-custody.sql'])
	})

	test('stored schema and hash corruption are rejected on read', async () => {
		const { db, first, handle } = await setup()
		db.sqlite.query('UPDATE execution_swarmvm_custody SET input_hash = ? WHERE reference = ?').run('f'.repeat(64), handle.reference)
		expect(await category(first.read(handle))).toBe('corrupt-record')
		db.sqlite.query('UPDATE execution_swarmvm_custody SET input_json = ? WHERE reference = ?').run('{"kind":"check"}', handle.reference)
		expect(await category(first.read(handle))).toBe('corrupt-record')
	})
})

describe('durable admission and stop race', () => {
	test('client responses preserve the custody stop race and unconfirmed cleanup', async () => {
		const { first, second, handle } = await setup()
		const response = Promise.withResolvers<Response>()
		const api = new SwarmClient({
			baseOrigin: 'https://swarm.example',
			apiToken: 'private-api-token',
			fetch: async (url, options) =>
				options.method === 'DELETE'
					? new Response(null, { status: 202 })
					: url.endsWith('/acquire')
					? response.promise
					: Response.json(containerFixture),
		})
		const acquireBody = { start: true, clean: true, leaseTtlSeconds: 60 }
		const allocate = await first.admit(handle, 'allocate', await requestDigest(acquireBody))
		first.markSent(allocate)
		const acquiring = api.acquire(acquireBody)
		expect(await second.tombstone(handle)).toEqual({ active: true })
		expect(await second.stopped(handle)).toBe('unknown')
		response.resolve(Response.json({ ...containerFixture, lease: 'private-lease-credential' }))
		const acquired = await acquiring
		await first.completeAllocation(allocate, { containerId: acquired.id, lease: acquired.lease })
		expect(await category(second.admit(handle, 'execute', 'b'.repeat(64)))).toBe('admission-denied')
		const cleanup = await second.admit(handle, 'cleanup', 'c'.repeat(64))
		second.markSent(cleanup)
		const lease = await second.lease(handle)
		expect(await api.delete(acquired.id, lease)).toBe('unknown')
		expect(await first.stopped(handle)).toBe('unknown')
		expect((await first.read(handle)).activeAdmissionId).toBe(cleanup.id)
		expect(await category(first.admit(handle, 'cleanup', 'd'.repeat(64)))).toBe('admission-denied')
	})

	test('paused allocation, tombstone, unknown restart, late positive allocation, then confirmed cleanup', async () => {
		const { first, second, options, handle, advanceClock } = await setup()
		const allocate = await first.admit(handle, 'allocate', 'a'.repeat(64))
		expect(await second.tombstone(handle)).toEqual({ active: true })
		expect(await second.stopped(handle)).toBe('unknown')
		advanceClock()
		const restarted = new CustodyStore(options)
		for (const kind of ['allocate', 'execute', 'renew', 'cleanup']) {
			if (kind !== 'allocate' && kind !== 'execute' && kind !== 'renew' && kind !== 'cleanup') throw new Error('Bad test kind')
			expect(await category(restarted.admit(handle, kind, 'b'.repeat(64)))).toBe('admission-denied')
		}
		expect((await restarted.admissions(handle))[0]).toMatchObject({ id: allocate.id, state: 'active', outcome: null })
		first.markSent(allocate)
		await first.completeAllocation(allocate, { containerId: 'container-one', lease: 'secret-lease' })
		expect(await restarted.stopped(handle)).toBe('unknown')
		expect(await restarted.read(handle)).toMatchObject({ tombstoned: true, containerId: 'container-one', owned: true, activeAdmissionId: null })
		expect(await category(restarted.admit(handle, 'execute', 'c'.repeat(64)))).toBe('admission-denied')
		expect(await category(restarted.admit(handle, 'renew', 'c'.repeat(64)))).toBe('admission-denied')
		const cleanup = await restarted.admit(handle, 'cleanup', 'c'.repeat(64))
		restarted.markSent(cleanup)
		await restarted.completeCleanup(cleanup, 'deleted')
		expect(await second.stopped(handle)).toBe('confirmed')
		expect((await second.admissions(handle)).map((admission) => [admission.state, admission.outcome])).toEqual([['closed', 'completed'], [
			'closed',
			'completed',
		]])
	})

	test('two instances compete for one admission; unresolved markers never expire or yield to a fence', async () => {
		const { first, second, options, handle, preparation, advanceClock } = await setup()
		const results = await Promise.allSettled([first.admit(handle, 'allocate', 'a'.repeat(64)), second.admit(handle, 'allocate', 'a'.repeat(64))])
		expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
		expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1)
		advanceClock()
		const restarted = new CustodyStore(options)
		expect(await category(restarted.admit(handle, 'allocate', 'a'.repeat(64)))).toBe('admission-denied')
		expect(await category(restarted.prepare({ ...preparation, attempt: { ...attemptFixture, fence: 999 } }))).toBe('input-mismatch')
		expect(await restarted.tombstone(handle)).toEqual({ active: true })
		expect(await restarted.stopped(handle)).toBe('unknown')
	})

	test('actual separate processes serialize project admission across different references using shared SQLite', async () => {
		const directory = mkdtempSync('/tmp/opencode/swarm-custody-')
		directories.push(directory)
		const path = join(directory, 'custody.sqlite')
		const db = new TestDatabase(path)
		databases.push(db)
		db.sqlite.exec('PRAGMA journal_mode = WAL')
		for (const migration of swarmVmMigrationBundle().migrations) db.sqlite.exec(migration.sql)
		const gate = join(directory, 'gate')
		const commands = [1, 2].map((number) =>
			Bun.spawn([process.execPath, join(import.meta.dir, 'admit-worker.ts'), path, gate, `attempt-${number}`], { stdout: 'pipe', stderr: 'pipe' })
		)
		await Bun.sleep(30)
		await Bun.write(gate, 'ready')
		const output = await Promise.all(commands.map(async (command) => {
			const text = await new Response(command.stdout).text()
			const stderr = await new Response(command.stderr).text()
			expect(stderr).toBe('')
			expect(await command.exited).toBe(0)
			return text
		}))
		expect(output.sort()).toEqual(['admission-denied', 'admitted'])
		expect(db.sqlite.query('SELECT reference FROM execution_swarmvm_custody').all()).toHaveLength(2)
		expect(db.sqlite.query("SELECT id FROM execution_swarmvm_admissions WHERE state = 'active'").all()).toHaveLength(1)
	})

	test('a lost-response project lane blocks a higher-fence attempt and eligible cleanup across restarts while another project proceeds', async () => {
		const { first, second, options, handle, preparation, advanceClock } = await setup()
		const cleanupHandle = await second.prepare({ ...preparation, attempt: { ...attemptFixture, attemptId: 'cleanup-attempt', fence: 2 } })
		const previous = await second.admit(cleanupHandle, 'allocate', 'a'.repeat(64))
		second.markSent(previous)
		await second.completeAllocation(previous, { containerId: 'cleanup-container', lease: 'cleanup-lease' })
		await second.tombstone(cleanupHandle)
		const allocate = await first.admit(handle, 'allocate', 'b'.repeat(64))
		first.markSent(allocate)
		const api = new SwarmClient({
			baseOrigin: 'https://swarm.example',
			apiToken: 'api-token',
			fetch: async () => {
				throw new Error('Lost acquire response')
			},
		})
		await expect(api.acquire({ leaseTtlSeconds: 60 })).rejects.toBeInstanceOf(SwarmError)
		expect(await first.tombstone(handle)).toEqual({ active: true })
		const next = await second.prepare({ ...preparation, attempt: { ...attemptFixture, attemptId: 'higher-fence-attempt', fence: 999 } })
		expect(await category(second.admit(next, 'allocate', 'c'.repeat(64)))).toBe('admission-denied')
		expect(await category(second.admit(cleanupHandle, 'cleanup', 'c'.repeat(64)))).toBe('admission-denied')
		expect(await second.tombstone(next)).toEqual({ active: true })
		expect(await second.stopped(next)).toBe('unknown')
		advanceClock()
		const restarted = new CustodyStore(options)
		const newest = await restarted.prepare({ ...preparation, attempt: { ...attemptFixture, attemptId: 'restart-attempt', fence: 1000 } })
		expect(await category(restarted.admit(newest, 'allocate', 'c'.repeat(64)))).toBe('admission-denied')
		expect(await category(restarted.admit(cleanupHandle, 'cleanup', 'c'.repeat(64)))).toBe('admission-denied')
		expect(await restarted.tombstone(handle)).toEqual({ active: true })
		expect((await restarted.admissions(handle))[0]).toMatchObject({ id: allocate.id, state: 'active', outcome: null })
		const independent = await restarted.prepare({
			...preparation,
			attempt: { ...attemptFixture, attemptId: 'other-attempt', projectId: 'other-project' },
		})
		const independentAllocation = await restarted.admit(independent, 'allocate', 'd'.repeat(64))
		restarted.markSent(independentAllocation)
		await restarted.completeAllocation(independentAllocation, { containerId: 'other-container', lease: 'other-lease' })
		expect((await first.read(handle)).activeAdmissionId).toBe(allocate.id)
		expect(await category(restarted.admit(cleanupHandle, 'cleanup', 'e'.repeat(64)))).toBe('admission-denied')
	})

	test('only positive matching-owner closure releases a project lane for another reference', async () => {
		const { first, second, handle, preparation } = await setup()
		const next = await second.prepare({ ...preparation, attempt: { ...attemptFixture, attemptId: 'next-attempt', fence: 2 } })
		const admitted = await first.admit(handle, 'allocate', 'a'.repeat(64))
		first.markSent(admitted)
		expect(await category(second.completeAllocation({ ...admitted, ownerToken: crypto.randomUUID() }, { containerId: 'wrong', lease: 'wrong' }))).toBe(
			'owner-mismatch',
		)
		expect(await category(second.completeAllocation({ ...admitted, projectId: 'wrong-project' }, { containerId: 'wrong', lease: 'wrong' }))).toBe(
			'owner-mismatch',
		)
		expect(await category(second.admit(next, 'allocate', 'b'.repeat(64)))).toBe('admission-denied')
		expect(await second.tombstone(handle)).toEqual({ active: true })
		await first.completeAllocation(admitted, { containerId: 'container-one', lease: 'secret-lease' })
		const nextAllocation = await second.admit(next, 'allocate', 'b'.repeat(64))
		expect(nextAllocation.custodyReference).toBe(next.reference)
		expect((await first.admissions(handle))[0]).toMatchObject({ state: 'closed', outcome: 'completed' })
		await second.closeNotSent(nextAllocation)
		const cleanup = await first.admit(handle, 'cleanup', 'c'.repeat(64))
		first.markSent(cleanup)
		await first.completeCleanup(cleanup, 'deleted')
		expect(await second.stopped(handle)).toBe('confirmed')
	})

	test('the database itself rejects a second active admission in the same project on a different reference', async () => {
		const { db, first, second, handle, preparation } = await setup()
		const next = await second.prepare({ ...preparation, attempt: { ...attemptFixture, attemptId: 'next-attempt' } })
		await first.admit(handle, 'allocate', 'a'.repeat(64))
		expect(() =>
			db.sqlite.query(`INSERT INTO execution_swarmvm_admissions
			(id, custody_reference, installation_id, project_id, owner_token, kind, request_digest, state, outcome, created_at, closed_at)
			SELECT ?, ?, installation_id, project_id, owner_token, kind, request_digest, state, outcome, created_at, closed_at
			FROM execution_swarmvm_admissions WHERE custody_reference = ?`)
				.run(crypto.randomUUID(), next.reference, handle.reference)
		).toThrow(/UNIQUE constraint failed/)
		expect(db.sqlite.query("SELECT id FROM execution_swarmvm_admissions WHERE state = 'active'").all()).toHaveLength(1)
	})

	test('wrong token, installation, reference, request digest, or kind cannot close the active admission', async () => {
		const { first, second, options, handle } = await setup()
		const allocate = await first.admit(handle, 'allocate', 'a'.repeat(64))
		first.markSent(allocate)
		for (
			const changed of [
				{ ...allocate, ownerToken: crypto.randomUUID() },
				{ ...allocate, installationId: 'installation-other' },
				{ ...allocate, custodyReference: crypto.randomUUID() },
				{ ...allocate, requestDigest: 'b'.repeat(64) },
			]
		) expect(await category(second.completeAllocation(changed, { containerId: 'bad', lease: 'bad' }))).toBe('owner-mismatch')
		expect(await category(second.complete({ ...allocate, kind: 'execute' }))).toBe('owner-mismatch')
		const foreign = new CustodyStore({ ...options, installationId: 'installation-other' })
		expect(await category(foreign.completeAllocation(allocate, { containerId: 'bad', lease: 'bad' }))).toBe('owner-mismatch')
		expect((await first.read(handle)).activeAdmissionId).toBe(allocate.id)
		expect((await first.read(handle)).containerId).toBeNull()
		await first.completeAllocation(allocate, { containerId: 'container-one', lease: 'secret-lease' })
		expect(await category(first.completeAllocation(allocate, { containerId: 'bad', lease: 'bad' }))).toBe('owner-mismatch')
		expect((await first.read(handle)).containerId).toBe('container-one')
	})

	test('not-sent closure belongs to the original local sender and is irreversible', async () => {
		const { first, second, options, handle } = await setup()
		const allocate = await first.admit(handle, 'allocate', 'a'.repeat(64))
		expect(await category(second.closeNotSent(allocate))).toBe('owner-mismatch')
		expect(await category(new CustodyStore(options).closeNotSent(allocate))).toBe('owner-mismatch')
		await first.closeNotSent(allocate)
		expect(() => first.markSent(allocate)).toThrow(CustodyError)
		expect(await category(first.closeNotSent(allocate))).toBe('owner-mismatch')
		const next = await second.admit(handle, 'allocate', 'b'.repeat(64))
		second.markSent(next)
		expect(await category(second.closeNotSent(next))).toBe('owner-mismatch')
		expect(await first.tombstone(handle)).toEqual({ active: true })
		expect(await first.stopped(handle)).toBe('unknown')
	})

	test('allocation/execute/renew require a live owned record, cleanup requires a tombstone', async () => {
		const { first, second, handle } = await setup()
		expect(await category(first.admit(handle, 'execute', 'a'.repeat(64)))).toBe('admission-denied')
		expect(await category(first.admit(handle, 'renew', 'a'.repeat(64)))).toBe('admission-denied')
		const allocation = await first.admit(handle, 'allocate', 'a'.repeat(64))
		first.markSent(allocation)
		await first.completeAllocation(allocation, { containerId: 'container-one', lease: 'secret-lease' })
		expect(await category(first.admit(handle, 'allocate', 'b'.repeat(64)))).toBe('admission-denied')
		expect(await category(first.admit(handle, 'cleanup', 'b'.repeat(64)))).toBe('admission-denied')
		const execute = await first.admit(handle, 'execute', 'b'.repeat(64))
		first.markSent(execute)
		await first.complete(execute)
		const renew = await second.admit(handle, 'renew', 'c'.repeat(64))
		second.markSent(renew)
		await second.complete(renew)
		expect(await first.tombstone(handle)).toEqual({ active: false })
	})

	test('failed/unknown cleanup retains its marker across restarts and cannot confirm stop', async () => {
		const { first, second, options, handle, advanceClock } = await setup()
		const allocate = await first.admit(handle, 'allocate', 'a'.repeat(64))
		first.markSent(allocate)
		await first.completeAllocation(allocate, { containerId: 'container-one', lease: 'secret-lease' })
		await first.tombstone(handle)
		const cleanup = await second.admit(handle, 'cleanup', 'b'.repeat(64))
		second.markSent(cleanup)
		advanceClock()
		const restarted = new CustodyStore(options)
		expect(await restarted.stopped(handle)).toBe('unknown')
		expect(await category(restarted.admit(handle, 'cleanup', 'b'.repeat(64)))).toBe('admission-denied')
		expect((await restarted.admissions(handle)).find((admission) => admission.id === cleanup.id)).toMatchObject({ state: 'active', outcome: null })
	})

	test('prepared-only stop is monotonic and confirmed without an external call', async () => {
		const { first, second, handle, preparation } = await setup()
		expect(await first.tombstone(handle)).toEqual({ active: false })
		expect(await second.stopped(handle)).toBe('confirmed')
		expect(await second.prepare(preparation)).toEqual(handle)
		expect(await category(second.admit(handle, 'allocate', 'a'.repeat(64)))).toBe('admission-denied')
	})

	test('tombstone can prove a locally abandoned allocation never sent after its admission closes', async () => {
		const { first, second, handle } = await setup()
		const allocation = await first.admit(handle, 'allocate', 'a'.repeat(64))
		expect(await second.tombstone(handle)).toEqual({ active: true })
		await first.closeNotSent(allocation)
		expect(await second.stopped(handle)).toBe('unknown')
		expect(await second.tombstone(handle)).toEqual({ active: false })
		expect(await second.stopped(handle)).toBe('confirmed')
		expect(() => first.markSent(allocation)).toThrow(CustodyError)
	})

	test('leases are AES-GCM encrypted at rest; inventories and admission history contain no secrets', async () => {
		const { db, first, second, options, handle } = await setup()
		const allocate = await first.admit(handle, 'allocate', 'a'.repeat(64))
		first.markSent(allocate)
		await first.completeAllocation(allocate, { containerId: 'container-one', lease: 'private-lease-credential' })
		expect(JSON.stringify(db.sqlite.query('SELECT * FROM execution_swarmvm_custody').all())).not.toContain('private-lease-credential')
		expect(await second.lease(handle)).toBe('private-lease-credential')
		const inventory = JSON.stringify(await first.inventory({ limit: 10 }))
		expect(inventory).not.toContain('private-lease-credential')
		expect(inventory).not.toContain('encrypted_lease')
		expect(JSON.stringify(await second.admissions(handle))).not.toContain(allocate.ownerToken)
		const wrongKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
		expect(await category(new CustodyStore({ ...options, leaseKey: wrongKey }).lease(handle))).toBe('corrupt-record')
		await first.tombstone(handle)
		const cleanup = await first.admit(handle, 'cleanup', 'b'.repeat(64))
		first.markSent(cleanup)
		await first.completeCleanup(cleanup, 'released-reset')
		expect(await second.stopped(handle)).toBe('confirmed')
		expect(await category(second.lease(handle))).toBe('not-found')
	})
})
