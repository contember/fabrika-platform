import type { CloudflareRunnerJob, RunnerStatus } from '@fabrika/provider-cloudflare/runner'
import { describe, expect, mock, test } from 'bun:test'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import { contractDigest } from '../../../auth-core/src/endpoint-digest'
import { logsKey, statusKey } from '../relay'
import type { Env } from '../worker-env'

// The RPC boundary itself: `startRun` / `cancelRun` must refuse a caller that does not present
// `FABRIKA_RUNNER_KEY` BEFORE any side effect, because a Cloudflare service binding is not a
// capability — any Worker on the account can bind `<env>-vozka-runner`. The fakes below make every
// side effect (addressing the container DO, touching R2) record itself and then throw,
// so "refused first" is proved by an EMPTY record, not by the absence of an assertion.

// `VozkaRunner` extends `WorkerEntrypoint`, and `RunnerContainer` extends `@cloudflare/containers`'
// `Container` (itself a `DurableObject`) — neither module specifier resolves under bun's test runtime.
// Stub both base classes with what the real ones do for our purposes: assign ctx/env.
mock.module('cloudflare:workers', () => ({
	WorkerEntrypoint: class<E> {
		constructor(public readonly ctx: unknown, public readonly env: E) {}
	},
	DurableObject: class<E> {
		constructor(public readonly ctx: unknown, public readonly env: E) {}
	},
}))

const { VozkaRunner } = await import('../worker')
const { runnerInstanceName } = await import('../runner-key')

const RUNNER_KEY = 'test-runner-key'
const RUN_ID = '0198c0de-0000-7000-8000-000000000001'

const job: CloudflareRunnerJob = {
	runId: RUN_ID,
	repoUrl: 'https://github.com/acme/app.git',
	ref: 'abcdef1234567890abcdef1234567890abcdef12',
	env: 'stage',
	runnerKey: RUNNER_KEY,
	credentials: { CLOUDFLARE_ACCOUNT_ID: 'acc', CLOUDFLARE_API_TOKEN: 'tok' },
	approvedAccess: { kind: 'contract', contract: notesArtifact, contractDigest: contractDigest(notesArtifact) },
}

/** Re-read a fixture as a job (a JSON round-trip keeps an intentionally malformed one honest, with no `as`). */
function asJob(value: unknown): CloudflareRunnerJob {
	const box: { v: CloudflareRunnerJob } = JSON.parse(JSON.stringify({ v: value }))
	return box.v
}

/** Every side effect the Worker can reach records itself here and then aborts the call. */
const REACHED_CONTAINER = 'container reached'

function runnerNamespace(touched: string[]): Env['RUNNER'] {
	return {
		idFromName(name: string): never {
			touched.push(`idFromName:${name}`)
			throw new Error(REACHED_CONTAINER)
		},
		newUniqueId(): never {
			touched.push('newUniqueId')
			throw new Error(REACHED_CONTAINER)
		},
		idFromString(): never {
			touched.push('idFromString')
			throw new Error(REACHED_CONTAINER)
		},
		get(): never {
			touched.push('get')
			throw new Error(REACHED_CONTAINER)
		},
		getByName(): never {
			touched.push('getByName')
			throw new Error(REACHED_CONTAINER)
		},
		jurisdiction(): never {
			touched.push('jurisdiction')
			throw new Error(REACHED_CONTAINER)
		},
	}
}

function bucket(touched: string[]): Env['RUN_LOGS'] {
	const record = (label: string) => (): never => {
		touched.push(`r2:${label}`)
		throw new Error('unexpected R2 access')
	}
	return {
		head: record('head'),
		get: record('get'),
		put: record('put'),
		createMultipartUpload: record('createMultipartUpload'),
		resumeMultipartUpload: record('resumeMultipartUpload'),
		delete: record('delete'),
		list: record('list'),
	}
}

interface Harness {
	readonly worker: InstanceType<typeof VozkaRunner>
	readonly touched: string[]
}

function harness(runnerKey?: string): Harness {
	const touched: string[] = []
	const env: Env = {
		RUNNER: runnerNamespace(touched),
		RUN_LOGS: bucket(touched),
		ENVIRONMENT: 'stage',
		...(runnerKey === undefined ? {} : { FABRIKA_RUNNER_KEY: runnerKey }),
	}
	const worker: unknown = Reflect.construct(VozkaRunner, [{ waitUntil: () => {} }, env])
	if (!(worker instanceof VozkaRunner)) {
		throw new Error('failed to construct the mocked Worker entrypoint')
	}
	return { worker, touched }
}

describe('VozkaRunner.startRun', () => {
	test('a legacy mutable non-dry job fails before authentication or container effects', async () => {
		const { worker, touched } = harness(RUNNER_KEY)
		await expect(worker.startRun({ ...job, ref: 'refs/heads/main' })).rejects.toThrow('runner: invalid job')
		expect(touched).toEqual([])
	})

	test('an unconfigured runner key denies every job, before the container or R2', async () => {
		const { worker, touched } = harness()
		await expect(worker.startRun(job)).rejects.toThrow('FABRIKA_RUNNER_KEY is not configured')
		expect(touched).toEqual([])
	})

	test('an empty configured key denies rather than matching an empty presented one', async () => {
		const { worker, touched } = harness('')
		await expect(worker.startRun(job)).rejects.toThrow('FABRIKA_RUNNER_KEY is not configured')
		await expect(worker.startRun({ ...job, runnerKey: '' })).rejects.toThrow('runner: invalid job')
		expect(touched).toEqual([])
	})

	test('a job presenting the wrong key is refused with a message that names nothing', async () => {
		const { worker, touched } = harness(RUNNER_KEY)
		await expect(worker.startRun({ ...job, runnerKey: 'test-runner-keY' })).rejects.toThrow('runner: unauthorized')
		expect(touched).toEqual([])
	})

	test('a malformed job is refused before any side effect, even carrying the right key', async () => {
		const { worker, touched } = harness(RUNNER_KEY)
		await expect(worker.startRun(asJob({ ...job, workerDir: 42 }))).rejects.toThrow('runner: invalid job')
		await expect(worker.startRun({ ...job, repoUrl: 'ext::sh -c id' })).rejects.toThrow('runner: invalid job')
		await expect(worker.startRun(asJob({ ...job, credentials: { CLOUDFLARE_ACCOUNT_ID: 'acc' } }))).rejects.toThrow('runner: invalid job')
		expect(touched).toEqual([])
	})

	test('approved access with a field this runner does not know says Control runs a newer release, naming no field', async () => {
		const { worker, touched } = harness(RUNNER_KEY)
		// What a runner refuses when a later Control adds a field to the approved access, as `checker` was added.
		const later = asJob({ ...job, approvedAccess: { ...job.approvedAccess, fieldOfALaterRelease: 'x' } })
		const refused = await worker.startRun(later).then(() => '', (error: unknown) => String(error))
		expect(refused).toBe(
			"Error: runner: the job carries a field this runner does not know: Control runs a newer release than the runner; deploy the runner of Control's release",
		)
		expect(touched).toEqual([])
	})

	test('a job with no key at all is unauthorized, not merely malformed', async () => {
		const { worker, touched } = harness(RUNNER_KEY)
		const { runnerKey: _unused, ...keyless } = job
		await expect(worker.startRun(asJob(keyless))).rejects.toThrow('runner: unauthorized')
		expect(touched).toEqual([])
	})

	test("the right key proceeds to the run's container, and a start that gets no answer addresses it once more", async () => {
		const { worker, touched } = harness(RUNNER_KEY)
		await expect(worker.startRun(job)).rejects.toThrow(REACHED_CONTAINER)
		const keyed = `idFromName:${await runnerInstanceName(RUNNER_KEY, RUN_ID)}`
		expect(touched).toEqual([keyed, keyed])
	})
})

function relayHarness(
	options: { postError?: Error; refusal?: string; onPut?: () => void; recovery?: RunnerStatus | null; persisted?: RunnerStatus } = {},
) {
	const objects = new Map<string, string>()
	if (options.persisted !== undefined) objects.set(statusKey(RUN_ID), JSON.stringify(options.persisted))
	const paths: string[] = []
	const container = {
		startDeploy: async (runId: string, dryRun: boolean) => {
			expect(runId).toBe(RUN_ID)
			expect(dryRun).toBe(false)
		},
		deployFetch: async (input: string, init?: RequestInit) => {
			const path = new URL(input).pathname
			paths.push(path)
			expect(init?.signal).toBeUndefined()
			if (path === '/run' && options.postError !== undefined) throw options.postError
			if (path === '/run' && options.refusal !== undefined) return Response.json({ error: options.refusal }, { status: 400 })
			throw new Error('unexpected container request')
		},
		heartbeat: async () => {},
		recoverDeploy: async (runId: string) => {
			paths.push(`recover:${runId}`)
			if (options.recovery === undefined) throw new Error('unexpected recovery')
			return options.recovery
		},
	}
	const env = {
		RUN_LOGS: {
			get: async (key: string) => {
				const value = objects.get(key)
				return value === undefined ? null : { text: async () => value }
			},
			put: async (key: string, value: string) => {
				objects.set(key, value)
				options.onPut?.()
			},
		},
		RUNNER: { idFromName: (runId: string) => runId, get: () => container },
		FABRIKA_RUNNER_KEY: RUNNER_KEY,
	}
	const worker: unknown = Reflect.construct(VozkaRunner, [{ waitUntil: () => {} }, env])
	if (!(worker instanceof VozkaRunner)) throw new Error('failed to construct Worker')
	return { worker, paths, objects }
}

describe('VozkaRunner.startRun relay settlement', () => {
	test('a /run that throws is posted once more, then the error stands and the run is left in flight for recovery', async () => {
		const error = new Error('POST response lost')
		const { worker, paths, objects } = relayHarness({ postError: error, recovery: null })
		await expect(worker.startRun(job)).rejects.toBe(error)
		expect(paths).toEqual(['/run', '/run'])
		expect(objects.size).toBe(0)
		expect(await worker.recoverRun(RUN_ID, RUNNER_KEY)).toBeNull()
		expect(paths).toEqual(['/run', '/run', `recover:${RUN_ID}`])
	})
})

describe('VozkaRunner.startRun on a container of an older release', () => {
	test('the run waits for another container instead of failing, and its log says why', async () => {
		const logged = Promise.withResolvers<void>()
		const refusal = 'the runner is of an older release than Control: the runner is 0.9.0-dev.117, Control 0.9.0-dev.118'
		const { worker, paths, objects } = relayHarness({ refusal, onPut: logged.resolve })
		const ended = worker.startRun(job).then(() => 'ended', () => 'ended')
		expect(await Promise.race([logged.promise, ended])).toBeUndefined()
		expect(paths).toEqual(['/run'])
		expect(objects.get(logsKey(RUN_ID))).toContain(refusal)
		expect(objects.has(statusKey(RUN_ID))).toBe(false)
	})
})

describe('VozkaRunner.cancelRun', () => {
	test('an unconfigured runner key denies the cancel, before the container or R2', async () => {
		const { worker, touched } = harness()
		await expect(worker.cancelRun(RUN_ID, RUNNER_KEY)).rejects.toThrow('FABRIKA_RUNNER_KEY is not configured')
		expect(touched).toEqual([])
	})

	test("a wrong key cannot destroy another run's container", async () => {
		const { worker, touched } = harness(RUNNER_KEY)
		await expect(worker.cancelRun(RUN_ID, 'guess')).rejects.toThrow('runner: unauthorized')
		expect(touched).toEqual([])
	})

	test('a run id that is not a uuid never addresses a container', async () => {
		const { worker, touched } = harness(RUNNER_KEY)
		await expect(worker.cancelRun('../../etc', RUNNER_KEY)).rejects.toThrow('runner: invalid run id')
		expect(touched).toEqual([])
	})

	test("the right key proceeds to the run's container", async () => {
		const { worker, touched } = harness(RUNNER_KEY)
		await expect(worker.cancelRun(RUN_ID, RUNNER_KEY)).rejects.toThrow(REACHED_CONTAINER)
		expect(touched).toEqual([`idFromName:${await runnerInstanceName(RUNNER_KEY, RUN_ID)}`])
	})
})

describe('VozkaRunner.recoverRun', () => {
	test('recovery authenticates and validates coordinates before reading storage or fencing the container', async () => {
		const { worker, touched } = harness(RUNNER_KEY)
		await expect(worker.recoverRun(RUN_ID, 'guess')).rejects.toThrow('runner: unauthorized')
		await expect(worker.recoverRun('../../etc', RUNNER_KEY)).rejects.toThrow('runner: invalid run id')
		expect(touched).toEqual([])
		await expect(worker.recoverRun(RUN_ID, RUNNER_KEY)).rejects.toThrow('unexpected R2 access')
		expect(touched).toEqual(['r2:get'])
	})

	test('a persisted terminal status is returned with its IAM reconcile, without touching the container', async () => {
		const persisted: RunnerStatus = {
			runId: RUN_ID,
			state: 'succeeded',
			exitCode: 0,
			iamReconcile: { app: 'api', schemaJson: '{"actions":[]}' },
			startedAt: 1,
			finishedAt: 9,
		}
		const { worker, paths } = relayHarness({ persisted })
		expect(await worker.recoverRun(RUN_ID, RUNNER_KEY)).toEqual(persisted)
		expect(paths).toEqual([])
	})

	test("with no persisted status the run's Durable Object settles it", async () => {
		const settled: RunnerStatus = { runId: RUN_ID, state: 'failed', error: 'runner never dispatched the run', startedAt: 1, finishedAt: 1 }
		const { worker, paths } = relayHarness({ recovery: settled })
		expect(await worker.recoverRun(RUN_ID, RUNNER_KEY)).toEqual(settled)
		expect(paths).toEqual([`recover:${RUN_ID}`])
	})
})

/** A namespace whose ids are real enough to follow: `get` records the name it was given, then stops the call. */
function addressingNamespace(touched: string[]): Env['RUNNER'] {
	const refuse = (label: string) => (): never => {
		touched.push(label)
		throw new Error(REACHED_CONTAINER)
	}
	const id = (name: string): DurableObjectId => ({ name, toString: () => name, equals: (other) => other.name === name })
	return {
		idFromName: (name: string) => id(name),
		newUniqueId: refuse('newUniqueId'),
		idFromString: refuse('idFromString'),
		get(target: DurableObjectId): never {
			touched.push(`get:${target.name ?? ''}`)
			throw new Error(REACHED_CONTAINER)
		},
		getByName: refuse('getByName'),
		jurisdiction: refuse('jurisdiction'),
	}
}

describe("a run's container is addressed by a keyed name", () => {
	test('startRun, cancelRun and recoverRun reach the same instance, and none names it by the run id', async () => {
		const touched: string[] = []
		const noPersistedStatus: Pick<Env['RUN_LOGS'], 'get'> = { get: async () => null }
		const env = { RUNNER: addressingNamespace(touched), RUN_LOGS: noPersistedStatus, ENVIRONMENT: 'stage', FABRIKA_RUNNER_KEY: RUNNER_KEY }
		const worker: unknown = Reflect.construct(VozkaRunner, [{ waitUntil: () => {} }, env])
		if (!(worker instanceof VozkaRunner)) throw new Error('failed to construct the mocked Worker entrypoint')

		await expect(worker.startRun(job)).rejects.toThrow(REACHED_CONTAINER)
		await expect(worker.cancelRun(RUN_ID, RUNNER_KEY)).rejects.toThrow(REACHED_CONTAINER)
		await expect(worker.recoverRun(RUN_ID, RUNNER_KEY)).rejects.toThrow(REACHED_CONTAINER)

		const keyed = `get:${await runnerInstanceName(RUNNER_KEY, RUN_ID)}`
		// startRun's second attempt addresses the same keyed instance through a fresh stub.
		expect(touched).toEqual([keyed, keyed, keyed, keyed])
		expect(keyed).not.toContain(RUN_ID)
	})
})

describe('VozkaRunner database exports', () => {
	const exportJob = {
		dump: RUN_ID,
		accountId: 'acc',
		namespaceId: 'a'.repeat(32),
		object: 'application',
		bookmark: 'bookmark',
		databaseBytes: 1,
		contractDigest: `sha256:${'b'.repeat(64)}`,
		bucket: 'files',
		apiToken: 'secret-token',
	}

	test('a caller without the key starts nothing and reads nothing', async () => {
		const { worker, touched } = harness(RUNNER_KEY)
		await expect(worker.startExport({ ...exportJob, runnerKey: 'another' })).rejects.toThrow('runner: unauthorized')
		await expect(worker.startExport(exportJob)).rejects.toThrow('runner: unauthorized')
		await expect(worker.exportStatus(RUN_ID, 'another')).rejects.toThrow('runner: unauthorized')
		expect(touched).toEqual([])
	})

	test('a malformed job is refused without quoting it', async () => {
		const { worker, touched } = harness(RUNNER_KEY)
		await expect(worker.startExport({ ...exportJob, runnerKey: RUNNER_KEY, bucket: '../secret-token' })).rejects.toThrow(/^runner: invalid export job$/)
		await expect(worker.exportStatus('../x', RUNNER_KEY)).rejects.toThrow('runner: invalid dump id')
		expect(touched).toEqual([])
	})

	test('the job goes to the container keyed to its dump', async () => {
		const { worker, touched } = harness(RUNNER_KEY)
		await expect(worker.startExport({ ...exportJob, runnerKey: RUNNER_KEY })).rejects.toThrow(REACHED_CONTAINER)
		expect(touched).toEqual([`idFromName:${await runnerInstanceName(RUNNER_KEY, RUN_ID)}`])
	})
})
