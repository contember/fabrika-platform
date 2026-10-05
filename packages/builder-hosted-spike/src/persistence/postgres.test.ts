import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { PostgresDatabase } from '../../../platform-node/src/sql-postgres'
import { exportBuilderBackup, restoreBuilderBackup } from './backup'
import { SqlBuilderStore } from './repository'
import { MemoryBlobs } from './test-harness'

const { FABRIKA_TEST_POSTGRES_URL: url } = process.env
if (!url) console.info('Builder Postgres tests skipped: set FABRIKA_TEST_POSTGRES_URL (postgres:17 on port 55433).')

describe.skipIf(!url)('builder repository on real Postgres', () => {
	let db: PostgresDatabase
	let restoredDb: PostgresDatabase
	let store: SqlBuilderStore
	let restoredStore: SqlBuilderStore
	const schema = `builder_test_${Bun.randomUUIDv7().replaceAll('-', '')}`
	const restoreSchema = `${schema}_restore`
	beforeAll(async () => {
		if (!url) throw new Error('Postgres URL missing')
		const admin = PostgresDatabase.connect(url)
		await admin.prepare(`CREATE SCHEMA ${schema}`).run()
		await admin.prepare(`CREATE SCHEMA ${restoreSchema}`).run()
		await admin.close()
		db = PostgresDatabase.connect(url, { connection: { search_path: schema }, max: 4 })
		restoredDb = PostgresDatabase.connect(url, { connection: { search_path: restoreSchema }, max: 2 })
		const sql = readFileSync(`${import.meta.dir}/migrations/0001_builder.sql`, 'utf8')
		await db.prepare(sql).run()
		await restoredDb.prepare(sql).run()
		const handles = readFileSync(`${import.meta.dir}/migrations/0002_execution_handles.sql`, 'utf8')
		await db.prepare(handles).run()
		await restoredDb.prepare(handles).run()
		const bindings = readFileSync(`${import.meta.dir}/migrations/0003_project_bindings.sql`, 'utf8')
		await db.prepare(bindings).run()
		await restoredDb.prepare(bindings).run()
		store = new SqlBuilderStore(db)
		restoredStore = new SqlBuilderStore(restoredDb)
	})
	afterAll(async () => {
		if (!url) return
		await db?.close()
		await restoredDb?.close()
		const admin = PostgresDatabase.connect(url)
		await admin.prepare(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).run()
		await admin.prepare(`DROP SCHEMA IF EXISTS ${restoreSchema} CASCADE`).run()
		await admin.close()
	})
	test('concurrent idempotent acceptance, fenced finish, immutable edit CAS and snapshot restore', async () => {
		const plan = { summary: 'Requests.', decisions: ['SQLite storage.'], acceptance: ['Requests persist.'] }
		const project = await store.createProject('Requests', 'Track requests.', plan, 'creator')
		const input = { projectId: project.id, revisionId: project.currentRevision, actor: 'creator', idempotencyKey: 'same' }
		const [first, second] = await Promise.all([store.accept({ ...input, kind: 'check' }), store.accept({ ...input, kind: 'check' })])
		expect(first.id).toBe(second.id)
		const holder = Bun.randomUUIDv7()
		const claims = await Promise.all([store.claim(first.id, holder, 30_000), store.claim(first.id, Bun.randomUUIDv7(), 30_000)])
		expect(claims.filter(Boolean)).toHaveLength(1)
		const claim = claims.find((item) => item !== null)
		if (!claim) throw new Error('Expected one claim')
		const blobs = new MemoryBlobs()
		const bytes = new TextEncoder().encode('console.log("built")')
		const artifact = await store.reserveArtifact(claim, bytes)
		await blobs.put(artifact.key, new Uint8Array(bytes).buffer)
		await store.finishCheck(claim, blobs, artifact.id)
		const edits = await Promise.allSettled([
			store.applyChanges(project.id, project.currentRevision, [], { ...plan, decisions: ['One.'] }, 'creator'),
			store.applyChanges(project.id, project.currentRevision, [], { ...plan, decisions: ['Two.'] }, 'creator'),
		])
		expect(edits.filter((item) => item.status === 'fulfilled')).toHaveLength(1)
		const backup = await exportBuilderBackup(store, blobs, 'postgres')
		const restoredBlobs = new MemoryBlobs()
		await restoreBuilderBackup(restoredStore, restoredBlobs, backup)
		expect((await restoredStore.project(project.id)).currentRevision).toBe((await store.project(project.id)).currentRevision)
		expect((await restoredStore.checkedJob(project.id, project.currentRevision)).artifact).toBe(artifact.id)
	})
})
