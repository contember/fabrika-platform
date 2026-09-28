import { describe, expect, mock, test } from 'bun:test'
import type { Env } from '../worker-env'

// Backlog 89, option (b). Any Worker on the account can bind `RunnerContainer` and start an instance under
// a name of its own. The backstop methods take a run id in their arguments and write that run's terminal
// status and IAM reconcile to D1, so each refuses to act for a run whose keyed name is not this instance's
// — before the container, the schedule store, R2 or D1 is touched.

// The same module shape worker.test.ts mocks: bun's mocks are process-wide, whichever file runs first.
mock.module('cloudflare:workers', () => ({
	WorkerEntrypoint: class<E> {
		constructor(public readonly ctx: unknown, public readonly env: E) {}
	},
	DurableObject: class<E> {
		constructor(public readonly ctx: unknown, public readonly env: E) {}
	},
}))

const { RunnerContainer } = await import('../RunnerContainer')
const { runnerInstanceName } = await import('../runner-key')

const RUNNER_KEY = 'test-runner-key'
const RUN_ID = '0198c0de-0000-7000-8000-000000000001'

const id = (name: string): DurableObjectId => ({ name, toString: () => name, equals: (other) => other.name === name })

/** Records every touch of the instance's own storage and container after construction. */
function instance(selfName: string, touched: string[]) {
	let constructed = false
	const record = (label: string) => {
		if (constructed) touched.push(label)
	}
	const ctx = {
		id: id(selfName),
		container: {
			get running() {
				record('container.running')
				return false
			},
			getTcpPort: () => {
				record('container.getTcpPort')
				throw new Error('container reached')
			},
		},
		storage: {
			sql: {
				exec: (query: string) => {
					record(`sql:${query.trim().split(/\s+/)[0] ?? ''}`)
					return []
				},
			},
			get: () => Promise.resolve(undefined),
			put: () => Promise.resolve(),
			setAlarm: () => Promise.resolve(),
			getAlarm: () => Promise.resolve(null),
			deleteAlarm: () => Promise.resolve(),
			sync: () => Promise.resolve(),
		},
		blockConcurrencyWhile: () => Promise.resolve(),
	}
	const refuse = (label: string) => (): never => {
		touched.push(label)
		throw new Error(`unexpected ${label}`)
	}
	const env: Env = {
		RUNNER: {
			idFromName: (name: string) => id(name),
			newUniqueId: refuse('newUniqueId'),
			idFromString: refuse('idFromString'),
			get: refuse('get'),
			getByName: refuse('getByName'),
			jurisdiction: refuse('jurisdiction'),
		},
		RUN_LOGS: {
			head: refuse('r2'),
			get: refuse('r2'),
			put: refuse('r2'),
			createMultipartUpload: refuse('r2'),
			resumeMultipartUpload: refuse('r2'),
			delete: refuse('r2'),
			list: refuse('r2'),
		},
		DB: { prepare: refuse('d1'), batch: refuse('d1'), exec: refuse('d1'), withSession: refuse('d1'), dump: refuse('d1') },
		ENVIRONMENT: 'stage',
		FABRIKA_RUNNER_KEY: RUNNER_KEY,
	}
	const created: unknown = Reflect.construct(RunnerContainer, [ctx, env])
	if (!(created instanceof RunnerContainer)) throw new Error('failed to construct the container DO')
	constructed = true
	return created
}

describe('RunnerContainer backstop methods', () => {
	test("an instance another Worker named cannot arm or run a backstop for a real run's id", async () => {
		for (const selfName of [RUN_ID, 'attacker-chosen', await runnerInstanceName('another-key', RUN_ID)]) {
			const touched: string[] = []
			const container = instance(selfName, touched)

			await expect(container.armBackstop(RUN_ID, { dryRun: false })).rejects.toThrow('runner: this instance does not belong to that run')
			await expect(container.backstopCheck({ runId: RUN_ID, deadline: 0, dryRun: false })).rejects.toThrow(
				'runner: this instance does not belong to that run',
			)
			expect({ selfName, touched }).toEqual({ selfName, touched: [] })
		}
	})

	test("the run's own keyed instance proceeds to the container", async () => {
		const touched: string[] = []
		const container = instance(await runnerInstanceName(RUNNER_KEY, RUN_ID), touched)

		// Past the check the backstop reads the container's status, then the run's row in D1.
		await expect(container.backstopCheck({ runId: RUN_ID, deadline: Date.now() + 60_000, dryRun: false })).rejects.toThrow('unexpected d1')
		expect(touched).toContain('d1')
	})
})
