// `bun run check:local` runs the part of CI worth waiting for before a push: formatting, lint, types, generated artifacts,
// the release pack and the builds. Tests, images, the release smoke and the OpenTofu checks run only in CI, which is the
// gate (docs/reference/release-process.md, "Before a push").
// `scripts/__tests__/check-local.test.ts` fails when these steps and `ci.yml` drift apart.

import { resolve } from 'node:path'

const ROOT = resolve(import.meta.dir, '..')

export interface CiStep {
	/** The `ci.yml` job the step belongs to. */
	readonly job: string
	/** The step's `name` in `ci.yml`. */
	readonly name: string
	/** The step's `run` in `ci.yml`, run with bash as GitHub Actions runs it. */
	readonly run: string
}

/** Every job of `ci.yml` starts with this step; it runs once, first. */
export const INSTALL_STEP: CiStep = { job: 'quality', name: 'Install dependencies', run: 'bun install --frozen-lockfile' }

/** The builds follow the quality steps: the typecheck and the dashboard's build both rewrite its generated routes. */
export const QUALITY_AND_BUILD_STEPS: readonly CiStep[] = [
	{ job: 'quality', name: 'Check formatting', run: 'bun run format:check' },
	{ job: 'quality', name: 'Lint', run: 'bun run lint' },
	{ job: 'quality', name: 'Typecheck', run: 'bun run typecheck' },
	{ job: 'quality', name: 'Typecheck the examples with their own TypeScript', run: "bun run --filter 'fabrika-example-*' typecheck" },
	{ job: 'quality', name: 'Check generated Zerops artifacts', run: 'bun run --filter @fabrika/platform-artifacts gen:check' },
	{ job: 'build', name: 'Build dashboard', run: 'bun run --filter @fabrika/dashboard build' },
	{ job: 'build', name: 'Build proxy', run: 'bun run --filter @fabrika/proxy build:check' },
]

/** Runs beside them. It needs npm on PATH. */
export const PACK_STEPS: readonly CiStep[] = [
	{ job: 'release-artifacts', name: 'Pack public packages', run: 'bun run release:pack --tag=v0.0.0-ci.0' },
]

/** Runs the steps in order and stops at the first that fails, as a CI job does. Prints a step's output only when it fails. */
const runLane = async (steps: readonly CiStep[]): Promise<boolean> => {
	for (const { job, name, run } of steps) {
		const started = performance.now()
		const child = Bun.spawn(['bash', '-eo', 'pipefail', '-c', `exec 2>&1\n${run}`], { cwd: ROOT, stdout: 'pipe', stderr: 'inherit' })
		const [exitCode, output] = await Promise.all([child.exited, new Response(child.stdout).text()])
		const seconds = ((performance.now() - started) / 1000).toFixed(1)
		if (exitCode !== 0) {
			console.error(`\n✗ ${job}: ${name} (${seconds} s, exit ${exitCode})\n  $ ${run}\n${output}`)
			return false
		}
		console.info(`✓ ${job}: ${name} (${seconds} s)`)
	}
	return true
}

if (import.meta.main) {
	const started = performance.now()
	const passed = await runLane([INSTALL_STEP]) && (await Promise.all([runLane(QUALITY_AND_BUILD_STEPS), runLane(PACK_STEPS)])).every(Boolean)
	console.info(
		`\ncheck:local ${passed ? 'passed' : 'failed'} in ${((performance.now() - started) / 1000).toFixed(1)} s; CI runs the tests and the images.`,
	)
	if (!passed) process.exitCode = 1
}
