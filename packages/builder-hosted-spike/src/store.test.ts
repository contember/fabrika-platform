import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Job, Plan } from './model'
import { fileSchema } from './model'
import { BuilderStore } from './store'

const plan: Plan = { summary: 'Track team requests.', decisions: ['SQLite storage.'], acceptance: ['A submitted request appears in the list.'] }
const stores: BuilderStore[] = []
const paths: string[] = []

afterEach(() => {
	for (const store of stores.splice(0)) store.close()
	for (const path of paths.splice(0)) rmSync(path, { recursive: true, force: true })
})

function memoryStore(): BuilderStore {
	const store = new BuilderStore(':memory:')
	stores.push(store)
	return store
}

function passedJob(projectId: string, revisionId: string): Job {
	return {
		id: Bun.randomUUIDv7(),
		projectId,
		revisionId,
		status: 'passed',
		log: '2 tests passed',
		createdAt: new Date().toISOString(),
		finishedAt: new Date().toISOString(),
		artifact: 'console.log("built app")',
	}
}

test('concurrent edits cannot overwrite a newer revision or inherit its approval', () => {
	const store = memoryStore()
	const project = store.createProject('Requests', 'Track requests.', plan, 'creator')
	store.saveJob(passedJob(project.id, project.currentRevision))
	store.addReview(project.id, project.currentRevision, 'approve', 'Tested the form.', 'person', 'reviewer@example.test')
	expect(store.approvedRevision(project.id, project.currentRevision).id).toBe(project.currentRevision)
	const revision = store.applyChanges(project.id, project.currentRevision, [{ path: 'src/server.ts', content: 'changed' }], plan, 'coder')
	expect(() => store.applyChanges(project.id, project.currentRevision, [{ path: 'src/server.ts', content: 'stale' }], plan, 'coder')).toThrow(
		'Revision conflict',
	)
	expect(() => store.addReview(project.id, project.currentRevision, 'approve', '', 'person', 'reviewer')).toThrow('stale')
	expect(() => store.approvedRevision(project.id, project.currentRevision)).toThrow('current')
	store.saveJob(passedJob(project.id, revision.id))
	expect(() => store.approvedRevision(project.id, revision.id)).toThrow('person must approve')
	expect(store.reviews(project.id)).toHaveLength(1)
	store.addReview(project.id, revision.id, 'approve', 'Reviewed the change.', 'person', 'reviewer')
	expect(store.approvedRevision(project.id, revision.id).id).toBe(revision.id)
})

test('requested changes supersede an earlier approval of the same revision', () => {
	const store = memoryStore()
	const project = store.createProject('Requests', 'Track requests.', plan, 'creator')
	store.saveJob(passedJob(project.id, project.currentRevision))
	store.addReview(project.id, project.currentRevision, 'approve', '', 'person', 'reviewer')
	store.addReview(project.id, project.currentRevision, 'changes_requested', 'Fix the label.', 'person', 'reviewer')
	expect(() => store.approvedRevision(project.id, project.currentRevision)).toThrow('person must approve')
})

test('approval alone and a passed check of another revision cannot authorize publication', () => {
	const store = memoryStore()
	const project = store.createProject('Requests', 'Track requests.', plan, 'creator')
	store.addReview(project.id, project.currentRevision, 'approve', '', 'person', 'reviewer')
	store.saveJob(passedJob(project.id, Bun.randomUUIDv7()))
	expect(() => store.approvedRevision(project.id, project.currentRevision)).toThrow('exact revision')
})

test('revisions include the review plan in their immutable digest', () => {
	const store = memoryStore()
	const project = store.createProject('Requests', 'Track requests.', plan, 'creator')
	const first = store.revision(project.currentRevision)
	const next = store.applyChanges(project.id, first.id, [], { ...plan, decisions: ['Another decision.'] }, 'coder')
	expect(next.digest).not.toBe(first.digest)
	expect(store.revision(first.id).plan.decisions).toEqual(['SQLite storage.'])
})

test('source input refuses path traversal and duplicate paths', () => {
	expect(fileSchema.safeParse({ path: '../../iam.env', content: 'read' }).success).toBe(false)
	const store = memoryStore()
	const project = store.createProject('Requests', 'Track requests.', plan, 'creator')
	expect(() =>
		store.applyChanges(
			project.id,
			project.currentRevision,
			[
				{ path: 'src/app.ts', content: 'one' },
				{ path: 'src/app.ts', content: 'two' },
			],
			plan,
			'coder',
		)
	).toThrow('Duplicate source')
})

test('restart retains revisions, feedback and staging while interrupting unfinished checks', () => {
	const directory = mkdtempSync(join(tmpdir(), 'fabrika-builder-'))
	paths.push(directory)
	const path = join(directory, 'state.sqlite')
	const first = new BuilderStore(path)
	const project = first.createProject('Requests', 'Track requests.', plan, 'creator')
	const job = { ...passedJob(project.id, project.currentRevision), status: 'running', finishedAt: null }
	first.saveJob({ ...job, status: 'running' })
	first.addReview(project.id, project.currentRevision, 'changes_requested', 'Change title.', 'person', 'reviewer')
	first.saveRuntime({
		projectId: project.id,
		revisionId: project.currentRevision,
		jobId: job.id,
		container: 'private-runtime',
		kind: 'staging',
		createdAt: project.createdAt,
	})
	first.close()
	const recovered = new BuilderStore(path)
	stores.push(recovered)
	expect(recovered.project(project.id)).toEqual(project)
	expect(recovered.reviews(project.id)[0]?.note).toBe('Change title.')
	expect(recovered.runtime(project.id, 'staging')?.revisionId).toBe(project.currentRevision)
	expect(recovered.job(job.id).status).toBe('interrupted')
})
