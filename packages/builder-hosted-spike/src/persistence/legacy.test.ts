import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { BuilderStore } from '../store'
import { restoreBuilderBackup } from './backup'
import { exportLegacyBuilder } from './legacy'
import { MemoryBlobs, sqliteHarness } from './test-harness'

test('read-only legacy migration retains source, plans and review history without reviving jobs or containers', async () => {
	const root = await mkdtemp('/tmp/opencode/builder-legacy-')
	const path = join(root, 'state.sqlite')
	const legacy = new BuilderStore(path)
	const target = sqliteHarness()
	try {
		const plan = { summary: 'Requests.', decisions: ['SQLite storage.'], acceptance: ['Requests persist.'] }
		const project = legacy.createProject('Requests', 'Track requests.', plan, 'creator')
		const old = legacy.revision(project.currentRevision)
		const revision = legacy.applyChanges(project.id, old.id, [{ path: 'src/app.ts', content: 'edited source' }], plan, 'creator')
		legacy.addReview(project.id, revision.id, 'changes_requested', 'Saved feedback.', 'person', 'Reviewer')
		const jobId = Bun.randomUUIDv7()
		legacy.saveJob({
			id: jobId,
			projectId: project.id,
			revisionId: revision.id,
			status: 'running',
			log: '',
			createdAt: project.createdAt,
			finishedAt: null,
			artifact: null,
		})
		legacy.saveRuntime({
			projectId: project.id,
			revisionId: revision.id,
			jobId,
			kind: 'preview',
			container: 'legacy-container',
			createdAt: project.createdAt,
		})
		const backup = exportLegacyBuilder(path)
		expect(legacy.job(jobId).status).toBe('running')
		await restoreBuilderBackup(target.store, new MemoryBlobs(), backup)
		expect(await target.store.revision(old.id)).toEqual(old)
		expect(await target.store.revision(revision.id)).toEqual(revision)
		expect((await target.store.reviews(project.id)).items[0]?.note).toBe('Saved feedback.')
		expect(await target.store.runtime(project.id, 'preview')).toBeNull()
		expect((await target.store.operations(project.id)).items).toHaveLength(0)
	} finally {
		legacy.close()
		target.sqlite.close()
		await rm(root, { recursive: true, force: true })
	}
})
