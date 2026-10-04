import { applyPostgresMigrations, PostgresDatabase } from '@fabrika/platform-node'
import { afterEach, describe, expect, test } from 'bun:test'
import { CustodyStore } from '../custody'
import { admissionRowSchema, custodyRowSchema } from '../custody-schemas'
import { CustodyError } from '../errors'
import { swarmVmMigrationPlan } from '../migrations'
import { attemptFixture, inputFixture, leaseKey } from './fixtures'

const urlVariable = 'FABRIKA_TEST_POSTGRES_URL'
const postgresUrl = process.env[urlVariable]
if (!postgresUrl) console.info('skipped: set FABRIKA_TEST_POSTGRES_URL to run Swarm custody Postgres witnesses')

const fixtures: { close(): Promise<void> }[] = []
afterEach(async () => {
	for (const fixture of fixtures.splice(0)) await fixture.close()
})

async function setup() {
	if (!postgresUrl) throw new Error('FABRIKA_TEST_POSTGRES_URL is not set')
	const schema = `test_execution_swarmvm_${crypto.randomUUID().replaceAll('-', '_')}`
	if (!/^test_execution_swarmvm_[a-f0-9_]+$/.test(schema)) throw new Error('Invalid owned test schema')
	const admin = PostgresDatabase.connect(postgresUrl, { max: 1 })
	try {
		await admin.prepare(`CREATE SCHEMA "${schema}"`).run()
	} finally {
		await admin.close()
	}
	const firstDb = PostgresDatabase.connect(postgresUrl, { max: 1, connection: { search_path: schema } })
	const secondDb = PostgresDatabase.connect(postgresUrl, { max: 1, connection: { search_path: schema } })
	const url = postgresUrl
	fixtures.push({
		async close() {
			await Promise.all([firstDb.close(), secondDb.close()])
			const cleanup = PostgresDatabase.connect(url, { max: 1 })
			try {
				await cleanup.prepare(`DROP SCHEMA "${schema}" CASCADE`).run()
			} finally {
				await cleanup.close()
			}
		},
	})
	for (const db of [firstDb, secondDb]) await db.prepare(`SET search_path TO "${schema}"`).run()
	const sessions = await Promise.all(
		[firstDb, secondDb].map((db) => db.prepare('SELECT pg_backend_pid() AS pid, current_schema() AS schema').first<{ pid: number; schema: string }>()),
	)
	expect(sessions[0]?.schema).toBe(schema)
	expect(sessions[1]?.schema).toBe(schema)
	expect(sessions[0]?.pid).not.toBe(sessions[1]?.pid)
	const plan = swarmVmMigrationPlan()
	expect(await applyPostgresMigrations(firstDb, plan)).toEqual(['execution-swarmvm/0001-custody.sql'])
	expect(await applyPostgresMigrations(secondDb, plan)).toEqual([])
	let now = 1000
	const options = { installationId: attemptFixture.installationId, poolBindingId: 'pool-one', leaseKey: await leaseKey(), now: () => now }
	const first = new CustodyStore({ ...options, db: firstDb })
	const second = new CustodyStore({ ...options, db: secondDb })
	const preparation = { attempt: attemptFixture, target: { poolBindingId: 'pool-one' }, input: inputFixture }
	return {
		firstDb,
		secondDb,
		first,
		second,
		preparation,
		restart: () => new CustodyStore({ ...options, db: secondDb }),
		advanceClock: () => {
			now += 40_000_000
		},
	}
}

async function category(operation: Promise<unknown>) {
	try {
		await operation
	} catch (error) {
		if (error instanceof CustodyError) return error.category
		throw new Error('Expected a custody refusal')
	}
	throw new Error('Expected a custody refusal')
}

async function guardFailure(operation: Promise<unknown>) {
	try {
		await operation
	} catch (error) {
		if (!(error instanceof CustodyError)) throw new Error('Expected a sanitized custody storage failure')
		expect(error.category).toBe('storage-fault')
		expect(error.outcome).toBe('unknown')
		return
	}
	throw new Error('Expected a Postgres constraint failure')
}

describe.skipIf(!postgresUrl)('Swarm custody on real Postgres', () => {
	test('independent connections prepare one reference and unresolved ownership blocks higher-fence attempts until positive closure', async () => {
		const f = await setup()
		const handles = await Promise.all([f.first.prepare(f.preparation), f.second.prepare(f.preparation)])
		const handle = handles[0]
		if (!handle) throw new Error('Missing prepared handle')
		expect(handles[1]).toEqual(handle)
		expect((await f.firstDb.prepare('SELECT reference FROM execution_swarmvm_custody').all()).results).toEqual([{ reference: handle.reference }])
		const results = await Promise.allSettled([
			f.first.admit(handle, 'allocate', 'a'.repeat(64)),
			f.second.admit(handle, 'allocate', 'a'.repeat(64)),
		])
		expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
		expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1)
		const winner = results[0]?.status === 'fulfilled'
			? { store: f.first, admission: results[0].value }
			: results[1]?.status === 'fulfilled'
			? { store: f.second, admission: results[1].value }
			: null
		if (!winner) throw new Error('Missing allocation owner')
		winner.store.markSent(winner.admission)
		f.advanceClock()
		const restarted = f.restart()
		expect(await category(restarted.admit(handle, 'allocate', 'a'.repeat(64)))).toBe('admission-denied')
		expect(await category(restarted.prepare({ ...f.preparation, attempt: { ...attemptFixture, fence: 999_999 } }))).toBe('input-mismatch')
		const next = await restarted.prepare({ ...f.preparation, attempt: { ...attemptFixture, attemptId: 'next-attempt', fence: 999_999 } })
		expect(await category(restarted.admit(next, 'allocate', 'b'.repeat(64)))).toBe('admission-denied')
		const independent = await restarted.prepare({
			...f.preparation,
			attempt: { ...attemptFixture, attemptId: 'independent-attempt', projectId: 'independent-project' },
		})
		const independentOwner = await restarted.admit(independent, 'allocate', 'c'.repeat(64))
		expect(independentOwner.state).toBe('active')
		expect(await restarted.tombstone(handle)).toEqual({ active: true })
		expect(await restarted.stopped(handle)).toBe('unknown')
		expect(await category(restarted.closeNotSent(winner.admission))).toBe('owner-mismatch')
		expect(await category(restarted.completeAllocation({ ...winner.admission, ownerToken: crypto.randomUUID() }, { containerId: 'bad', lease: 'bad' })))
			.toBe('owner-mismatch')
		expect(await restarted.read(handle)).toMatchObject({ activeAdmissionId: winner.admission.id, containerId: null, owned: false })
		const privateLease = 'postgres-witness-private-lease'
		await winner.store.completeAllocation(winner.admission, { containerId: 'container-one', lease: privateLease })
		expect(await restarted.read(handle)).toMatchObject({ tombstoned: true, activeAdmissionId: null, containerId: 'container-one', owned: true })
		expect(await restarted.lease(handle)).toBe(privateLease)
		const stored = custodyRowSchema.parse(
			await f.secondDb.prepare('SELECT * FROM execution_swarmvm_custody WHERE reference = ?').bind(handle.reference).first<unknown>(),
		)
		expect(stored.created_at).toBe(1000)
		expect(stored.owned).toBe(1)
		expect(stored.encrypted_lease).not.toBeNull()
		expect(JSON.stringify(stored)).not.toContain(privateLease)
		expect(JSON.stringify(await restarted.inventory({ limit: 10 }))).not.toContain(privateLease)
		expect(await restarted.stopped(handle)).toBe('unknown')
		expect(await category(restarted.admit(handle, 'execute', 'd'.repeat(64)))).toBe('admission-denied')
		const cleanup = await restarted.admit(handle, 'cleanup', 'e'.repeat(64))
		restarted.markSent(cleanup)
		f.advanceClock()
		expect(await f.restart().stopped(handle)).toBe('unknown')
		expect(await category(f.first.admit(next, 'allocate', 'b'.repeat(64)))).toBe('admission-denied')
		expect(await category(f.first.completeCleanup({ ...cleanup, ownerToken: crypto.randomUUID() }, 'deleted'))).toBe('owner-mismatch')
		await restarted.completeCleanup(cleanup, 'stopped')
		expect(await f.first.stopped(handle)).toBe('confirmed')
		expect(await f.first.read(handle)).toMatchObject({ owned: true, containerId: 'container-one', terminationRecord: 'stopped' })
		expect(await f.first.lease(handle)).toBe(privateLease)
		expect((await f.first.admit(next, 'allocate', 'b'.repeat(64))).state).toBe('active')
		const history = await f.first.admissions(handle)
		expect(history.map((admission) => [admission.state, admission.outcome])).toEqual([['closed', 'completed'], ['closed', 'completed']])
		expect(history.every((admission) => typeof admission.createdAt === 'number' && typeof admission.closedAt === 'number')).toBe(true)
	}, 15_000)

	test('concurrent admissions on distinct references serialize the same project lane', async () => {
		const f = await setup()
		const left = await f.first.prepare(f.preparation)
		const right = await f.second.prepare({ ...f.preparation, attempt: { ...attemptFixture, attemptId: 'competing-attempt', fence: 2 } })
		const results = await Promise.allSettled([f.first.admit(left, 'allocate', 'a'.repeat(64)), f.second.admit(right, 'allocate', 'b'.repeat(64))])
		expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
		expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1)
		for (const result of results) {
			if (result.status !== 'rejected') continue
			const error: unknown = result.reason
			expect(error).toBeInstanceOf(CustodyError)
			if (!(error instanceof CustodyError)) throw new Error('Expected an admission refusal')
			expect(error.category).toBe('admission-denied')
		}
		const active = await f.secondDb.prepare("SELECT * FROM execution_swarmvm_admissions WHERE state = 'active'").all<unknown>()
		expect(active.results).toHaveLength(1)
		const admission = admissionRowSchema.parse(active.results[0])
		expect(typeof admission.created_at).toBe('number')
		expect((await f.second.read({ reference: admission.custody_reference })).activeAdmissionId).toBe(admission.id)
	}, 15_000)

	test('never-allocated and locally not-sent stops are confirmed, while sent unknown admissions never become reusable', async () => {
		const f = await setup()
		const handle = await f.first.prepare(f.preparation)
		const neverAllocated = await f.second.prepare({
			...f.preparation,
			attempt: { ...attemptFixture, attemptId: 'never-allocated', projectId: 'never-allocated-project' },
		})
		expect(await f.first.tombstone(neverAllocated)).toEqual({ active: false })
		expect(await f.second.stopped(neverAllocated)).toBe('confirmed')
		expect(await category(f.second.admit(neverAllocated, 'allocate', 'a'.repeat(64)))).toBe('admission-denied')
		const allocation = await f.first.admit(handle, 'allocate', 'a'.repeat(64))
		expect(await category(f.second.closeNotSent(allocation))).toBe('owner-mismatch')
		expect(await f.second.tombstone(handle)).toEqual({ active: true })
		expect(await f.second.stopped(handle)).toBe('unknown')
		await f.first.closeNotSent(allocation)
		expect(() => f.first.markSent(allocation)).toThrow(CustodyError)
		expect(await f.second.tombstone(handle)).toEqual({ active: false })
		expect(await f.second.stopped(handle)).toBe('confirmed')
		const next = await f.second.prepare({ ...f.preparation, attempt: { ...attemptFixture, attemptId: 'sent-unknown', fence: 2 } })
		const sent = await f.second.admit(next, 'allocate', 'b'.repeat(64))
		f.second.markSent(sent)
		expect(await category(f.second.closeNotSent(sent))).toBe('owner-mismatch')
		f.advanceClock()
		const restarted = f.restart()
		expect(await restarted.tombstone(next)).toEqual({ active: true })
		expect(await restarted.stopped(next)).toBe('unknown')
		expect(await category(restarted.admit(next, 'allocate', 'b'.repeat(64)))).toBe('admission-denied')
		expect((await restarted.admissions(next))[0]).toMatchObject({ state: 'active', outcome: null, closedAt: null })
	}, 15_000)

	test('later SQL guard failures roll back both admission and acquired-resource owner closure', async () => {
		const f = await setup()
		const handle = await f.first.prepare(f.preparation)
		const before = await f.second.read(handle)
		const laneBefore = await f.secondDb.prepare('SELECT * FROM execution_swarmvm_lanes').all<unknown>()
		await f.firstDb.prepare("ALTER TABLE execution_swarmvm_admissions ADD CONSTRAINT witness_reject_active CHECK (state <> 'active')").run()
		await guardFailure(f.first.admit(handle, 'allocate', 'a'.repeat(64)))
		expect(await f.second.read(handle)).toEqual(before)
		expect(await f.second.admissions(handle)).toEqual([])
		expect(await f.secondDb.prepare('SELECT * FROM execution_swarmvm_lanes').all<unknown>()).toEqual(laneBefore)
		await f.firstDb.prepare('ALTER TABLE execution_swarmvm_admissions DROP CONSTRAINT witness_reject_active').run()
		const allocation = await f.first.admit(handle, 'allocate', 'a'.repeat(64))
		f.first.markSent(allocation)
		const admitted = await f.second.read(handle)
		const laneAdmitted = await f.secondDb.prepare('SELECT * FROM execution_swarmvm_lanes').all<unknown>()
		await f.firstDb.prepare("ALTER TABLE execution_swarmvm_admissions ADD CONSTRAINT witness_reject_closed CHECK (state = 'active')").run()
		await guardFailure(f.first.completeAllocation(allocation, { containerId: 'container-one', lease: 'postgres-witness-private-lease' }))
		expect(await f.second.read(handle)).toEqual(admitted)
		expect(await f.secondDb.prepare('SELECT * FROM execution_swarmvm_lanes').all<unknown>()).toEqual(laneAdmitted)
		expect(await category(f.second.lease(handle))).toBe('not-found')
		expect((await f.second.admissions(handle))[0]).toMatchObject({ id: allocation.id, state: 'active', outcome: null, closedAt: null })
		const stored = custodyRowSchema.parse(
			await f.secondDb.prepare('SELECT * FROM execution_swarmvm_custody WHERE reference = ?').bind(handle.reference).first<unknown>(),
		)
		expect(stored.encrypted_lease).toBeNull()
		expect(stored.closed_admission_id).toBeNull()
		await f.firstDb.prepare('ALTER TABLE execution_swarmvm_admissions DROP CONSTRAINT witness_reject_closed').run()
		await f.first.completeAllocation(allocation, { containerId: 'container-one', lease: 'postgres-witness-private-lease' })
		expect(await f.second.read(handle)).toMatchObject({ containerId: 'container-one', owned: true, activeAdmissionId: null })
		expect(await f.second.lease(handle)).toBe('postgres-witness-private-lease')
	}, 15_000)
})
