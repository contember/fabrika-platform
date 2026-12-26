import { describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import { z } from 'zod'
import {
	NIGHTLY_POSTGRES_MAJORS,
	POSTGRES_MAJORS,
	POSTGRES_SETTINGS_STEP_NAME,
	POSTGRES_TEST_SETTINGS,
	postgresImage,
	S3_START_STEP_NAME,
	S3_VALUES,
	SEAWEEDFS_IMAGE,
	TEST_SHARDS,
	TEST_TIMINGS_FILE,
} from '../test-backends'

const ciSchema = z.object({
	jobs: z.object({
		test: z.object({
			strategy: z.object({ matrix: z.object({ postgres: z.string(), shard: z.array(z.number()) }) }),
			services: z.object({ postgres: z.object({ image: z.string() }) }),
			env: z.record(z.string()),
			steps: z.array(z.object({ name: z.string().optional(), if: z.string().optional(), run: z.string().optional() })),
		}),
	}),
})

const ROOT = resolve(import.meta.dir, '..', '..')

const job = ciSchema.parse(Bun.YAML.parse(await Bun.file(resolve(ROOT, '.github/workflows/ci.yml')).text())).jobs.test

describe("ci.yml's test job", () => {
	test('runs the main suite in every shard, split by the committed timings', () => {
		expect(job.strategy.matrix.shard).toEqual([...TEST_SHARDS])
		const run = `bun run test:unit --shard=\${{ matrix.shard }}/${TEST_SHARDS.length} --timings=${TEST_TIMINGS_FILE}`
		expect(job.steps.filter((step) => step.run === run).map((step) => step.if)).toEqual([undefined])
	})

	test('runs every isolated suite and the PgBouncer run in exactly one shard', async () => {
		const packageJson = z.object({ scripts: z.record(z.string()) }).parse(await Bun.file(resolve(ROOT, 'package.json')).json())
		const parts = (run: string): string[] => run.split('&&').map((part) => part.trim())
		// `bun run test` leaves the PgBouncer run out, because it needs docker.
		const isolated = [...parts(packageJson.scripts['test:isolated'] ?? ''), 'bun run test:pooler']
		const placed = job.steps.flatMap((step) =>
			parts(step.run ?? '').filter((part) => isolated.includes(part)).map((part) => ({ part, shard: step.if }))
		)
		expect(placed.map(({ part }) => part).toSorted()).toEqual(isolated.toSorted())
		// A step without a shard runs in every shard; one with a shard outside the matrix runs in none.
		for (const { part, shard } of placed) expect(TEST_SHARDS.map((number) => `matrix.shard == ${number}`), part).toContain(shard ?? '')
	})

	// bun reads a missing or unreadable timings file as none and falls back to splitting by count, silently.
	test('has committed timings that bun can read', async () => {
		const timings = z.object({ version: z.literal(1), files: z.record(z.number()) }).parse(await Bun.file(resolve(ROOT, TEST_TIMINGS_FILE)).json())
		expect(Object.keys(timings.files).length).toBeGreaterThan(0)
	})

	test('has the backends a local run starts', () => {
		const majors = (list: readonly string[]): string => JSON.stringify(list)
		// After a passed push run of the same commit, the nightly run tests only the majors the gate does not.
		const nightlyOnly = NIGHTLY_POSTGRES_MAJORS.filter((major) => !POSTGRES_MAJORS.includes(major))
		const nightly = `(needs.nightly-gate.outputs.tested == 'true' && '${majors(nightlyOnly)}' || '${majors(NIGHTLY_POSTGRES_MAJORS)}')`
		expect(job.strategy.matrix.postgres).toBe(
			`\${{ fromJSON((github.event_name == 'schedule' || inputs.nightly) && ${nightly} || '${majors(POSTGRES_MAJORS)}') }}`,
		)
		expect(job.services.postgres.image).toBe(postgresImage('${{ matrix.postgres }}'))
		const s3Start = job.steps.find((step) => step.name === S3_START_STEP_NAME)?.run ?? ''
		expect(s3Start).toContain(SEAWEEDFS_IMAGE)
		for (const [name, value] of Object.entries(S3_VALUES)) expect(job.env[name], name).toBe(value)
		const settings = job.steps.find((step) => step.name === POSTGRES_SETTINGS_STEP_NAME)?.run ?? ''
		const set = [...settings.matchAll(/alter system set (\w+) = (\w+)/g)].map(([, name, value]) => [name, value])
		expect(Object.fromEntries(set)).toEqual(POSTGRES_TEST_SETTINGS)
	})
})
