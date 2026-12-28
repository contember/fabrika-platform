import { type CloudflareRunnerJob, PLATFORM_RELEASE, type RunnerStatus } from '@fabrika/provider-cloudflare/runner'
import { describe, expect, test } from 'bun:test'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import { contractDigest } from '../../../auth-core/src/endpoint-digest'
import { type ContainerLike, logsKey, type R2Like, statusKey } from '../relay'
import { relayUntilAccepted, REPEAT_FOR_MS, REPEAT_INTERVAL_MS } from '../repeat'

// A platform upgrade replaces the runner's containers gradually, so a deploy right after it can meet a container of the
// earlier release. That container refuses the job, and the run repeats until a container of Control's release takes it.

const RUN_ID = '0198c0de-0000-7000-8000-000000000001'

const job: CloudflareRunnerJob = {
	runId: RUN_ID,
	repoUrl: 'https://github.com/acme/app.git',
	ref: 'abcdef1234567890abcdef1234567890abcdef12',
	env: 'stage',
	credentials: { CLOUDFLARE_ACCOUNT_ID: 'acc', CLOUDFLARE_API_TOKEN: 'tok' },
	approvedAccess: {
		kind: 'contract',
		contract: notesArtifact,
		contractDigest: contractDigest(notesArtifact),
		platformRelease: PLATFORM_RELEASE,
	},
}

const succeeded: RunnerStatus = { runId: RUN_ID, state: 'succeeded', exitCode: 0, startedAt: 1, finishedAt: 9 }

/** What a container of 0.9.0-dev.116 answers, word for word: it knows no `platformRelease`, and its schema is strict. */
const DEV_116 =
	"body is not a valid CloudflareRunnerJob: the job carries a field this runner does not know: Control runs a newer release than the runner; deploy the runner of Control's release"
const OTHER_RELEASE = `the runner is of another release than Control: the runner is 0.9.0-dev.117, Control ${PLATFORM_RELEASE}`

const refusing = (error: string): ContainerLike => ({
	containerFetch: async (input) => {
		if (new URL(input).pathname !== '/run') throw new Error('nothing runs in a container that refused the job')
		return Response.json({ error }, { status: 400 })
	},
})

const accepting: ContainerLike = {
	containerFetch: async (input) => {
		const path = new URL(input).pathname
		if (path === '/run') return Response.json({ accepted: true }, { status: 202 })
		if (path === '/logs') return new Response(`${JSON.stringify({ ts: 7, stream: 'stdout', text: 'deployed' })}\n`)
		return Response.json(succeeded)
	},
}

/** Runs the job over `containers`, the last of which answers every later attempt, on a clock only the waits move. */
async function relay(containers: readonly ContainerLike[], duringWait: (objects: ReadonlyMap<string, string>) => void = () => {}) {
	const objects = new Map<string, string>()
	const bucket: R2Like = {
		put: async (key, value) => {
			objects.set(key, value)
		},
	}
	const waits: number[] = []
	let clock = 1_000
	let opened = 0
	const open = (): ContainerLike => {
		const container = containers[Math.min(opened++, containers.length - 1)]
		if (container === undefined) throw new Error('no container')
		return container
	}
	const result = await relayUntilAccepted(open, bucket, job, {
		now: () => clock,
		sleep: async (ms) => {
			waits.push(ms)
			clock += ms
			duringWait(objects)
		},
	})
	const lines = (objects.get(logsKey(RUN_ID)) ?? '').split('\n').map((line): { text: string } => JSON.parse(line)).map(({ text }) => text)
	const persisted: unknown = JSON.parse(objects.get(statusKey(RUN_ID)) ?? 'null')
	return { result, waits, lines, persisted, opened }
}

describe('a run whose container is of another release', () => {
	test('repeats until a container of the release takes it, and its log keeps every refusal', async () => {
		const logsWhileWaiting: string[] = []
		const { result, waits, lines, persisted } = await relay(
			[refusing(DEV_116), refusing(OTHER_RELEASE), accepting],
			(objects) => logsWhileWaiting.push(objects.get(logsKey(RUN_ID)) ?? ''),
		)

		expect(result.status).toEqual(succeeded)
		expect(persisted).toEqual(succeeded)
		expect(waits).toEqual([REPEAT_INTERVAL_MS, REPEAT_INTERVAL_MS])
		expect(lines).toHaveLength(3)
		expect(lines[0]).toContain('Control runs a newer release than the runner')
		expect(lines[1]).toContain(OTHER_RELEASE)
		expect(lines[2]).toBe('deployed')
		// Whoever watches the run reads why it waits while it waits.
		expect(logsWhileWaiting[0]).toContain('Control runs a newer release than the runner')
	})

	test('fails with the reason, having changed nothing, once the runner stayed on the other release for the whole bound', async () => {
		const { result, waits, lines, persisted } = await relay([refusing(OTHER_RELEASE)])

		expect(waits.reduce((sum, ms) => sum + ms, 0)).toBe(REPEAT_FOR_MS)
		expect(result.status).toMatchObject({ runId: RUN_ID, state: 'failed', untouched: true })
		expect(result.status.error).toContain(OTHER_RELEASE)
		expect(persisted).toEqual(result.status)
		expect(lines.at(-1)).toContain('nothing was deployed')
	})

	test('any other refusal fails at once', async () => {
		await expect(relay([refusing('body is not a valid CloudflareRunnerJob: invalid job'), accepting])).rejects.toThrow('runner rejected /run: 400')
	})
})
