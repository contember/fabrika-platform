import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import {
	BuilderError,
	type Job,
	jobSchema,
	type Plan,
	type Project,
	projectSchema,
	type Review,
	reviewSchema,
	type Revision,
	revisionSchema,
	type Runtime,
	runtimeSchema,
	type SourceFile,
} from './model'
import { starterFiles } from './template'

export { type BuilderLimits, defaultBuilderLimits, SqlBuilderStore } from './persistence/repository'

interface StoredRow {
	document: string
}

export class BuilderStore {
	readonly db: Database

	constructor(path: string) {
		this.db = new Database(path, { create: true, strict: true })
		this.db.run('PRAGMA journal_mode = WAL')
		this.db.run(`CREATE TABLE IF NOT EXISTS records (
			kind TEXT NOT NULL, id TEXT NOT NULL, document TEXT NOT NULL,
			PRIMARY KEY (kind, id)
		)`)
		for (const job of this.jobs()) {
			if (job.status === 'running') {
				this.saveJob({ ...job, status: 'interrupted', finishedAt: new Date().toISOString(), log: `${job.log}\nBuilder restarted.` })
			}
		}
	}

	private records(kind: string): unknown[] {
		return this.db.query<StoredRow, [string]>('SELECT document FROM records WHERE kind = ? ORDER BY rowid').all(kind)
			.map((row) => JSON.parse(row.document))
	}

	private record(kind: string, id: string): unknown {
		const row = this.db.query<StoredRow, [string, string]>('SELECT document FROM records WHERE kind = ? AND id = ?').get(kind, id)
		if (!row) throw new BuilderError(`${kind} not found`, 404)
		return JSON.parse(row.document)
	}

	private save(kind: string, id: string, value: Project | Revision | Job | Review | Runtime): void {
		this.db.run('INSERT INTO records (kind, id, document) VALUES (?, ?, ?) ON CONFLICT (kind, id) DO UPDATE SET document = excluded.document', [
			kind,
			id,
			JSON.stringify(value),
		])
	}

	projects(): Project[] {
		return this.records('project').map((value) => projectSchema.parse(value))
	}
	project(id: string): Project {
		return projectSchema.parse(this.record('project', id))
	}
	revision(id: string): Revision {
		return revisionSchema.parse(this.record('revision', id))
	}
	jobs(): Job[] {
		return this.records('job').map((value) => jobSchema.parse(value))
	}
	job(id: string): Job {
		return jobSchema.parse(this.record('job', id))
	}
	reviews(projectId: string): Review[] {
		return this.records('review').map((value) => reviewSchema.parse(value)).filter((review) => review.projectId === projectId)
	}
	runtime(projectId: string, kind: Runtime['kind']): Runtime | null {
		return this.records('runtime').map((value) => runtimeSchema.parse(value)).find((runtime) =>
			runtime.projectId === projectId && runtime.kind === kind
		) ?? null
	}
	saveJob(job: Job): void {
		this.save('job', job.id, job)
	}
	saveRuntime(runtime: Runtime): void {
		this.save('runtime', `${runtime.projectId}:${runtime.kind}`, runtime)
	}

	createProject(name: string, brief: string, plan: Plan, actor: string): Project {
		const projectId = Bun.randomUUIDv7()
		const revision = this.newRevision(projectId, null, starterFiles(brief), plan, actor)
		const project: Project = { id: projectId, name, brief, createdBy: actor, createdAt: revision.createdAt, currentRevision: revision.id }
		this.db.transaction(() => {
			this.save('revision', revision.id, revision)
			this.save('project', project.id, project)
		})()
		return project
	}

	applyChanges(projectId: string, baseRevision: string, changes: SourceFile[], plan: Plan, actor: string): Revision {
		return this.db.transaction(() => {
			const project = this.project(projectId)
			if (project.currentRevision !== baseRevision) throw new BuilderError('Revision conflict. Read the project again before editing.')
			if (new Set(changes.map((change) => change.path)).size !== changes.length) throw new BuilderError('Duplicate source path', 400)
			const previous = this.revision(baseRevision)
			const files = previous.files.map((file) => changes.find((change) => change.path === file.path) ?? file)
			const revision = this.newRevision(projectId, previous.id, files, plan, actor)
			this.save('revision', revision.id, revision)
			this.save('project', projectId, { ...project, currentRevision: revision.id })
			return revision
		})()
	}

	private newRevision(projectId: string, parentId: string | null, files: SourceFile[], plan: Plan, actor: string): Revision {
		const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path))
		return {
			id: Bun.randomUUIDv7(),
			projectId,
			parentId,
			createdBy: actor,
			createdAt: new Date().toISOString(),
			files: sorted,
			plan,
			digest: createHash('sha256').update(JSON.stringify({ files: sorted, plan })).digest('hex'),
		}
	}

	addReview(projectId: string, revisionId: string, decision: Review['decision'], note: string, reviewerId: string, reviewerLabel: string): Review {
		if (this.project(projectId).currentRevision !== revisionId) throw new BuilderError('This review is stale. Open the current revision.')
		const review: Review = {
			id: Bun.randomUUIDv7(),
			projectId,
			revisionId,
			decision,
			note,
			reviewerId,
			reviewerLabel,
			createdAt: new Date().toISOString(),
		}
		this.save('review', review.id, review)
		return review
	}

	checkedJob(projectId: string, revisionId: string): Job {
		const job = this.jobs().findLast((item) => item.projectId === projectId && item.revisionId === revisionId && item.status === 'passed')
		if (!job?.artifact) throw new BuilderError('Run checks successfully on this exact revision first.')
		return job
	}

	approvedRevision(projectId: string, revisionId: string): Revision {
		if (this.project(projectId).currentRevision !== revisionId) throw new BuilderError('Only the current reviewed revision can be published.')
		const review = this.reviews(projectId).findLast((item) => item.revisionId === revisionId)
		if (review?.decision !== 'approve') throw new BuilderError('A person must approve this exact revision in the review interface first.')
		this.checkedJob(projectId, revisionId)
		return this.revision(revisionId)
	}

	close(): void {
		this.db.close()
	}
}
