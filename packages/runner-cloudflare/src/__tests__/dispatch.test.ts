import type { CloudflareRunnerJob, RunnerStatus } from '@fabrika/provider-cloudflare/runner'
import { describe, expect, test } from 'bun:test'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import { contractDigest } from '../../../auth-core/src/endpoint-digest'
import { dispatchingContainer, type RunContainerStub } from '../dispatch'
import { type R2Like, relayRun, statusKey } from '../relay'

// A stub of the run's Durable Object whose call never settles is what production showed (runs 2026-12-04 and
// 2026-12-05): the job never reached the container and the run was recovered as never dispatched. The relay must
// get the job through a fresh stub instead, and must never post a job twice once a container answered.

const RUN_ID = '0198c0de-0000-7000-8000-000000000002'
const status: RunnerStatus = { runId: RUN_ID, state: 'succeeded', exitCode: 0, startedAt: 1, finishedAt: 9 }
const job: CloudflareRunnerJob = {
	runId: RUN_ID,
	repoUrl: 'https://github.com/acme/app.git',
	ref: 'abcdef1234567890abcdef1234567890abcdef12',
	env: 'stage',
	runnerKey: 'test-runner-key',
	credentials: { CLOUDFLARE_ACCOUNT_ID: 'acc', CLOUDFLARE_API_TOKEN: 'tok' },
	approvedAccess: { kind: 'contract', contract: notesArtifact, contractDigest: contractDigest(notesArtifact) },
}
const fast = { startTimeoutMs: 20, runTimeoutMs: 20 }

class FakeR2 implements R2Like {
	readonly objects = new Map<string, string>()
	async put(key: string, value: string): Promise<void> {
		this.objects.set(key, value)
	}
}

type Fault = 'start hangs' | 'start throws' | 'run hangs' | 'run 409' | 'none'

/** One stub; every call it receives is recorded under its index. */
const stub = (index: number, fault: Fault, calls: string[]): RunContainerStub => ({
	startDeploy: () => {
		calls.push(`${index}:start`)
		if (fault === 'start hangs') return new Promise(() => {})
		if (fault === 'start throws') return Promise.reject(new Error('Network connection lost.'))
		return Promise.resolve()
	},
	deployFetch: (input: string) => {
		const path = new URL(input).pathname
		calls.push(`${index}:${path}`)
		if (path === '/run') {
			if (fault === 'run hangs') return new Promise(() => {})
			if (fault === 'run 409') return Promise.resolve(new Response('{"error":"a run is already in progress"}', { status: 409 }))
			return Promise.resolve(new Response('{}', { status: 202 }))
		}
		if (path === '/logs') return Promise.resolve(new Response('{"ts":1,"stream":"stdout","text":"cloned"}\n'))
		return Promise.resolve(Response.json(status))
	},
	heartbeat: () => {
		calls.push(`${index}:heartbeat`)
	},
})

/** `open` hands out one fresh stub per call, with the faults in order (`none` once they run out). */
const opener = (faults: Fault[], calls: string[]): () => Promise<RunContainerStub> => {
	let opened = 0
	return () => {
		const index = opened++
		calls.push(`open ${index}`)
		return Promise.resolve(stub(index, faults[index] ?? 'none', calls))
	}
}

describe('dispatchingContainer', () => {
	for (const fault of ['start hangs', 'start throws', 'run hangs'] as const) {
		test(`${fault} on the first stub: the run goes through a fresh one, and every later call follows it`, async () => {
			const calls: string[] = []
			const bucket = new FakeR2()
			const result = await relayRun(dispatchingContainer(RUN_ID, opener([fault], calls), fast), bucket, job, { flushIntervalMs: 0 })
			expect(result.status).toEqual(status)
			expect(bucket.objects.get(statusKey(RUN_ID))).toBe(JSON.stringify(status))
			const first = fault === 'run hangs' ? ['open 0', '0:start', '0:/run'] : ['open 0', '0:start']
			expect(calls.filter((call) => !call.endsWith('heartbeat'))).toEqual([...first, 'open 1', '1:start', '1:/run', '1:/logs', '1:/status'])
			expect(calls.filter((call) => call.startsWith('0:') && call.endsWith('heartbeat'))).toEqual([])
		})
	}

	test('a container that answered /run is never asked again, whatever it answered', async () => {
		const calls: string[] = []
		await expect(relayRun(dispatchingContainer(RUN_ID, opener(['run 409'], calls), fast), new FakeR2(), job)).rejects.toThrow(
			'runner rejected /run: 409',
		)
		expect(calls).toEqual(['open 0', '0:start', '0:/run'])
	})

	test('two attempts without an answer fail the start with the last error, and nothing reaches /logs', async () => {
		const calls: string[] = []
		const bucket = new FakeR2()
		await expect(relayRun(dispatchingContainer(RUN_ID, opener(['run hangs', 'start throws'], calls), fast), bucket, job)).rejects.toThrow(
			'Network connection lost.',
		)
		expect(calls).toEqual(['open 0', '0:start', '0:/run', 'open 1', '1:start'])
		expect(bucket.objects.size).toBe(0)
	})

	test('no call but /run reaches a container before the run is dispatched, and /run is posted once', async () => {
		const calls: string[] = []
		const container = dispatchingContainer(RUN_ID, opener([], calls), fast)
		await expect(container.containerFetch('http://container/status')).rejects.toThrow('the run was not dispatched')
		expect(calls).toEqual([])
		expect((await container.containerFetch('http://container/run', { method: 'POST' })).status).toBe(202)
		await expect(container.containerFetch('http://container/run', { method: 'POST' })).rejects.toThrow('already dispatched')
		expect(calls).toEqual(['open 0', '0:start', '0:/run'])
	})
})
