import type { AuthContext } from '@fabrika/auth'
import { BuilderError, type Plan, type Review, type Runtime, type SourceFile } from './model'
import type { DockerRuntime } from './runtime'
import { BUILDER_ORIGIN, PREVIEW_ORIGIN, STAGING_ORIGIN } from './schema'
import type { BuilderStore } from './store'

export function authorize(auth: AuthContext, action: string, projectId?: string): string {
	if (!auth.principal || !auth.can(action, projectId === undefined ? undefined : { type: 'project', value: projectId })) {
		throw new BuilderError('You do not have permission for this action on this project.', 403)
	}
	return auth.principal.id
}

export class BuilderService {
	private readonly publishing = new Set<string>()
	constructor(readonly store: BuilderStore, readonly runtime: DockerRuntime) {}

	list(auth: AuthContext) {
		return this.store.projects().filter((project) => auth.can('project.read', { type: 'project', value: project.id }))
	}

	create(auth: AuthContext, name: string, brief: string, plan: Plan) {
		const actor = authorize(auth, 'project.create')
		authorize(auth, 'project.read')
		const project = this.store.createProject(name, brief, plan, actor)
		return this.get(auth, project.id)
	}

	get(auth: AuthContext, projectId: string) {
		authorize(auth, 'project.read', projectId)
		const project = this.store.project(projectId)
		const revision = this.store.revision(project.currentRevision)
		const job = this.store.jobs().findLast((job) => job.projectId === projectId && job.revisionId === revision.id)
		const reviews = this.store.reviews(projectId)
		const review = reviews.findLast((review) => review.revisionId === revision.id)
		return {
			project,
			revision: { ...revision, files: revision.files.map((file) => ({ path: file.path, bytes: file.content.length })) },
			job: job ? { ...job, artifact: undefined } : null,
			reviews,
			preview: this.runtimeView(projectId, 'preview'),
			staging: this.runtimeView(projectId, 'staging'),
			reviewUrl: `${BUILDER_ORIGIN}/projects/${projectId}`,
			nextStep: job?.status !== 'passed'
				? 'Run check_revision and inspect get_job. Correct failures through apply_changes.'
				: review?.decision !== 'approve'
				? 'Start a preview. Ask the person to open reviewUrl, try the application and submit review. Read their saved feedback before continuing.'
				: 'The exact revision is checked and approved. Publish it to local staging when requested.',
		}
	}

	private runtimeView(projectId: string, kind: Runtime['kind']) {
		const runtime = this.store.runtime(projectId, kind)
		return runtime
			? {
				revisionId: runtime.revisionId,
				createdAt: runtime.createdAt,
				url: `${kind === 'preview' ? PREVIEW_ORIGIN : STAGING_ORIGIN}/p/${projectId}/`,
			}
			: null
	}

	readFiles(auth: AuthContext, projectId: string, paths: SourceFile['path'][]) {
		authorize(auth, 'project.read', projectId)
		const project = this.store.project(projectId)
		return {
			revisionId: project.currentRevision,
			files: this.store.revision(project.currentRevision).files.filter((file) => paths.includes(file.path)),
		}
	}

	apply(auth: AuthContext, projectId: string, baseRevision: string, changes: SourceFile[], plan: Plan) {
		const actor = authorize(auth, 'project.write', projectId)
		this.store.applyChanges(projectId, baseRevision, changes, plan, actor)
		return this.get(auth, projectId)
	}

	check(auth: AuthContext, projectId: string, revisionId: string) {
		authorize(auth, 'project.write', projectId)
		const revision = this.store.revision(revisionId)
		if (revision.projectId !== projectId) throw new BuilderError('Revision belongs to another project.', 404)
		const { artifact, ...job } = this.runtime.check(revision)
		return job
	}

	job(auth: AuthContext, jobId: string) {
		const { artifact, ...job } = this.store.job(jobId)
		authorize(auth, 'project.read', job.projectId)
		return job
	}

	async preview(auth: AuthContext, projectId: string, revisionId: string) {
		authorize(auth, 'project.write', projectId)
		await this.runtime.start(projectId, revisionId, 'preview')
		return this.get(auth, projectId)
	}

	review(auth: AuthContext, projectId: string, revisionId: string, decision: Review['decision'], note: string) {
		const actor = authorize(auth, 'project.review', projectId)
		if (auth.principal?.type !== 'user') throw new BuilderError('Review must be submitted by a signed-in person.', 403)
		return this.store.addReview(projectId, revisionId, decision, note, actor, auth.principal.label)
	}

	async publish(auth: AuthContext, projectId: string, revisionId: string) {
		authorize(auth, 'project.publish', projectId)
		this.store.approvedRevision(projectId, revisionId)
		if (this.publishing.has(projectId)) throw new BuilderError('Publication is already running for this project.')
		this.publishing.add(projectId)
		try {
			await this.runtime.start(projectId, revisionId, 'staging', () => {
				this.store.approvedRevision(projectId, revisionId)
			})
			return this.get(auth, projectId)
		} finally {
			this.publishing.delete(projectId)
		}
	}
}
