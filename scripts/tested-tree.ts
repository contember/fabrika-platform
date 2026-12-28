// Whether a pull request's CI already passed a tree. `ci.yml`'s tree gate asks it for a push to main and skips the jobs
// that passed; `release:tag` asks it again for a push run that skipped them. Anything unexpected counts as not passed.

import { $ } from 'bun'
import { appendFile } from 'node:fs/promises'
import { z } from 'zod'

const CI_WORKFLOW = '.github/workflows/ci.yml'

/** The artifact in which a pull request's run records the tree of the merge commit its jobs check out. */
export const testedTreeArtifact = (tree: string): string => `ci-tree-${tree}`

/** The whole CI: every job of `ci.yml` that runs for a pull request and tests something (`tested-tree.test.ts` compares them). */
export const WHOLE_CI_JOBS: readonly string[] = [
	'Quality',
	'Test shard 1/4 with PostgreSQL 18 and S3',
	'Test shard 2/4 with PostgreSQL 18 and S3',
	'Test shard 3/4 with PostgreSQL 18 and S3',
	'Test shard 4/4 with PostgreSQL 18 and S3',
	'Build deployable artifacts',
	'Build the proxy image',
	"Build the AWS platform services' image",
	'Build the Cloudflare runner image',
	'Verify release artifacts',
	'Check the OpenTofu modules',
]

export interface GitHubRepository {
	/** `<owner>/<name>` */
	readonly name: string
	/** GitHub's answer for a path below `repos/<owner>/<name>/`. */
	readonly read: (path: string) => Promise<unknown>
}

export const gitHubRepository = (name: string): GitHubRepository => ({
	name,
	read: async (path) => {
		const result = await $`gh api --hostname github.com ${`repos/${name}/${path}`}`.quiet().nothrow()
		if (result.exitCode !== 0) throw new Error(`GitHub did not answer ${path}: ${result.stderr.toString().trim()}`)
		return result.json()
	},
})

const jobsSchema = z.object({ jobs: z.array(z.object({ name: z.string(), conclusion: z.string().nullable() })) })

/** Whether every job of the whole CI succeeded in the run: a skipped one did not. */
export const ranWholeCi = async (repository: GitHubRepository, run: number): Promise<boolean> => {
	const { jobs } = jobsSchema.parse(await repository.read(`actions/runs/${run}/jobs?per_page=100`))
	const succeeded = new Set(jobs.filter((job) => job.conclusion === 'success').map((job) => job.name))
	return WHOLE_CI_JOBS.every((name) => succeeded.has(name))
}

const artifactsSchema = z.object({
	artifacts: z.array(z.object({
		name: z.string(),
		expired: z.boolean(),
		workflow_run: z.object({ id: z.number(), repository_id: z.number(), head_repository_id: z.number() }),
	})),
})

const runSchema = z.object({
	path: z.string(),
	event: z.string(),
	status: z.string(),
	conclusion: z.string().nullable(),
	run_attempt: z.number(),
	html_url: z.string(),
	head_repository: z.object({ full_name: z.string() }).nullable(),
	head_commit: z.object({ tree_id: z.string() }),
})

/**
 * The URL of a pull request's run in which the whole CI passed the tree, at its first attempt.
 *
 * A run can write any artifact name, so the artifact alone proves nothing: GitHub's own record must say that the run's
 * branch is in this repository, not a fork, and that its head has the tree. The artifact adds that the merge with the
 * base, which the jobs test, had the same tree.
 */
export const passedPullRequestRun = async (repository: GitHubRepository, tree: string): Promise<string | undefined> => {
	const name = testedTreeArtifact(tree)
	const { artifacts } = artifactsSchema.parse(await repository.read(`actions/artifacts?name=${name}&per_page=100`))
	for (const artifact of artifacts) {
		const { id, repository_id, head_repository_id } = artifact.workflow_run
		if (artifact.name !== name || artifact.expired || head_repository_id !== repository_id) continue
		const run = runSchema.parse(await repository.read(`actions/runs/${id}`))
		const passed = run.path === CI_WORKFLOW && run.event === 'pull_request' && run.status === 'completed' && run.conclusion === 'success'
			&& run.run_attempt === 1 && run.head_repository?.full_name === repository.name && run.head_commit.tree_id === tree
		if (passed && await ranWholeCi(repository, id)) return run.html_url
	}
	return undefined
}

const main = async (): Promise<void> => {
	const env = z.object({ GITHUB_REPOSITORY: z.string(), GITHUB_OUTPUT: z.string() }).parse(Bun.env)
	const tree = (await $`git rev-parse ${'HEAD^{tree}'}`.text()).trim()
	const run = await passedPullRequestRun(gitHubRepository(env.GITHUB_REPOSITORY), tree)
	console.info(run === undefined ? `No pull request's run passed the tree ${tree}: running every job` : `The tree ${tree} passed in ${run}`)
	if (run !== undefined) await appendFile(env.GITHUB_OUTPUT, `run=${run}\n`)
}

if (import.meta.main) {
	try {
		await main()
	} catch (error) {
		console.warn(
			`::warning::Could not check whether a pull request passed this tree; running every job. ${error instanceof Error ? error.message : ''}`,
		)
	}
}
