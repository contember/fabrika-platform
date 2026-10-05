import { uuidv7 } from '@fabrika/auth-core'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import { PostgresDatabase } from '../../../platform-node/src/sql-postgres'
import { boundStarterFiles } from '../bindings'
import { testBinding, testDefinition, testPlan } from '../consumer/test-harness'
import { exportBuilderBackup, restoreBuilderBackup } from './backup'
import { SqlBuilderStore } from './repository'
import { MemoryBlobs } from './test-harness'

const { FABRIKA_TEST_POSTGRES_URL: url } = process.env
const projectCountSchema = z.object({ projects: z.number().int() })
const countSchema = z.object({ count: z.number().int() })
const quotaSchema = projectCountSchema.extend({ source_bytes: z.number().int() })
if (!url) console.info('Bound creation Postgres tests skipped: set FABRIKA_TEST_POSTGRES_URL.')

describe.skipIf(!url)('bound creation across independent Postgres clients', () => {
	const schema = `builder_bound_${uuidv7().replaceAll('-', '')}`
	const restoreSchema = `${schema}_restore`
	let firstDb: PostgresDatabase
	let secondDb: PostgresDatabase
	let restoredDb: PostgresDatabase
	let first: SqlBuilderStore
	let second: SqlBuilderStore
	let restored: SqlBuilderStore

	beforeAll(async () => {
		if (!url) throw new Error('Postgres URL missing')
		const admin = PostgresDatabase.connect(url)
		try {
			await admin.prepare(`CREATE SCHEMA ${schema}`).run()
			await admin.prepare(`CREATE SCHEMA ${restoreSchema}`).run()
		} finally {
			await admin.close()
		}
		firstDb = PostgresDatabase.connect(url, { connection: { search_path: schema }, max: 2 })
		secondDb = PostgresDatabase.connect(url, { connection: { search_path: schema }, max: 2 })
		restoredDb = PostgresDatabase.connect(url, { connection: { search_path: restoreSchema }, max: 2 })
		for (const filename of ['0001_builder.sql', '0002_execution_handles.sql', '0003_project_bindings.sql']) {
			const sql = readFileSync(`${import.meta.dir}/migrations/${filename}`, 'utf8')
			await firstDb.prepare(sql).run()
			await restoredDb.prepare(sql).run()
		}
		first = new SqlBuilderStore(firstDb)
		second = new SqlBuilderStore(secondDb)
		restored = new SqlBuilderStore(restoredDb)
	})

	afterAll(async () => {
		if (!url) return
		await firstDb?.close()
		await secondDb?.close()
		await restoredDb?.close()
		const admin = PostgresDatabase.connect(url)
		try {
			await admin.prepare(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).run()
			await admin.prepare(`DROP SCHEMA IF EXISTS ${restoreSchema} CASCADE`).run()
		} finally {
			await admin.close()
		}
	})

	test('same creation retry has one project, revision and quota charge; binding aliases cannot claim the app/environment', async () => {
		const binding = testBinding('bound-equipment')
		const definition = testDefinition('Equipment')
		const input = {
			bindingId: binding.id,
			name: 'Equipment',
			brief: 'Track equipment.',
			plan: testPlan,
			definition,
			idempotencyKey: 'create-equipment',
		}
		const files = boundStarterFiles(input.name, input.brief, definition)
		const projects = await Promise.all([
			first.createBoundProject(input, binding, 'employee', files),
			second.createBoundProject(input, binding, 'employee', files),
		])
		const project = projects[0]
		if (!project) throw new Error('Creation did not return a project')
		expect(projects[1]?.id).toBe(project.id)
		expect(projectCountSchema.parse(await firstDb.prepare('SELECT projects FROM builder_quota').first())).toEqual({ projects: 1 })
		expect(countSchema.parse(await firstDb.prepare('SELECT CAST(COUNT(*) AS INTEGER) AS count FROM builder_projects').first())).toEqual({ count: 1 })
		expect(countSchema.parse(await firstDb.prepare('SELECT CAST(COUNT(*) AS INTEGER) AS count FROM builder_revisions').first())).toEqual({ count: 1 })
		const quota = quotaSchema.parse(await firstDb.prepare('SELECT projects, CAST(source_bytes AS INTEGER) AS source_bytes FROM builder_quota').first())
		await expect(second.createBoundProject({ ...input, name: 'Different' }, binding, 'employee', files)).rejects.toThrow('different input')
		const alias = { ...binding, id: uuidv7() }
		await expect(second.createBoundProject({ ...input, bindingId: alias.id, idempotencyKey: 'other-creation' }, alias, 'other-employee', files))
			.rejects.toThrow('Binding unavailable')
		expect(quotaSchema.parse(await firstDb.prepare('SELECT projects, CAST(source_bytes AS INTEGER) AS source_bytes FROM builder_quota').first()))
			.toEqual(quota)
		expect(await second.binding(project.id)).toEqual({ formatVersion: 1, projectId: project.id, createdBy: 'employee', binding })

		const backup = await exportBuilderBackup(first, new MemoryBlobs(), 'postgres')
		await restoreBuilderBackup(restored, new MemoryBlobs(), backup)
		expect(await restored.project(project.id)).toEqual(project)
		expect(await restored.binding(project.id)).toEqual(await first.binding(project.id))
		expect(await restored.revision(project.currentRevision)).toEqual(await first.revision(project.currentRevision))
		expect((await restored.createBoundProject(input, binding, 'employee', files)).id).toBe(project.id)
	})

	test('conflicting simultaneous creation cannot persist the losing request or consume its quota', async () => {
		const binding = testBinding('bound-training')
		const definition = testDefinition('Course')
		const input = { bindingId: binding.id, name: 'Courses', brief: 'Track training.', plan: testPlan, definition, idempotencyKey: 'create-training' }
		const files = boundStarterFiles(input.name, input.brief, definition)
		const outcomes = await Promise.allSettled([
			first.createBoundProject(input, binding, 'employee', files),
			second.createBoundProject({ ...input, name: 'Different courses' }, binding, 'employee', files),
		])
		expect(outcomes.filter(result => result.status === 'fulfilled')).toHaveLength(1)
		const rejected = outcomes.find(result => result.status === 'rejected')
		if (rejected?.status !== 'rejected') throw new Error('Expected a conflicting creation refusal')
		expect(rejected.reason).toMatchObject({ message: 'Idempotency key was used for a different input' })
		expect(countSchema.parse(
			await firstDb.prepare('SELECT CAST(COUNT(*) AS INTEGER) AS count FROM builder_project_creations WHERE idempotency_key = ?').bind(
				input.idempotencyKey,
			).first(),
		))
			.toEqual({ count: 1 })
		expect(countSchema.parse(
			await firstDb.prepare('SELECT CAST(COUNT(*) AS INTEGER) AS count FROM builder_project_bindings WHERE app_id = ?').bind(binding.application.appId)
				.first(),
		))
			.toEqual({ count: 1 })
		expect(projectCountSchema.parse(await firstDb.prepare('SELECT projects FROM builder_quota').first())).toEqual({ projects: 2 })
	})
})
