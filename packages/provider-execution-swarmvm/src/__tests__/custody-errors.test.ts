import { afterEach, describe, expect, test } from 'bun:test'
import { CustodyStore } from '../custody'
import type { Admission, CustodyHandle } from '../custody-schemas'
import { CustodyError } from '../errors'
import { swarmVmMigrationBundle } from '../migrations'
import { FaultDatabase, type FaultPoint } from './fault-database'
import { attemptFixture, inputFixture, leaseKey } from './fixtures'
import { TestDatabase } from './sqlite'

const secret = 'storage-private-credential'
const databases: TestDatabase[] = []
afterEach(() => {
	for (const db of databases.splice(0)) db.sqlite.close()
})

type Operation =
	| 'prepare'
	| 'bindInput'
	| 'read'
	| 'inventory'
	| 'admit'
	| 'closeNotSent'
	| 'completeAllocation'
	| 'complete'
	| 'completeCleanup'
	| 'tombstone'
	| 'stopped'
	| 'lease'
	| 'admissions'

interface Context {
	store: CustodyStore
	observer: CustodyStore
	db: FaultDatabase
	handle: CustodyHandle
	admission: Admission | null
}

async function context(operation: Operation): Promise<Context> {
	const native = new TestDatabase()
	databases.push(native)
	for (const migration of swarmVmMigrationBundle().migrations) native.sqlite.exec(migration.sql)
	const db = new FaultDatabase(native)
	const options = { installationId: 'installation-one', poolBindingId: 'pool-one', leaseKey: await leaseKey() }
	const store = new CustodyStore({ ...options, db })
	const observer = new CustodyStore({ ...options, db: native })
	const handle = await store.prepare({ attempt: attemptFixture, target: { poolBindingId: 'pool-one' }, input: inputFixture })
	let admission: Admission | null = null
	if (operation === 'completeAllocation' || operation === 'closeNotSent') {
		admission = await store.admit(handle, 'allocate', 'a'.repeat(64))
		if (operation !== 'closeNotSent') store.markSent(admission)
	}
	if (operation === 'complete' || operation === 'completeCleanup' || operation === 'lease') {
		const allocate = await store.admit(handle, 'allocate', 'a'.repeat(64))
		store.markSent(allocate)
		await store.completeAllocation(allocate, { containerId: 'container-one', lease: 'private-lease' })
		if (operation === 'completeCleanup') {
			await store.tombstone(handle)
			admission = await store.admit(handle, 'cleanup', 'b'.repeat(64))
		} else if (operation === 'complete') admission = await store.admit(handle, 'execute', 'b'.repeat(64))
		if (admission !== null) store.markSent(admission)
	}
	if (operation === 'stopped') await store.tombstone(handle)
	return { store, observer, db, handle, admission }
}

function invoke(operation: Operation, value: Context): Promise<unknown> {
	const { store, handle, admission } = value
	if (operation === 'prepare') return store.prepare({ attempt: attemptFixture, target: { poolBindingId: 'pool-one' }, input: inputFixture })
	if (operation === 'bindInput') return store.bindInput(handle, inputFixture)
	if (operation === 'read') return store.read(handle)
	if (operation === 'inventory') return store.inventory({ limit: 10 })
	if (operation === 'admit') return store.admit(handle, 'allocate', 'a'.repeat(64))
	if (operation === 'tombstone') return store.tombstone(handle)
	if (operation === 'stopped') return store.stopped(handle)
	if (operation === 'lease') return store.lease(handle)
	if (operation === 'admissions') return store.admissions(handle)
	if (admission === null) throw new Error('Missing test admission')
	if (operation === 'closeNotSent') return store.closeNotSent(admission)
	if (operation === 'completeAllocation') return store.completeAllocation(admission, { containerId: 'container-one', lease: 'private-lease' })
	if (operation === 'complete') return store.complete(admission)
	return store.completeCleanup(admission, 'deleted')
}

async function rejection(operation: Promise<unknown>): Promise<CustodyError> {
	try {
		await operation
	} catch (error) {
		if (error instanceof CustodyError) return error
		throw error
	}
	throw new Error('Expected custody error')
}

function assertRedacted(error: CustodyError, incoming: unknown, category: CustodyError['category'] = 'storage-fault'): void {
	expect(error).not.toBe(incoming)
	expect(error.category).toBe(category)
	expect(error.outcome).toBe(category === 'storage-fault' ? 'unknown' : null)
	expect(error.message).toBe('Swarm custody rejected the operation')
	expect(Object.hasOwn(error, 'cause')).toBe(false)
	expect(Object.hasOwn(error, 'extra')).toBe(false)
	expect(error.stack + JSON.stringify(error)).not.toContain(secret)
}

const cases: { operation: Operation; point: FaultPoint }[] = [
	{ operation: 'prepare', point: 'prepare' },
	{ operation: 'prepare', point: 'bind' },
	{ operation: 'prepare', point: 'batch' },
	{ operation: 'prepare', point: 'first' },
	{ operation: 'bindInput', point: 'run' },
	{ operation: 'read', point: 'first' },
	{ operation: 'inventory', point: 'all' },
	{ operation: 'admit', point: 'batch' },
	{ operation: 'closeNotSent', point: 'batch' },
	{ operation: 'completeAllocation', point: 'batch' },
	{ operation: 'complete', point: 'batch' },
	{ operation: 'completeCleanup', point: 'first' },
	{ operation: 'tombstone', point: 'batch' },
	{ operation: 'stopped', point: 'first' },
	{ operation: 'lease', point: 'first' },
	{ operation: 'admissions', point: 'all' },
]

describe('custody storage error boundary', () => {
	for (const { operation, point } of cases) {
		test(`${operation} redacts a secret-bearing ${point} exception`, async () => {
			const value = await context(operation)
			const incoming = Object.assign(new Error(secret), { stack: secret, cause: secret, extra: secret })
			value.db.fault = { point, error: incoming }
			assertRedacted(await rejection(invoke(operation, value)), incoming)
			if (value.admission !== null) {
				expect((await value.observer.read(value.handle)).activeAdmissionId).toBe(value.admission.id)
				expect((await value.observer.admissions(value.handle)).find((admission) => admission.id === value.admission?.id)).toMatchObject({
					state: 'active',
					outcome: null,
				})
			}
		})
	}

	for (const operation of ['admit', 'closeNotSent', 'completeAllocation', 'complete', 'completeCleanup']) {
		if (
			operation !== 'admit' && operation !== 'closeNotSent' && operation !== 'completeAllocation' && operation !== 'complete'
			&& operation !== 'completeCleanup'
		) throw new Error('Invalid test operation')
		test(`${operation} cannot release the lane when a transaction fails after its writes`, async () => {
			const value = await context(operation)
			const incoming = new Error(secret)
			value.db.fault = { point: 'commit', error: incoming }
			assertRedacted(await rejection(invoke(operation, value)), incoming)
			const history = await value.observer.admissions(value.handle)
			const record = await value.observer.read(value.handle)
			if (value.admission === null) {
				expect(history).toEqual([])
				expect(record.activeAdmissionId).toBeNull()
				expect(value.db.native.sqlite.query('SELECT active_admission_id FROM execution_swarmvm_lanes').get()).toEqual({ active_admission_id: null })
			} else {
				const activeAdmission = value.admission
				expect(record.activeAdmissionId).toBe(value.admission.id)
				expect(history.find((admission) => admission.id === value.admission?.id)).toMatchObject({ state: 'active', outcome: null })
				const next = await value.observer.prepare({
					attempt: { ...attemptFixture, attemptId: 'next-attempt', fence: 999 },
					target: { poolBindingId: 'pool-one' },
					input: inputFixture,
				})
				expect((await rejection(value.observer.admit(next, 'allocate', 'c'.repeat(64)))).category).toBe('admission-denied')
				if (operation === 'completeAllocation') expect(record.containerId).toBeNull()
				if (operation === 'completeCleanup') expect(record.terminationRecord).toBeNull()
				if (operation === 'closeNotSent') expect(() => value.store.markSent(activeAdmission)).toThrow(CustodyError)
			}
		})
	}

	test('only validated categories survive; contaminated error objects and throwing getters are never rethrown', async () => {
		const value = await context('read')
		const incoming = Object.assign(new CustodyError('owner-mismatch'), { message: secret, stack: secret, cause: secret, extra: secret })
		value.db.fault = { point: 'first', error: incoming }
		assertRedacted(await rejection(value.store.read(value.handle)), incoming, 'owner-mismatch')
		for (
			const descriptor of [
				{ value: secret },
				{
					get() {
						throw new Error(secret)
					},
				},
			]
		) {
			const contaminated = new CustodyError('corrupt-record')
			Object.defineProperty(contaminated, 'category', descriptor)
			value.db.fault = { point: 'first', error: contaminated }
			assertRedacted(await rejection(value.store.read(value.handle)), contaminated)
		}
	})
})
