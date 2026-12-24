import { describe, expect, test } from 'bun:test'
import { readdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { z } from 'zod'

const WORKFLOWS = resolve(import.meta.dir, '..', '..', '.github/workflows')
const FULL_CI = './.github/workflows/ci.yml'

const workflowSchema = z.object({
	on: z.record(z.unknown()),
	jobs: z.record(z.object({
		uses: z.string().optional(),
		if: z.string().or(z.boolean()).transform(String).default(''),
		needs: z.string().transform((job) => [job]).or(z.array(z.string())).default([]),
	})),
})

/** The jobs that may start before the full CI of the same commit succeeded. A status function in `if` drops what `needs` holds. */
const ungatedJobs = (text: string): string[] => {
	const { on, jobs } = workflowSchema.parse(Bun.YAML.parse(text))
	// A workflow that only others call is gated by its callers.
	if (Object.keys(on).every((trigger) => trigger === 'workflow_call')) return []
	const waitsForCi = (name: string): boolean => {
		const job = jobs[name]
		if (job === undefined || /\b(always|cancelled|failure|success)\s*\(/i.test(job.if)) return false
		return job.needs.some((need) => jobs[need]?.uses === FULL_CI || waitsForCi(need))
	}
	return Object.keys(jobs).filter((name) => jobs[name]?.uses !== FULL_CI && !waitsForCi(name))
}

const files = (await readdir(WORKFLOWS)).filter((name) => name !== 'ci.yml')

describe('no workflow but CI starts a job before the full CI of its commit passed', () => {
	for (const file of files) {
		test(file, async () => {
			expect(ungatedJobs(await Bun.file(resolve(WORKFLOWS, file)).text())).toEqual([])
		})
	}

	test('whatever starts the workflow, and whatever condition the job has', () => {
		const workflow = (on: string, publish: string): string => `on: { ${on} }\njobs:\n  verify: { uses: ${FULL_CI} }\n  publish: { ${publish} }\n`
		expect(ungatedJobs(workflow('push: { tags: [v*] }', 'needs: verify'))).toEqual([])
		for (const on of ['push: ', 'push: { branches: [main] }', 'release: { types: [published] }', 'schedule: []', 'workflow_dispatch: ']) {
			expect(ungatedJobs(workflow(on, 'runs-on: ubuntu-latest')), on).toEqual(['publish'])
		}
		for (const condition of ['${{ ALWAYS() }}', '!cancelled()', 'success() || true']) {
			expect(ungatedJobs(workflow('push: ', `needs: verify, if: "${condition}"`)), condition).toEqual(['publish'])
		}
	})
})
