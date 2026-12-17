import { Container, NO_IMPORTABLE_ENV_FLAG, NO_PROCESS_ENV_FLAG, R2Bucket, type Worker } from '@fabrika/provider-cloudflare'
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import config, { buildRunnerWorker } from '../../fabrika-runner.config'

// The runner Worker's own deploy surface uses the Cloudflare provider authoring API.
// These tests prove: defineApp accepts it, the resource graph materializes the executor's binding set
// (the RunnerContainer DO + the SHARED, adopted-by-name R2), and it is INFRA — no Access, no schema,
// no runtime secrets. It binds no database: the control plane is the only writer of its own.

/** Resolve a Worker binding by name (oblaka exposes the materialized graph on `worker.options`). */
function binding(worker: Worker, name: string): unknown {
	return worker.options.bindings?.[name]
}

describe('defineApp(runner config)', () => {
	test('exports a valid AppConfig with id `vozka-runner` and the worker entry', () => {
		expect(config.id).toBe('vozka-runner')
		const worker = config.resources({ env: 'stage' })
		expect(worker.options.name).toBe('vozka-runner')
		expect(worker.options.main).toBe('./src/worker.ts')
	})

	test('the Worker keeps `process.env` and the importable `env` empty, in the built config and in the committed wrangler.jsonc', () => {
		const committed = readFileSync(join(import.meta.dir, '..', '..', 'wrangler.jsonc'), 'utf8').match(/"compatibility_flags":\s*\[([^\]]*)\]/)
		for (const flag of [NO_PROCESS_ENV_FLAG, NO_IMPORTABLE_ENV_FLAG]) {
			expect(buildRunnerWorker({ env: 'stage' }).options.compatibility_flags).toContain(flag)
			expect(committed?.[1]).toContain(`"${flag}"`)
		}
	})

	test('binds the RunnerContainer DO + the shared (adopted) R2, and no database', () => {
		const worker = buildRunnerWorker({ env: 'stage' })
		const container = binding(worker, 'RUNNER')
		expect(container).toBeInstanceOf(Container)
		if (!(container instanceof Container)) throw new Error('RUNNER must be a Container')
		expect(container.options.className).toBe('RunnerContainer')
		expect(binding(worker, 'RUN_LOGS')).toBeInstanceOf(R2Bucket)
		expect(Object.keys(worker.options.bindings ?? {}).sort()).toEqual(['RUNNER', 'RUN_LOGS'])
	})

	test('the shared bucket keeps the control plane name (so oblaka ADOPTS it, not create new)', () => {
		const logs = binding(buildRunnerWorker({ env: 'stage' }), 'RUN_LOGS')
		if (!(logs instanceof R2Bucket)) throw new Error('RUN_LOGS must be an R2Bucket')
		expect(logs.options.name).toBe('vozka-run-logs')
	})

	test.each([
		['legacy', 'vozka-runner', 'vozka-deploy-runner', 'vozka-run-logs'],
		['fabrika', 'fabrika-runner', 'fabrika-deploy-runner', 'fabrika-run-logs'],
	])('FABRIKA_CLOUDFLARE_NAMES=%p names the Worker, its container and the shared bucket', (scheme, workerName, containerName, logs) => {
		const before = process.env['FABRIKA_CLOUDFLARE_NAMES']
		process.env['FABRIKA_CLOUDFLARE_NAMES'] = scheme
		try {
			const worker = buildRunnerWorker({ env: 'prod' })
			expect(worker.options.name).toBe(workerName)
			const container = binding(worker, 'RUNNER')
			const bucket = binding(worker, 'RUN_LOGS')
			if (!(container instanceof Container) || !(bucket instanceof R2Bucket)) throw new Error('RUNNER and RUN_LOGS must be bound')
			expect(container.options.name).toBe(containerName)
			expect(bucket.options.name).toBe(logs)
		} finally {
			if (before === undefined) delete process.env['FABRIKA_CLOUDFLARE_NAMES']
			else process.env['FABRIKA_CLOUDFLARE_NAMES'] = before
		}
	})

	test('traces at the installation sampling rate, keeps its logs, and not unset or locally', () => {
		const traced = (env: string, rate: string | undefined) => {
			const before = process.env['FABRIKA_CLOUDFLARE_TRACE_SAMPLING']
			if (rate === undefined) delete process.env['FABRIKA_CLOUDFLARE_TRACE_SAMPLING']
			else process.env['FABRIKA_CLOUDFLARE_TRACE_SAMPLING'] = rate
			try {
				return buildRunnerWorker({ env }).options.observability
			} finally {
				if (before === undefined) delete process.env['FABRIKA_CLOUDFLARE_TRACE_SAMPLING']
				else process.env['FABRIKA_CLOUDFLARE_TRACE_SAMPLING'] = before
			}
		}
		expect(traced('prod', undefined)).toEqual({ enabled: true })
		expect(traced('prod', '0.2')).toEqual({ enabled: true, traces: { enabled: true, head_sampling_rate: 0.2 } })
		expect(traced('local', '0.2')).toEqual({ enabled: true })
		expect(() => traced('prod', '20%')).toThrow('FABRIKA_CLOUDFLARE_TRACE_SAMPLING must be a decimal from 0 to 1')
	})

	test.each(['local', 'stage', 'prod'])('%s builds the account-owned image from this checkout', (env) => {
		const container = binding(buildRunnerWorker({ env }), 'RUNNER')
		if (!(container instanceof Container)) throw new Error(`${env}: RUNNER must be a Container`)
		expect(container.options.image).toBe('../runner-container/Dockerfile')
		expect(container.options.imageBuildContext).toBe('../..')
		expect(container.options.rolloutActiveGracePeriod).toBe(1_200)
	})

	test.each([
		['local', 'dev'],
		['stage', 'basic'],
		// The build step runs the application's tests, tsc and the bundler: half a vCPU ran a real suite past the budget.
		['prod', 'standard-4'],
	])('%s runs its container as %p', (env, instanceType) => {
		const container = binding(buildRunnerWorker({ env }), 'RUNNER')
		if (!(container instanceof Container)) throw new Error(`${env}: RUNNER must be a Container`)
		const config = container.configureBinding({ config: {}, binding: 'RUNNER', env })
		expect(config.containers?.map((entry) => [entry.class_name, entry.instance_type])).toEqual([['RunnerContainer', instanceType]])
	})

	test('it is INFRA: no schema, and the only runtime secret is the caller key', () => {
		expect(config.schema).toBeUndefined()
		// The Worker DOES hold one credential now — the shared key it verifies on every RPC. Anything
		// else in this list would be a per-run credential that belongs in the job, not on the Worker.
		expect(config.pipeline?.secrets).toEqual(['FABRIKA_RUNNER_KEY'])
		expect(config.pipeline?.workerDir).toBe('.')
	})

	test('it publishes no hostname of its own — no workers.dev, no preview URLs', () => {
		for (const env of ['local', 'stage', 'prod']) {
			const worker = buildRunnerWorker({ env })
			expect(worker.options.routes).toEqual([])
			expect(worker.options.workers_dev).toBe(false)
			expect(worker.options.preview_urls).toBe(false)
		}
	})
})
