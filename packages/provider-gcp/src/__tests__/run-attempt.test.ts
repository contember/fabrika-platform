// What a cancel and a recovery read and do with a run's checkpoint, over the fake API server.

import { applyObject, deploymentAddress, deploymentObject, kubernetesClient, kubernetesPath } from '@fabrika/kubernetes'
import { fakeKubernetes, rollOut } from '@fabrika/kubernetes/testing'
import { cancelRun, type JsonValue, reconcileRun } from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import type { CloudBuild } from '../google/cloud-build'
import { JOB_SCHEDULE_GENERATION } from '../job-schedule'
import { GCP_LABELS, gcpEnvironmentResources } from '../resources'
import { GCP_RUN_DEADLINE_MS, gcpRunAttempt, parseGcpCheckpoint, type RecordedCheckpoint } from '../run-attempt'
import { asControl, grantControl } from './helpers/control-rights'

const NAMESPACE = 'ns-acme-prod'
const TOKEN = '019b0d2e-7c4a-7f3e-9a61-5d2c8e4b1f07'
const EARLIER = '019b0d2e-7c4a-7f3e-9a61-5d2c8e4b1f06'
const LATER = '019b0d2e-7c4a-7f3e-9a61-5d2c8e4b1f08'
const BUILD = '0accec26-d6de-4757-8e74-d080f38eaaab'
const resources = gcpEnvironmentResources('notes', 'prod')
const address = deploymentAddress(NAMESPACE, resources.deployment)
const path = kubernetesPath(address)
const signal = new AbortController().signal

const requested: RecordedCheckpoint = { buildToken: TOKEN, buildId: BUILD, rolloutRequested: true, previousRevision: '1' }
const landed: RecordedCheckpoint = { ...requested, generation: 2 }

function setup(builds: readonly CloudBuild[] = []) {
	const fake = fakeKubernetes([NAMESPACE])
	grantControl(fake, NAMESPACE)
	const client = kubernetesClient({ credentials: fake.credentials, fetch: asControl(fake) })
	const cancelled: string[] = []
	const attempt = gcpRunAttempt({
		kubernetes: client,
		namespace: NAMESPACE,
		resources,
		builds: {
			findBuilds: async (tag) => (tag === `run-${TOKEN}` ? builds : []),
			cancelBuild: async (id) => {
				cancelled.push(id)
				return null
			},
		},
	})
	/** The Deployment written by the run of `token`, and what its controller made of it. */
	const write = async (token: string, outcome: 'ready' | 'stuck' | null, generation?: string) => {
		const object = deploymentObject({
			namespace: NAMESPACE,
			name: resources.deployment,
			selector: resources.selector,
			labels: resources.labels,
			podAnnotations: { [GCP_LABELS.run]: token },
			replicas: 1,
			progressDeadlineSeconds: 600,
			container: {
				name: 'server',
				image: `registry.example/notes@sha256:${'a'.repeat(64)}`,
				command: ['bun', 'server.js'],
				env: generation === undefined ? [] : [{ name: JOB_SCHEDULE_GENERATION, value: generation }],
				cpu: '250m',
				memory: '512Mi',
				runAs: { uid: 1000, gid: 1000 },
				port: 3000,
			},
		})
		await applyObject(client, 'Deployments.Apply', address, object)
		if (outcome !== null) rollOut(fake, path, outcome)
	}
	const writes = () => fake.calls.filter((call) => call.method === 'PATCH').length
	return { fake, attempt, write, writes, cancelled }
}

describe('a checkpoint', () => {
	test('is read only in the form a run recorded', () => {
		expect(parseGcpCheckpoint({ ...landed })).toEqual(landed)
		const others: readonly (JsonValue | undefined)[] = [
			undefined,
			null,
			{},
			{ buildToken: TOKEN, runId: 'cf1' },
			{ buildToken: TOKEN, rolloutRequested: true },
		]
		for (const other of others) expect(parseGcpCheckpoint(other)).toBeNull()
	})
})

describe('a run given up before its Deployment was written', () => {
	test('has its build cancelled, found by its tag when no id was recorded', async () => {
		const lost = setup([{ id: BUILD, state: 'running', failure: null, images: [] }])
		await lost.attempt.discard({ buildToken: TOKEN }, signal)
		const known = setup()
		await known.attempt.discard({ buildToken: TOKEN, buildId: BUILD, migrationRequested: true }, signal)
		const none = setup()
		await none.attempt.discard({ buildToken: TOKEN }, signal)
		expect([lost.cancelled, known.cancelled, none.cancelled]).toEqual([[BUILD], [BUILD], []])
	})

	test('and one after it stops nothing', async () => {
		const { attempt, cancelled, writes } = setup()
		await attempt.stop(landed, signal)
		expect([cancelled, writes()]).toEqual([[], 0])
	})
})

describe('the verdict', () => {
	test("is the run's own rollout's", async () => {
		const { attempt, write } = setup()
		await write(EARLIER, 'ready')
		// Not written yet, as far as anyone knows.
		expect(await attempt.observe(requested, signal)).toEqual({ state: 'pending', status: 'rollout_unconfirmed' })
		await write(TOKEN, null)
		expect(await attempt.observe(requested, signal)).toEqual({ state: 'pending', status: 'progressing' })
		await write(TOKEN, 'ready')
		expect(await attempt.observe(landed, signal)).toEqual({ state: 'active' })
		await write(LATER, 'ready')
		expect(await attempt.observe(landed, signal)).toMatchObject({ state: 'failed', reason: expect.stringContaining('no longer runs this version') })
	})

	test('of a Deployment that is gone waits only for a write that may still land', async () => {
		const { attempt } = setup()
		expect(await attempt.observe(requested, signal)).toEqual({ state: 'pending', status: 'rollout_unconfirmed' })
		expect(await attempt.observe(landed, signal)).toEqual({ state: 'absent' })
	})

	test('is none when the read failed or was aborted', async () => {
		const { fake, attempt } = setup()
		fake.failNext('GET', path, 503, 'ServiceUnavailable')
		expect(await attempt.observe(landed, signal)).toMatchObject({ state: 'unobservable' })
		const reason = new Error('stop')
		expect(await attempt.observe(landed, AbortSignal.abort(reason))).toEqual({ state: 'unobservable', cause: reason })
	})
})

describe('a failed rollout', () => {
	// Neither a cancel nor a reconcile reads them.
	const unread = { provider: 'gcp', version: 1, payload: {} }
	const reference = {
		runId: 'run-1',
		externalId: TOKEN,
		environment: { appId: 'notes', env: 'prod', target: unread, artifact: unread },
		providerState: { ...landed },
		startedAtMs: Date.now(),
		signal,
	}

	test('is put back once by the recovery that finds it, which fails the run', async () => {
		const { attempt, write, writes, fake } = setup()
		await write(EARLIER, 'ready')
		await write(TOKEN, 'stuck')
		const before = writes()
		expect(await attempt.observe(landed, signal)).toMatchObject({ state: 'failed', reason: expect.stringContaining('revision 1 is put back') })
		expect(JSON.stringify(fake.get(path))).toContain(EARLIER)
		// Whoever reads it next finds another version there, and writes nothing.
		expect(await attempt.observe(landed, signal)).toMatchObject({ state: 'failed' })
		expect(writes()).toBe(before + 1)
	})

	test('is put back as the newest owner of the jobs, just above the version that failed', async () => {
		const { attempt, write, writes, fake } = setup()
		await write(EARLIER, 'ready', '01900000-0000-7000-8000-000000000001')
		await write(TOKEN, 'stuck', '01900000-0000-7000-8fff-ffffffffffff')
		expect(await attempt.observe(landed, signal)).toMatchObject({ state: 'failed', reason: expect.stringContaining('revision 1 is put back') })
		const restored = JSON.stringify(fake.get(path))
		expect(restored).toContain(EARLIER)
		expect(restored).toContain('"value":"01900000-0000-7000-9000-000000000000"')
		const before = writes()
		expect(await attempt.observe(landed, signal)).toMatchObject({ state: 'failed' })
		expect(writes()).toBe(before)
	})

	test('that was put back without its write ever recorded is told by the version kept of it', async () => {
		const { attempt, write, writes } = setup()
		await write(EARLIER, 'ready')
		await write(TOKEN, 'stuck')
		// Neither the generation nor the outcome of the first read was stored.
		expect(await attempt.observe(requested, signal)).toMatchObject({ state: 'failed' })
		const before = writes()
		expect(await attempt.observe(requested, signal)).toMatchObject({ state: 'failed', reason: expect.stringContaining('no longer runs this version') })
		expect(writes()).toBe(before)
	})

	test('whose revert is refused stays unsettled, and the next read tries again', async () => {
		const { attempt, write, fake } = setup()
		await write(EARLIER, 'ready')
		await write(TOKEN, 'stuck')
		// The controller wrote its status in between, as it often does.
		fake.failNext('PATCH', path, 409, 'Conflict')
		expect(await attempt.observe(landed, signal)).toMatchObject({ state: 'unobservable' })
		expect(await attempt.observe(landed, signal)).toMatchObject({ state: 'failed', reason: expect.stringContaining('put back') })
	})

	test('is put back by a cancel and by a reconcile alike; a rollout under way is left to its verdict', async () => {
		for (const settle of [cancelRun, reconcileRun]) {
			const { attempt, write, writes, fake } = setup()
			await write(EARLIER, 'ready')
			await write(TOKEN, null)
			const before = writes()
			const open = await settle(attempt, { ...reference })
			expect(['pending', 'running']).toContain(open.state)
			expect(writes()).toBe(before)
			rollOut(fake, path, 'stuck')
			const settled = await settle(attempt, { ...reference })
			expect(['settled', 'failed']).toContain(settled.state)
			expect(JSON.stringify(fake.get(path))).toContain(EARLIER)
		}
	})

	test('a run is waited for through its queue, build, private service, restore point, migration and rollout', () => {
		expect(GCP_RUN_DEADLINE_MS).toBe((15 + 60 + 15 + 15 + 30 + 30) * 60_000)
	})
})
