import { expect, test } from 'bun:test'
import { resolve } from 'node:path'
import { z } from 'zod'
import { INSTALL_STEP, PACK_STEPS, QUALITY_AND_BUILD_STEPS } from '../check-local'

/** What only CI runs, beside the test job (`test-backends.test.ts`): dropping one here is a decision, not an edit of `ci.yml`. */
const CI_ONLY = [
	'bun run --filter @fabrika/provider-aws proxy-image:check',
	'bun run --filter @fabrika/provider-aws platform-image:check',
	'bun run --filter @fabrika/provider-azure platform-image:check',
	'bun run --filter @fabrika/provider-gcp platform-image:check',
	'bun run --filter @fabrika/platform-node postgres-tls:check',
	'bun run --filter @fabrika/runner-container docker:check',
	'bun run release:smoke --tag=v0.0.0-ci.0',
	'bun run release:publish --tag=v0.0.0-ci.0 --dry-run',
	'bun run --filter @fabrika/provider-aws tofu:check',
	'bun run --filter @fabrika/provider-gcp tofu:check',
	'bun run test:clamscan',
	'bun run local:up',
	'bun run local:smoke',
	'docker ps --all --quiet | xargs --max-args=1 docker logs --tail 80',
]

/** The jobs that decide, record or report what runs; `tested-tree.test.ts` holds the last three. */
const WITHOUT_CHECKS = ['nightly-gate', 'tree-gate', 'tested-tree', 'test-passed-before']

const ciSchema = z.object({ jobs: z.record(z.object({ steps: z.array(z.object({ name: z.string().optional(), run: z.string().optional() })) })) })
const ci = ciSchema.parse(Bun.YAML.parse(await Bun.file(resolve(import.meta.dir, '..', '..', '.github/workflows/ci.yml')).text()))

const ciSteps = (job: string) => (ci.jobs[job]?.steps ?? []).flatMap(({ name, run }) => run === undefined ? [] : [{ job, name, run: run.trim() }])

test("check:local runs ci.yml's install, its whole quality and build jobs, and the pack, as ci.yml runs them", () => {
	const jobs = [...ciSteps('quality'), ...ciSteps('build').filter((step) => step.name !== INSTALL_STEP.name)]
	expect<unknown>(jobs).toEqual([INSTALL_STEP, ...QUALITY_AND_BUILD_STEPS])
	for (const step of PACK_STEPS) expect<unknown[]>(ciSteps(step.job)).toContainEqual(step)
})

test('ci.yml runs everything else, each job after the frozen install', () => {
	const jobs = Object.keys(ci.jobs).filter((job) => !WITHOUT_CHECKS.includes(job))
	for (const job of jobs) expect(ciSteps(job)[0]?.run, job).toBe(INSTALL_STEP.run)
	const local = [...QUALITY_AND_BUILD_STEPS, ...PACK_STEPS].map((step) => step.run)
	const rest = jobs.filter((job) => job !== 'test').flatMap((job) => ciSteps(job).slice(1).map((step) => step.run)).filter((run) =>
		!local.includes(run)
	)
	expect(rest.toSorted()).toEqual(CI_ONLY.toSorted())
})
