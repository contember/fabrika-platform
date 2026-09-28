import { ReconcileSchemaError } from '@fabrika/auth'
import {
	cloudflareArtifact,
	cloudflareArtifactCodec,
	cloudflareStoredTargetCodec,
	createCloudflareControlProvider,
} from '@fabrika/provider-cloudflare'
import { applyCloudflareIamReconcile, type CloudflareIamReconcileOptions, CloudflareIamReconcileRefused } from '@fabrika/provider-cloudflare/runner'
import type { ProviderDeployInput, ProviderEnvelope, SchemaReconcileInput } from '@fabrika/provider-contract'
import type { RelayResult } from '@fabrika/runner-cloudflare'
import { describe, expect, test } from 'bun:test'
import { runMaintenance } from '../cron'
import type { ControlRepositories } from '../db'
import { IAM_RECONCILE_LEASE_S } from '../db/runs'
import type { Env } from '../env'
import { startRunOnRunner } from '../platform-cf'
import { FakeRepoSource } from '../repo-source'
import { applyPendingIamReconciles, IAM_RECONCILE_MAX_AGE_S, type IamReconcileApplyResult } from '../run-lifecycle'
import { createHarness, type Harness } from './helpers/harness'
import { providerEnvironment } from './helpers/provider'

// Backlog 88. The runner records the IAM reconcile beside the terminal status, so a control self-deploy
// that replaces the isolate awaiting `startRun` no longer loses it: the maintenance sweep applies it. The
// claim is a LEASE and delivery is at least once — IAM's schema PUT is full-state, so a repeat is harmless,
// while a lost apply leaves the app's IAM vocabulary behind its code.

const RUN_ID = '0198c0de-0000-7000-8000-000000000001'
const LATER_RUN_ID = '0198c0de-0000-7000-8000-000000000002'
const ORIGIN = 'https://api.example.com'
const schemaWith = (action: string): string => JSON.stringify({ scopes: [], actions: [{ action }], roles: {} })
const RECONCILE = { app: 'api', schemaJson: schemaWith('notes.read') }
const START = 1_700_000_000

/** A clock the test moves, shared by the repositories and the sweep. */
function clock() {
	let current = START
	return {
		now: () => current,
		advance: (seconds: number) => {
			current += seconds
		},
	}
}

interface Iam {
	readonly calls: SchemaReconcileInput[]
	readonly options: CloudflareIamReconcileOptions
}

/** IAM's reconcile endpoint; `answers` are consumed per call (an Error is thrown), then it succeeds. */
function fakeIam(answers: Error[] = []): Iam {
	const calls: SchemaReconcileInput[] = []
	const pending = [...answers]
	return {
		calls,
		options: {
			propustkaUrl: 'https://iam.example.test',
			propustkaProvisioningKey: 'px_provisioning',
			reconcileSchema: async (input) => {
				const answer = pending.shift()
				if (answer !== undefined) throw answer
				calls.push(input)
			},
		},
	}
}

/** The same adapter `cloudflareIamReconcileSweep` composes, over the fake IAM. */
function sweep(repositories: ControlRepositories, iam: Iam, now: () => number) {
	return applyPendingIamReconciles({
		repositories,
		now,
		apply: async ({ appId, reconcile, returnOrigins, signal }): Promise<IamReconcileApplyResult> => {
			try {
				await applyCloudflareIamReconcile(iam.options, { appId, ...(returnOrigins === undefined ? {} : { returnOrigins }), signal }, reconcile)
				return { outcome: 'applied' }
			} catch (error) {
				if (error instanceof CloudflareIamReconcileRefused) return { outcome: 'refused', reason: error.message }
				throw error
			}
		},
	})
}

/** Runs the runner finished with `finishRun`'s own write, one second apart, while no control deploy awaited them. */
async function runnerFinishedRuns(
	time: ReturnType<typeof clock>,
	runs: readonly { id: string; reconcile: { app: string; schemaJson: string } | null }[],
): Promise<Harness> {
	const harness = createHarness(time.now)
	await harness.db.registry.createApp({ id: 'api', repoUrl: 'https://github.com/example/api.git' })
	await harness.db.registry.upsertAppEnv(providerEnvironment('api', 'production', { publicOrigin: ORIGIN }))
	for (const run of runs) {
		await harness.db.runs.createRun({ id: run.id, appId: 'api', env: 'production', ref: 'refs/heads/main', trigger: 'manual' })
		await harness.db.runs.markRunStarted(run.id, `runs/${run.id}/logs.ndjson`)
		await harness.db.runs.markRunFinished(run.id, 'succeeded', 0, run.reconcile === null ? null : JSON.stringify(run.reconcile))
		time.advance(1)
	}
	return harness
}

const envelope = <T>(codec: { version: number; encode(value: T): ProviderEnvelope['payload'] }, value: T): ProviderEnvelope => ({
	provider: 'cloudflare',
	version: codec.version,
	payload: codec.encode(value),
})

const deployInput = (logs: string[] = []): ProviderDeployInput => ({
	runId: RUN_ID,
	app: { id: 'api', source: { repoUrl: 'https://github.com/example/api.git', ref: 'refs/heads/main' } },
	environment: {
		appId: 'api',
		env: 'production',
		target: envelope(cloudflareStoredTargetCodec, {}),
		artifact: envelope(cloudflareArtifactCodec, cloudflareArtifact('fabrika.config.ts')),
	},
	secrets: {},
	vars: {},
	managedEnvironment: {},
	returnOrigins: [ORIGIN],
	dryRun: false,
	signal: new AbortController().signal,
	events: { log: (line) => logs.push(line), externalId: async () => {}, checkpoint: async () => {} },
})

const relayed: RelayResult = {
	lineCount: 1,
	status: { runId: RUN_ID, state: 'succeeded', exitCode: 0, iamReconcile: RECONCILE, startedAt: 1, finishedAt: 2 },
}

/** The control-side deploy whose RPC return claims and applies the reconcile — the path a self-deploy loses. */
function deployingProvider(repositories: ControlRepositories, iam: Iam) {
	return createCloudflareControlProvider({
		accountId: 'account-1',
		apiToken: 'token-1',
		runnerKey: 'test-runner-key',
		...iam.options,
		resolveSource: async (source) => ({ repoUrl: source.repoUrl, ref: source.ref }),
		startRun: (job) => startRunOnRunner({ startRun: async () => relayed, cancelRun: async () => true }, job, repositories.runs),
		cancelRun: async () => {},
	})
}

describe('the maintenance sweep applies an IAM reconcile no deploy awaited', () => {
	test('the next sweep applies it once, with the projected return origins, and records it applied', async () => {
		const time = clock()
		const { db } = await runnerFinishedRuns(time, [{ id: RUN_ID, reconcile: RECONCILE }])
		const iam = fakeIam()

		expect(await sweep(db, iam, time.now)).toEqual({ applied: 1, failed: 0, retrying: 0 })
		expect(iam.calls).toHaveLength(1)
		expect(iam.calls[0]?.app).toBe('api')
		expect(iam.calls[0]?.schema).toEqual({ scopes: [], actions: [{ action: 'notes.read' }], roles: {} })
		expect(iam.calls[0]?.returnOrigins).toEqual([ORIGIN])
		expect(iam.calls[0]?.adminKey).toBe('px_provisioning')
		expect((await db.runs.getRun(RUN_ID))?.iam_reconcile_applied_at).toBe(time.now())

		time.advance(IAM_RECONCILE_LEASE_S + 1)
		expect(await sweep(db, iam, time.now)).toEqual({ applied: 0, failed: 0, retrying: 0 })
		expect(iam.calls).toHaveLength(1)
		expect((await db.runs.getRun(RUN_ID))?.status).toBe('succeeded')
	})

	test('a run with no reconcile gives the sweep nothing to do', async () => {
		const time = clock()
		const { db } = await runnerFinishedRuns(time, [{ id: RUN_ID, reconcile: null }])
		const iam = fakeIam()

		expect(await sweep(db, iam, time.now)).toEqual({ applied: 0, failed: 0, retrying: 0 })
		expect(iam.calls).toEqual([])
	})

	test('the RPC return and the sweep racing for the same run apply it once, whichever order they run in', async () => {
		const orders: readonly ('deploy-first' | 'sweep-first' | 'concurrent')[] = ['deploy-first', 'sweep-first', 'concurrent']
		for (const order of orders) {
			const time = clock()
			const { db } = await runnerFinishedRuns(time, [{ id: RUN_ID, reconcile: RECONCILE }])
			const iam = fakeIam()
			const provider = deployingProvider(db, iam)

			if (order === 'deploy-first') {
				expect((await provider.deploy(deployInput())).state).toBe('succeeded')
				await sweep(db, iam, time.now)
			} else if (order === 'sweep-first') {
				await sweep(db, iam, time.now)
				expect((await provider.deploy(deployInput())).state).toBe('succeeded')
			} else {
				await Promise.all([provider.deploy(deployInput()), sweep(db, iam, time.now)])
			}
			time.advance(IAM_RECONCILE_LEASE_S + 1)
			await sweep(db, iam, time.now)

			expect({ order, applied: iam.calls.length }).toEqual({ order, applied: 1 })
			expect(typeof (await db.runs.getRun(RUN_ID))?.iam_reconcile_applied_at).toBe('number')
		}
	})

	test('a control process that claimed and died before applying is retried once its lease expires', async () => {
		const time = clock()
		const { db } = await runnerFinishedRuns(time, [{ id: RUN_ID, reconcile: RECONCILE }])
		const iam = fakeIam()
		expect(await db.runs.claimIamReconcile(RUN_ID)).not.toBeNull()

		expect(await sweep(db, iam, time.now)).toEqual({ applied: 0, failed: 0, retrying: 0 })
		time.advance(IAM_RECONCILE_LEASE_S + 1)
		expect(await sweep(db, iam, time.now)).toEqual({ applied: 1, failed: 0, retrying: 0 })
		expect(iam.calls).toHaveLength(1)
	})

	test('a transient IAM failure is retried after the lease, and the run stays green meanwhile', async () => {
		const time = clock()
		const { db } = await runnerFinishedRuns(time, [{ id: RUN_ID, reconcile: RECONCILE }])
		const iam = fakeIam([new ReconcileSchemaError('IAM unavailable', 503), new Error('network connection lost')])

		expect(await sweep(db, iam, time.now)).toEqual({ applied: 0, failed: 0, retrying: 1 })
		expect(await sweep(db, iam, time.now)).toEqual({ applied: 0, failed: 0, retrying: 0 })
		time.advance(IAM_RECONCILE_LEASE_S + 1)
		expect(await sweep(db, iam, time.now)).toEqual({ applied: 0, failed: 0, retrying: 1 })
		time.advance(IAM_RECONCILE_LEASE_S + 1)
		expect(await sweep(db, iam, time.now)).toEqual({ applied: 1, failed: 0, retrying: 0 })
		expect((await db.runs.getRun(RUN_ID))?.status).toBe('succeeded')
	})

	test('a reconcile still failing transiently past the age cap fails the run', async () => {
		const time = clock()
		const { db } = await runnerFinishedRuns(time, [{ id: RUN_ID, reconcile: RECONCILE }])
		const iam = fakeIam([new ReconcileSchemaError('rate limited', 429)])
		time.advance(IAM_RECONCILE_MAX_AGE_S + 1)

		expect(await sweep(db, iam, time.now)).toEqual({ applied: 0, failed: 1, retrying: 0 })
		expect((await db.runs.getRun(RUN_ID))?.status).toBe('failed')
	})

	test('a definite refusal fails the run and is never retried', async () => {
		const refusals: readonly [string, () => Promise<{ harness: Harness; iam: Iam }>][] = [
			['IAM answered 409', async () => ({
				harness: await runnerFinishedRuns(clock(), [{ id: RUN_ID, reconcile: RECONCILE }]),
				iam: fakeIam([new ReconcileSchemaError('conflict', 409)]),
			})],
			['the schema names another app', async () => ({
				harness: await runnerFinishedRuns(clock(), [{ id: RUN_ID, reconcile: { app: 'someone-else', schemaJson: schemaWith('x.y') } }]),
				iam: fakeIam(),
			})],
		]
		for (const [label, setup] of refusals) {
			const time = clock()
			const { harness, iam } = await setup()
			const { db } = harness

			expect({ label, summary: await sweep(db, iam, time.now) }).toEqual({ label, summary: { applied: 0, failed: 1, retrying: 0 } })
			expect((await db.runs.getRun(RUN_ID))?.status).toBe('failed')
			time.advance(IAM_RECONCILE_LEASE_S + 1)
			expect(await sweep(db, iam, time.now)).toEqual({ applied: 0, failed: 0, retrying: 0 })
			expect(iam.calls).toEqual([])
		}
	})

	test('an older reconcile is not applied once a later run of the same app had its own applied', async () => {
		const time = clock()
		const { db } = await runnerFinishedRuns(time, [{ id: RUN_ID, reconcile: RECONCILE }, {
			id: LATER_RUN_ID,
			reconcile: { app: 'api', schemaJson: schemaWith('notes.write') },
		}])
		expect(await db.runs.claimIamReconcile(LATER_RUN_ID)).not.toBeNull()
		expect(await db.runs.markIamReconcileApplied(LATER_RUN_ID)).toBe(true)
		const iam = fakeIam()

		expect(await sweep(db, iam, time.now)).toEqual({ applied: 0, failed: 0, retrying: 0 })
		expect(iam.calls).toEqual([])
	})

	test('a later run whose reconcile was refused does not supersede the older one', async () => {
		const time = clock()
		const { db } = await runnerFinishedRuns(time, [{ id: RUN_ID, reconcile: RECONCILE }, {
			id: LATER_RUN_ID,
			reconcile: { app: 'someone-else', schemaJson: schemaWith('notes.write') },
		}])
		const iam = fakeIam()

		expect(await sweep(db, iam, time.now)).toEqual({ applied: 1, failed: 1, retrying: 0 })
		expect(iam.calls.map((call) => call.schema.actions)).toEqual([[{ action: 'notes.read' }]])
		expect((await db.runs.getRun(LATER_RUN_ID))?.status).toBe('failed')
	})

	test("a transient failure on the deploy's own RPC return leaves the run green for the sweep to retry", async () => {
		const time = clock()
		const { db } = await runnerFinishedRuns(time, [{ id: RUN_ID, reconcile: RECONCILE }])
		const iam = fakeIam([new ReconcileSchemaError('IAM unavailable', 502)])
		const logs: string[] = []

		expect((await deployingProvider(db, iam).deploy(deployInput(logs))).state).toBe('succeeded')
		expect(logs).toEqual(['reconcile-schema failed, the maintenance sweep retries it: IAM unavailable'])
		time.advance(IAM_RECONCILE_LEASE_S + 1)
		expect(await sweep(db, iam, time.now)).toEqual({ applied: 1, failed: 0, retrying: 0 })
	})

	test("a definite refusal on the deploy's own RPC return fails the deploy, as before", async () => {
		const time = clock()
		const { db } = await runnerFinishedRuns(time, [{ id: RUN_ID, reconcile: RECONCILE }])
		const iam = fakeIam([new ReconcileSchemaError('forbidden', 403)])

		expect((await deployingProvider(db, iam).deploy(deployInput())).state).toBe('failed')
	})
})

describe('the maintenance pass', () => {
	test('a throwing IAM reconcile sweep does not cost the Operations replays after it', async () => {
		const harness = createHarness()
		const env: Env = {
			DB: harness.d1,
			REPOSITORIES: harness.repositories,
			ASSETS: { fetch: () => Promise.resolve(new Response('dashboard')) },
			RUN_LOGS: { put: () => Promise.resolve(), get: () => Promise.resolve(null), delete: () => Promise.resolve() },
			DEPLOY_QUEUE: { send: () => Promise.resolve() },
			WAIT_UNTIL: () => {},
			REPO_EVENTS: new FakeRepoSource(),
			ENVIRONMENT: 'local',
		}
		const replayed: string[] = []

		const summary = await runMaintenance(env, {
			fetch: () => Promise.reject(new Error('no network in tests')),
			iamReconcile: () => Promise.reject(new Error('database unavailable')),
			operations: async () => {
				replayed.push('operations')
				return { outcome: 'disabled', revision: null }
			},
			releases: async () => {
				replayed.push('releases')
				return { applied: 0, failed: 0, pending: 0 }
			},
		})

		expect(summary.iamReconcile).toEqual({ applied: 0, failed: 0, retrying: 0 })
		expect(replayed).toEqual(['operations', 'releases'])
	})
})
