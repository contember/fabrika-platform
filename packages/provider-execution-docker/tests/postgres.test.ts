import { applyPostgresMigrations, PostgresDatabase } from '@fabrika/platform-node'
import type { ExecutionObservation } from '@fabrika/provider-contract'
import { afterEach, describe, expect, test } from 'bun:test'
import { DockerCustody } from '../src/custody'
import { dockerExecutionPostgresMigrationPlan } from '../src/migrations'
import { hash } from '../src/schemas'
import { attempt } from './harness'

const urlVariable = 'FABRIKA_TEST_POSTGRES_URL'
const postgresUrl = process.env[urlVariable]
if (!postgresUrl) console.info('skipped: set FABRIKA_TEST_POSTGRES_URL to run Docker custody Postgres witnesses')

const fixtures: { close(): Promise<void> }[] = []
afterEach(async () => {
	for (const fixture of fixtures.splice(0)) await fixture.close()
})

async function setup() {
	if (!postgresUrl) throw new Error('FABRIKA_TEST_POSTGRES_URL is not set')
	const schema = `test_execution_docker_${crypto.randomUUID().replaceAll('-', '_')}`
	if (!/^test_execution_docker_[a-f0-9_]+$/.test(schema)) throw new Error('Invalid owned test schema')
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
	const plan = dockerExecutionPostgresMigrationPlan()
	expect(await applyPostgresMigrations(firstDb, plan)).toEqual(['execution-docker/0001-custody.sql'])
	expect(await applyPostgresMigrations(secondDb, plan)).toEqual([])
	const currentAttempt = attempt()
	const configurationDigest = hash('postgres-custody-witness')
	const first = new DockerCustody(firstDb, currentAttempt.installationId, configurationDigest)
	const second = new DockerCustody(secondDb, currentAttempt.installationId, configurationDigest)
	const targetJson = JSON.stringify({ operatorPresetReference: crypto.randomUUID() })
	return { firstDb, secondDb, first, second, currentAttempt, configurationDigest, targetJson }
}

const completed: ExecutionObservation = { state: 'succeeded', health: 'healthy', artifact: null, failure: null }
const inputDigest = hash('complete-check-input')

async function guardFailure(operation: Promise<unknown>) {
	try {
		await operation
	} catch (error) {
		if (!(error instanceof Bun.SQL.PostgresError)) throw new Error('Expected a Postgres constraint failure')
		expect(error.errno ?? error.code).toBe('23514')
		return
	}
	throw new Error('Expected a Postgres constraint failure')
}

describe.skipIf(!postgresUrl)('Docker custody on real Postgres', () => {
	test('independent connections prepare one reference and only its owner can release an unresolved project lane', async () => {
		const f = await setup()
		const references = await Promise.all([
			f.first.prepare(f.currentAttempt, f.targetJson),
			f.second.prepare(f.currentAttempt, f.targetJson),
		])
		const reference = references[0]
		if (!reference) throw new Error('Missing prepared reference')
		expect(references[1]).toBe(reference)
		expect((await f.firstDb.prepare('SELECT reference FROM execution_docker_records').all()).results).toEqual([{ reference }])
		const owners = await Promise.all([f.first.admit(reference, inputDigest), f.second.admit(reference, inputDigest)])
		expect(owners.filter((owner) => owner !== null)).toHaveLength(1)
		const owner = owners.find((value) => value !== null)
		if (!owner) throw new Error('Missing admitted owner')
		expect(await f.second.active(reference)).toMatchObject({ owner_token: owner, kind: 'execute', input_digest: inputDigest })
		expect(await f.second.get(reference)).toMatchObject({ tombstone: 0, terminated: 0 })
		const restarted = new DockerCustody(f.secondDb, f.currentAttempt.installationId, f.configurationDigest)
		const next = await restarted.prepare({ ...f.currentAttempt, attemptId: crypto.randomUUID(), fence: 999_999 }, f.targetJson)
		expect(await restarted.admit(reference, inputDigest)).toBeNull()
		expect(await restarted.admit(next, inputDigest)).toBeNull()
		const independent = await restarted.prepare({ ...attempt(), installationId: f.currentAttempt.installationId }, f.targetJson)
		expect(await restarted.admit(independent, inputDigest)).not.toBeNull()
		expect(await restarted.tombstoneAndAdmitCleanup(reference)).toBeNull()
		expect(await restarted.isSendable(reference, owner)).toBe(false)
		expect((await restarted.observation(await restarted.get(reference))).state).toBe('unknown')
		expect(await restarted.complete(reference, crypto.randomUUID(), completed, 'completed')).toBe(false)
		expect(await restarted.admit(next, inputDigest)).toBeNull()
		expect(await f.first.complete(reference, owner, completed, 'completed')).toBe(true)
		expect((await restarted.observation(await restarted.get(reference))).state).toBe('succeeded')
		const nextOwner = await restarted.admit(next, inputDigest)
		if (!nextOwner) throw new Error('Positive closure did not release the lane')
		expect(await restarted.tombstoneAndAdmitCleanup(reference)).toBeNull()
		expect(await restarted.complete(next, nextOwner, completed, 'completed')).toBe(true)
		const cleanupOwner = await restarted.tombstoneAndAdmitCleanup(reference)
		if (!cleanupOwner) throw new Error('Missing cleanup admission')
		expect(await f.first.terminated(reference, crypto.randomUUID())).toBe(false)
		expect((await f.first.observation(await f.first.get(reference))).state).toBe('unknown')
		expect(await restarted.terminated(reference, cleanupOwner)).toBe(true)
		expect((await f.first.observation(await f.first.get(reference))).state).toBe('stopped')
		expect(await f.first.admit(reference, inputDigest)).toBeNull()
	}, 15_000)

	test('concurrent distinct attempt rows share one lane, while a locally not-sent owner can close and confirm cleanup', async () => {
		const f = await setup()
		const [left, right] = await Promise.all([
			f.first.prepare(f.currentAttempt, f.targetJson),
			f.second.prepare({ ...f.currentAttempt, attemptId: crypto.randomUUID(), fence: 2 }, f.targetJson),
		])
		if (!left || !right) throw new Error('Missing prepared references')
		const owners = await Promise.all([f.first.admit(left, inputDigest), f.second.admit(right, inputDigest)])
		expect(owners.filter((owner) => owner !== null)).toHaveLength(1)
		const owner = owners[0] ?? owners[1]
		if (!owner) throw new Error('Missing admitted owner')
		const admitted = owners[0] ? left : right
		const blocked = owners[0] ? right : left
		expect(await f.second.tombstoneAndAdmitCleanup(blocked)).toBeNull()
		expect((await f.second.observation(await f.second.get(blocked))).state).toBe('unknown')
		expect(await f.second.tombstoneAndAdmitCleanup(admitted)).toBeNull()
		expect(await f.first.complete(admitted, owner, { state: 'failed', health: null, artifact: null, failure: null }, 'not-sent')).toBe(true)
		const cleanup = await f.second.tombstoneAndAdmitCleanup(admitted)
		if (!cleanup) throw new Error('Missing cleanup admission')
		expect(await f.second.terminated(admitted, cleanup)).toBe(true)
		expect((await f.first.observation(await f.first.get(admitted))).state).toBe('stopped')
		const rows = await f.firstDb.prepare('SELECT active, closure FROM execution_docker_admissions ORDER BY closure').all()
		expect(rows.results).toEqual([{ active: 0, closure: 'not-sent' }, { active: 0, closure: 'terminated' }])
	}, 15_000)

	test('a failing second batch statement rolls back input binding and owner closure, including lane locks', async () => {
		const f = await setup()
		const reference = await f.first.prepare(f.currentAttempt, f.targetJson)
		const before = await f.second.get(reference)
		const laneBefore = await f.secondDb.prepare('SELECT * FROM execution_docker_lanes').all()
		await f.firstDb.prepare('ALTER TABLE execution_docker_admissions ADD CONSTRAINT witness_reject_active CHECK (active = 0)').run()
		await guardFailure(f.first.admit(reference, inputDigest))
		expect(await f.second.get(reference)).toEqual(before)
		expect(await f.second.active(reference)).toBeNull()
		expect(await f.secondDb.prepare('SELECT * FROM execution_docker_lanes').all()).toEqual(laneBefore)
		await f.firstDb.prepare('ALTER TABLE execution_docker_admissions DROP CONSTRAINT witness_reject_active').run()
		const owner = await f.first.admit(reference, inputDigest)
		if (!owner) throw new Error('Missing admitted owner')
		const admitted = await f.second.get(reference)
		await f.firstDb.prepare('ALTER TABLE execution_docker_admissions ADD CONSTRAINT witness_reject_close CHECK (closure IS NULL)').run()
		await guardFailure(f.first.complete(reference, owner, completed, 'completed'))
		expect(await f.second.get(reference)).toEqual(admitted)
		expect(await f.second.active(reference)).toMatchObject({ owner_token: owner })
		expect((await f.second.observation(await f.second.get(reference))).state).toBe('unknown')
		await f.firstDb.prepare('ALTER TABLE execution_docker_admissions DROP CONSTRAINT witness_reject_close').run()
		expect(await f.first.complete(reference, owner, completed, 'completed')).toBe(true)
	}, 15_000)
})
