import type { SqlDatabase } from '@fabrika/platform'
import { PostgresDatabase } from '@fabrika/platform-node'
import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { mutationIdentifier, mutationObject } from '../mutation-codecs'
import { SqlSourceMutationStore } from '../mutation-store'
import { runSourceOperator } from '../operator'
import { SourceTestDatabase } from './mutation-database'

const recoveryArgs = [
	'mutation',
	'recover',
	'--operation',
	'operation',
	'--worker',
	'worker',
	'--confirmed-stopped-worker',
	'worker',
	'--operator',
	'operator',
	'--stop-evidence',
	'container-stop',
	'--json',
]

test('operator recovery requires exact stopped-worker attestation, previews without writes, and records a CAS audit', async () => {
	const db = new SourceTestDatabase()
	try {
		const store = new SqlSourceMutationStore(db)
		await store.initialize()
		await store.reserve('operation', 'repository', { content: 'immutable' })
		await store.claim('operation', 'worker')
		await store.save('operation', 'worker', 'unknown', null)
		const missingConfirmation = recoveryArgs.filter((arg) => arg !== '--confirmed-stopped-worker')
		expect((await runSourceOperator(missingConfirmation, { database: db })).exitCode).toBe(2)
		const mismatch = [...recoveryArgs]
		const index = mismatch.indexOf('--confirmed-stopped-worker')
		mismatch[index + 1] = 'other'
		expect((await runSourceOperator(mismatch, { database: db })).exitCode).toBe(3)
		expect((await store.read('operation'))?.workerId).toBe('worker')
		const dryRun = await runSourceOperator([...recoveryArgs, '--dry-run'], { database: db })
		expect(dryRun.exitCode).toBe(0)
		expect((await store.read('operation'))?.workerId).toBe('worker')
		expect((await db.prepare('SELECT audit_id FROM source_mutation_worker_recoveries').all<unknown>()).results).toHaveLength(0)
		const result = await runSourceOperator(recoveryArgs, { database: db })
		expect(result.exitCode).toBe(0)
		expect(result.stderr).toBe('')
		const raw: unknown = JSON.parse(result.stdout)
		const receipt = mutationObject(raw, ['auditId', 'operationId', 'stoppedWorkerId', 'operatorId', 'recoveredAt', 'state', 'requestDigest'])
		expect(receipt['operationId']).toBe('operation')
		expect(receipt['stoppedWorkerId']).toBe('worker')
		expect(receipt['state']).toBe('unknown')
		expect((await runSourceOperator(recoveryArgs, { database: db })).exitCode).toBe(5)
		expect((await db.prepare('SELECT audit_id FROM source_mutation_worker_recoveries').all<unknown>()).results).toHaveLength(1)
	} finally {
		db.sqlite.close()
	}
})

test('operator discovery needs no credentials and database failures never echo credentials', async () => {
	expect((await runSourceOperator(['--help'], { env: {} })).stdout).toContain('external confirmation')
	expect((await runSourceOperator(['commands', '--json'], { env: {} })).exitCode).toBe(0)
	const result = await runSourceOperator(['mutation', 'inspect', '--operation', 'operation', '--json'], {
		env: { FABRIKA_SOURCE_DATABASE_URL: 'secret-invalid-database-url' },
	})
	expect(result.exitCode).toBe(4)
	expect(result.stdout + result.stderr).not.toContain('secret-invalid')
})

async function crashAndRecover(database: SqlDatabase, env: Readonly<Record<string, string>>, expectedState: 'intent' | 'unknown'): Promise<void> {
	const store = new SqlSourceMutationStore(database)
	await store.initialize()
	const child = Bun.spawn({
		cmd: [
			'bun',
			'-e',
			`
			import { Database } from 'bun:sqlite'
			import { PostgresDatabase } from '@fabrika/platform-node'
			import { SqlSourceMutationStore } from './src/mutation-store'
			import { SourceTestDatabase } from './src/__tests__/mutation-database'
			const path = process.env.SOURCE_CRASH_TEST_SQLITE
			const schema = process.env.SOURCE_CRASH_TEST_SCHEMA
			const url = process.env.FABRIKA_TEST_POSTGRES_URL
			const db = path !== undefined ? new SourceTestDatabase(new Database(path))
				: url !== undefined && schema !== undefined && /^source_recovery_[a-f0-9]+$/.test(schema)
				? PostgresDatabase.connect(url, { connection: { search_path: schema }, max: 1 }) : undefined
			if (db === undefined) process.exit(2)
			const store = new SqlSourceMutationStore(db)
			await store.reserve('crash-operation', 'crash-repository', { author: 'builder', timestamp: 1790899200 })
			await store.claim('crash-operation', 'crash-worker')
			if (process.env.SOURCE_CRASH_TEST_STAGE === 'unknown') await store.prepareDispatch('crash-operation', 'crash-worker')
			process.stdout.write('ready:crash-worker\\n')
			await new Promise(() => { setInterval(() => {}, 60000) })
		`,
		],
		cwd: join(import.meta.dir, '..', '..'),
		env: { ...process.env, ...env, SOURCE_CRASH_TEST_STAGE: expectedState },
		stdout: 'pipe',
		stderr: 'ignore',
	})
	try {
		const reader = child.stdout.getReader()
		try {
			const ready = await reader.read()
			expect(ready.done).toBe(false)
			expect(new TextDecoder().decode(ready.value)).toBe('ready:crash-worker\n')
		} finally {
			reader.releaseLock()
		}
		await expect(store.claim('crash-operation', 'new-worker')).rejects.toThrow('busy')
		child.kill('SIGKILL')
		await child.exited
		const args = [
			'mutation',
			'recover',
			'--operation',
			'crash-operation',
			'--worker',
			'crash-worker',
			'--confirmed-stopped-worker',
			'crash-worker',
			'--operator',
			'operator',
			'--stop-evidence',
			`process-exit:${child.pid}`,
			'--json',
		]
		const result = await runSourceOperator(args, { database })
		expect(result.exitCode).toBe(0)
		const raw: unknown = JSON.parse(result.stdout)
		const receipt = mutationObject(raw, ['auditId', 'operationId', 'stoppedWorkerId', 'operatorId', 'recoveredAt', 'state', 'requestDigest'])
		expect(receipt['state']).toBe(expectedState)
		expect((await store.read('crash-operation'))?.workerId).toBeNull()
		await store.claim('crash-operation', 'new-worker')
		await expect(store.save('crash-operation', 'crash-worker', 'complete', null, {})).rejects.toThrow('conflict')
		expect(
			await database.prepare('SELECT stopped_worker_id, operator_id, prior_state FROM source_mutation_worker_recoveries WHERE audit_id = ?').bind(
				mutationIdentifier(receipt['auditId']),
			).first<unknown>(),
		).toEqual({ stopped_worker_id: 'crash-worker', operator_id: 'operator', prior_state: expectedState })
		expect((await store.read('crash-operation'))?.intent).toContain('"timestamp":1790899200}')
	} finally {
		child.kill('SIGKILL')
		await child.exited
	}
}

for (const stage of ['intent', 'unknown']) {
	if (stage !== 'intent' && stage !== 'unknown') continue
	test(`hard-crashed SQLite worker recovers with fencing and preserves ${stage} dispatch stage`, async () => {
		const dir = mkdtempSync(join(import.meta.dir, 'source-crash-'))
		const path = join(dir, 'source.sqlite')
		const db = new SourceTestDatabase(new Database(path))
		try {
			await crashAndRecover(db, { SOURCE_CRASH_TEST_SQLITE: path }, stage)
		} finally {
			db.sqlite.close()
			rmSync(dir, { recursive: true, force: true })
		}
	})
}

const postgresUrl = process.env['FABRIKA_TEST_POSTGRES_URL']
test('hard-crashed Postgres worker recovers through an atomic audited CAS in an isolated schema', async () => {
	if (postgresUrl === undefined) throw new Error('missing Postgres test configuration')
	const schema = `source_recovery_${randomUUID().replaceAll('-', '')}`
	const admin = PostgresDatabase.connect(postgresUrl)
	let db: PostgresDatabase | undefined
	try {
		await admin.prepare(`CREATE SCHEMA ${schema}`).run()
		db = PostgresDatabase.connect(postgresUrl, { connection: { search_path: schema }, max: 2 })
		await crashAndRecover(db, { SOURCE_CRASH_TEST_SCHEMA: schema }, 'unknown')
	} finally {
		await db?.close()
		await admin.prepare(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).run()
		await admin.close()
	}
})
