import { describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import { type GitHubRepository, passedPullRequestRun, testedTreeArtifact, WHOLE_CI_JOBS } from '../tested-tree'

const TREE = 'a'.repeat(40)
const artifact = { name: `ci-tree-${TREE}`, expired: false, workflow_run: { id: 7, repository_id: 1, head_repository_id: 1 } }
const run = {
	path: '.github/workflows/ci.yml',
	event: 'pull_request',
	status: 'completed',
	conclusion: 'success',
	run_attempt: 1,
	html_url: 'https://ci/7',
	head_repository: { full_name: 'owner/name' },
	head_commit: { tree_id: TREE },
}
const jobs = WHOLE_CI_JOBS.map((name) => ({ name, conclusion: 'success' }))

interface Answers {
	readonly artifact?: object
	readonly run?: object
	readonly jobs?: readonly object[]
}

const github = (answers: Answers): GitHubRepository => {
	const responses: Record<string, unknown> = {
		[`actions/artifacts?name=ci-tree-${TREE}&per_page=100`]: { artifacts: [{ ...artifact, ...answers.artifact }] },
		'actions/runs/7': { ...run, ...answers.run },
		'actions/runs/7/jobs?per_page=100': { jobs: answers.jobs ?? jobs },
	}
	return {
		name: 'owner/name',
		read: (path) => path in responses ? Promise.resolve(responses[path]) : Promise.reject(new Error(`unexpected request: ${path}`)),
	}
}

describe('a tree passed in a pull request', () => {
	test('when the whole CI succeeded on it', async () => {
		expect(await passedPullRequestRun(github({}), TREE)).toBe('https://ci/7')
	})

	const doubts: Readonly<Record<string, Answers>> = {
		'an artifact of a fork': { artifact: { workflow_run: { ...artifact.workflow_run, head_repository_id: 2 } } },
		'an artifact of another tree': { artifact: { name: `ci-tree-${'b'.repeat(40)}` } },
		'an expired artifact': { artifact: { expired: true } },
		'a run of a fork': { run: { head_repository: { full_name: 'fork/name' } } },
		'a run of a deleted fork': { run: { head_repository: null } },
		'a run whose head has another tree than its artifact says': { run: { head_commit: { tree_id: 'b'.repeat(40) } } },
		'a run of another workflow file': { run: { path: '.github/workflows/other.yml' } },
		'a push run': { run: { event: 'push' } },
		'a re-run': { run: { run_attempt: 2 } },
		'a run in progress': { run: { status: 'in_progress', conclusion: null } },
		'a cancelled run': { run: { conclusion: 'cancelled' } },
		'a failed run': { run: { conclusion: 'failure' } },
		'a run that skipped a job': { jobs: jobs.with(0, { name: 'Quality', conclusion: 'skipped' }) },
		'a run without one of the jobs': { jobs: jobs.slice(1) },
	}
	for (const [doubt, answers] of Object.entries(doubts)) {
		test(`not by ${doubt}`, async () => {
			expect(await passedPullRequestRun(github(answers), TREE)).toBeUndefined()
		})
	}

	test('not when there is no record', async () => {
		expect(await passedPullRequestRun({ name: 'owner/name', read: () => Promise.resolve({ artifacts: [] }) }, TREE)).toBeUndefined()
	})
})

describe('the gate outputs no run, and does not fail', () => {
	const gate = async (gh: string): Promise<{ readonly exitCode: number; readonly output: string; readonly stderr: string }> => {
		const directory = await mkdtemp(join(tmpdir(), 'fabrika-tree-gate-'))
		try {
			await writeFile(join(directory, 'gh'), `#!/bin/sh\n${gh}\n`, { mode: 0o755 })
			const output = join(directory, 'output')
			await writeFile(output, '')
			const child = Bun.spawn([process.execPath, resolve(import.meta.dir, '..', 'tested-tree.ts')], {
				env: { PATH: `${directory}:${Bun.env['PATH']}`, GITHUB_REPOSITORY: 'owner/name', GITHUB_OUTPUT: output },
				cwd: resolve(import.meta.dir, '..', '..'),
				stdout: 'pipe',
				stderr: 'pipe',
			})
			const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
			return { exitCode, output: await readFile(output, 'utf8'), stderr }
		} finally {
			await rm(directory, { recursive: true, force: true })
		}
	}

	test('without a record', async () => {
		expect(await gate(`echo '{"artifacts":[]}'`)).toEqual({ exitCode: 0, output: '', stderr: '' })
	})

	test('when GitHub does not answer', async () => {
		const { exitCode, output, stderr } = await gate('echo "HTTP 502" >&2; exit 1')
		expect({ exitCode, output }).toEqual({ exitCode: 0, output: '' })
		expect(stderr).toContain('::warning::Could not check')
		expect(stderr).toContain('HTTP 502')
	})
})

describe('ci.yml', async () => {
	const jobSchema = z.object({
		name: z.string(),
		needs: z.string().transform((job) => [job]).or(z.array(z.string())).default([]),
		if: z.string().default(''),
		strategy: z.object({ matrix: z.object({ shard: z.array(z.number()) }) }).optional(),
		'continue-on-error': z.boolean().default(false),
		outputs: z.record(z.string()).default({}),
		steps: z.array(z.object({ id: z.string().optional(), run: z.string().optional(), with: z.record(z.unknown()).optional() })),
	})
	const text = await Bun.file(resolve(import.meta.dir, '..', '..', '.github/workflows/ci.yml')).text()
	const ci = z.object({ jobs: z.record(jobSchema) }).parse(Bun.YAML.parse(text)).jobs
	const { 'nightly-gate': _nightly, 'tree-gate': treeGate, 'tested-tree': testedTree, 'test-passed-before': passedBefore, ...rest } = ci
	const tests = Object.values(rest).filter((job) => !job.if.includes("github.event_name == 'schedule'"))
	const names = (job: z.infer<typeof jobSchema>): string[] =>
		(job.strategy?.matrix.shard ?? [0]).map((shard) => job.name.replace('${{ matrix.shard }}', String(shard)).replace('${{ matrix.postgres }}', '18'))

	test('has the whole CI the proof asks for, and skips each of its jobs only with a proof', () => {
		expect(tests.flatMap(names).toSorted()).toEqual(WHOLE_CI_JOBS.toSorted())
		for (const job of tests) {
			expect(job.needs, job.name).toContain('tree-gate')
			expect(job.if, job.name).toStartWith('${{ !cancelled() && ')
			expect(job.if, job.name).toEndWith('!needs.tree-gate.outputs.run }}')
		}
	})

	test('looks for a proof only for a first push run of main', () => {
		expect(treeGate?.if).toBe("github.event_name == 'push' && github.ref == 'refs/heads/main' && github.run_attempt == 1")
		expect(treeGate?.['continue-on-error']).toBe(true)
		expect(treeGate?.outputs).toEqual({ run: '${{ steps.gate.outputs.run }}' })
		expect(treeGate?.steps.find((step) => step.id === 'gate')?.run).toBe('bun scripts/tested-tree.ts')
	})

	test('records the tree of the commit the jobs check out, under the name the proof reads', () => {
		expect(testedTree?.steps.find((step) => step.id === 'tree')?.run).toContain('"repos/$GITHUB_REPOSITORY/git/commits/$GITHUB_SHA" --jq .tree.sha')
		expect(testedTree?.steps.map((step) => step.with?.['name'])).toContain(testedTreeArtifact('${{ steps.tree.outputs.tree }}'))
	})

	test('reports the skipped shards by name, only with a proof', () => {
		expect(passedBefore?.if).toBe('needs.tree-gate.outputs.run')
		expect(passedBefore === undefined ? [] : names(passedBefore)).toEqual(WHOLE_CI_JOBS.filter((name) => name.startsWith('Test shard')))
	})
})
