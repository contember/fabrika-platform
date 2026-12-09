import { describe, expect, test } from 'bun:test'
import type { Revision } from '../azure/container-apps'
import { azureEnvironmentResources } from '../resources'
import { AZURE_RUN_DEADLINE_MS, azureRunAttempt, parseAzureCheckpoint, type RecordedCheckpoint, revisionObservation } from '../run-attempt'

const TOKEN = '019b0d2e-7c4a-7f3e-9a61-5d2c8e4b1f07'
const REVISION = 'e5-notes-prod--r019b0d2e7c4a7f3e9a615d2'
const resources = azureEnvironmentResources('notes', 'prod')
const serving: Revision = { provisioningState: 'provisioned', runningState: 'running', healthState: 'healthy', active: true, trafficWeight: 100 }

interface Calls {
	readonly cancelled: string[]
	readonly read: string[]
}

function attempt(revision: Revision | null | Error = serving) {
	const calls: Calls = { cancelled: [], read: [] }
	const run = azureRunAttempt({
		resources,
		acr: {
			cancelRun: async (runId) => {
				calls.cancelled.push(runId)
				return true
			},
		},
		apps: {
			getRevision: async (app, suffix) => {
				calls.read.push(`${app}--${suffix}`)
				if (revision instanceof Error) throw revision
				return revision
			},
		},
	})
	return { run, calls }
}

const signal = (): AbortSignal => new AbortController().signal
const built: RecordedCheckpoint = { buildToken: TOKEN, runId: 'cf1' }
const migrating: RecordedCheckpoint = { ...built, migrationRequested: true, jobExecution: 'j5-notes-prod-x7k2p9q' }
const submitted: RecordedCheckpoint = { ...migrating, appUpdateRequested: true }

describe('the checkpoint', () => {
	test('is read back as it was recorded, step by step', () => {
		const { run } = attempt()
		const requested: RecordedCheckpoint = { ...built, migrationRequested: true }
		const steps: readonly RecordedCheckpoint[] = [{ buildToken: TOKEN }, built, requested, migrating, submitted]
		for (const checkpoint of steps) {
			expect(run.parse(run.encode(checkpoint))).toEqual(checkpoint)
			expect(run.externalId(checkpoint)).toBe(TOKEN)
		}
		expect(run.submitted(migrating)).toBe(false)
		expect(run.submitted(submitted)).toBe(true)
		expect(run.deadlineMs).toBe(AZURE_RUN_DEADLINE_MS)
	})

	test('of another shape, or one no run could have recorded, is not one', () => {
		expect(parseAzureCheckpoint(undefined)).toBeNull()
		expect(parseAzureCheckpoint({})).toBeNull()
		expect(parseAzureCheckpoint({ buildToken: TOKEN, taskDefinitionArn: 'aws' })).toBeNull()
		// An init command and the app's update need the image of a run the registry named.
		expect(parseAzureCheckpoint({ buildToken: TOKEN, migrationRequested: true })).toBeNull()
		expect(parseAzureCheckpoint({ buildToken: TOKEN, appUpdateRequested: true })).toBeNull()
	})
})

describe('giving an unsubmitted run up', () => {
	test('cancels the registry run, and leaves an init execution to end under its migration lock', async () => {
		const { run, calls } = attempt()
		await run.discard(migrating, signal())
		expect(calls).toEqual({ cancelled: ['cf1'], read: [] })
	})

	test('with only a token recorded, calls nothing: the run cannot be told from the others while it builds', async () => {
		const { run, calls } = attempt()
		await run.discard({ buildToken: TOKEN }, signal())
		expect(calls).toEqual({ cancelled: [], read: [] })
	})

	test('a submitted run is never stopped', async () => {
		const { run, calls } = attempt()
		await run.stop(submitted, signal())
		expect(calls).toEqual({ cancelled: [], read: [] })
		await run.stop(built, signal())
		expect(calls.cancelled).toEqual(['cf1'])
	})
})

describe('the verdict of a submitted run', () => {
	test("is its own revision's, read by the name its token derives", async () => {
		const { run, calls } = attempt()
		expect(await run.observe(submitted, signal())).toEqual({ state: 'active' })
		expect(calls.read).toEqual([REVISION])
		expect(run.words.candidate(submitted)).toBe(`revision ${REVISION}`)
		expect(run.words.candidate(built)).toBe('registry run cf1')
		expect(run.words.candidate({ buildToken: TOKEN })).toBe(`the build of token ${TOKEN}`)
	})

	test('a revision Azure does not show is waited for, never read as absent', async () => {
		const { run } = attempt(null)
		expect(await run.observe(submitted, signal())).toEqual({ state: 'pending', status: 'update_unconfirmed' })
	})

	test('a failed read is unobservable, and an aborted one answers the abort', async () => {
		const failure = new Error('ARM is down')
		const { run } = attempt(failure)
		expect(await run.observe(submitted, signal())).toEqual({ state: 'unobservable', cause: failure })
		const aborted = new AbortController()
		aborted.abort(new Error('cancel_requested'))
		const { run: other, calls } = attempt()
		expect(await other.observe(submitted, aborted.signal)).toEqual({ state: 'unobservable', cause: aborted.signal.reason })
		expect(calls.read).toEqual([])
	})

	test("follows the revision's states", () => {
		const cases: readonly (readonly [Partial<Revision>, string])[] = [
			[{}, 'active'],
			[{ healthState: 'none' }, 'active'],
			[{ provisioningState: 'provisioning' }, 'pending'],
			[{ runningState: 'processing' }, 'pending'],
			[{ runningState: 'degraded' }, 'pending'],
			[{ healthState: 'unhealthy' }, 'pending'],
			[{ trafficWeight: 0 }, 'pending'],
			[{ provisioningState: 'failed' }, 'failed'],
			[{ provisioningState: 'deprovisioned' }, 'failed'],
			[{ runningState: 'failed' }, 'failed'],
			[{ runningState: 'activationfailed' }, 'failed'],
			// A word no reference lists does not hide a revision that serves, and does not make one that does not.
			[{ runningState: 'runningatmaxscale' }, 'active'],
			[{ runningState: 'scaledtozero' }, 'active'],
			[{ runningState: 'somethingnew', trafficWeight: 0 }, 'pending'],
			[{ runningState: 'activating' }, 'pending'],
			[{ runningState: 'stopped' }, 'failed'],
			[{ active: false }, 'failed'],
		]
		for (const [change, state] of cases) {
			const observed: string = revisionObservation(REVISION, { ...serving, ...change }).state
			expect(observed).toBe(state)
		}
		expect(revisionObservation(REVISION, { ...serving, provisioningState: 'failed' })).toEqual({
			state: 'failed',
			reason: `azure: revision ${REVISION} failed to provision`,
		})
	})
})
