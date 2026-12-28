import { describe, expect, mock, spyOn, test } from 'bun:test'
import type { Env } from '../worker-env'

// Backlog 89. Any Worker on the account can bind `RunnerContainer` and start an instance under a name of
// its own. Every method that names a run persists that run's status (and IAM reconcile) to R2, so each
// refuses a run whose keyed name is not this instance's — before the container, DO storage or R2.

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
const { DEADLINE_PASSED, NEVER_DISPATCHED, RUN_DEADLINE_MS } = await import('../run-outcome')
const { EXPORT_DEADLINE_MS } = await import('../export-run')

const RUNNER_KEY = 'test-runner-key'
const RUN_ID = '0198c0de-0000-7000-8000-000000000001'
const exportJob = {
	dump: RUN_ID,
	accountId: 'acc',
	namespaceId: 'a'.repeat(32),
	object: 'application',
	bookmark: 'bookmark',
	databaseBytes: 1,
	contractDigest: `sha256:${'b'.repeat(64)}`,
	bucket: 'files',
	apiToken: 'tok',
}
const FOREIGN = 'runner: this instance does not belong to that run'

const id = (name: string): DurableObjectId => ({ name, toString: () => name, equals: (other) => other.name === name })

/** An instance named `selfName` that records every touch of its container, storage and R2 after construction. */
function instance(selfName: string, touched: string[]) {
	let constructed = false
	const record = (label: string): void => {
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
			get: () => {
				record('storage.get')
				return Promise.resolve(undefined)
			},
			put: () => {
				record('storage.put')
				return Promise.resolve()
			},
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
		ENVIRONMENT: 'stage',
		FABRIKA_RUNNER_KEY: RUNNER_KEY,
	}
	const created: unknown = Reflect.construct(RunnerContainer, [ctx, env])
	if (!(created instanceof RunnerContainer)) throw new Error('failed to construct the container DO')
	constructed = true
	return created
}

describe('RunnerContainer refuses a run that is not its own', () => {
	test("an instance another Worker named cannot start, recover or back-stop a real run's id", async () => {
		for (const selfName of [RUN_ID, 'attacker-chosen', await runnerInstanceName('another-key', RUN_ID)]) {
			const touched: string[] = []
			const container = instance(selfName, touched)

			await expect(container.startDeploy(RUN_ID, false)).rejects.toThrow(FOREIGN)
			await expect(container.recoverDeploy(RUN_ID)).rejects.toThrow(FOREIGN)
			await expect(container.armBackstop(RUN_ID)).rejects.toThrow(FOREIGN)
			await expect(container.backstopCheck({ runId: RUN_ID, deadline: 0 })).rejects.toThrow(FOREIGN)
			await expect(container.startExport(exportJob)).rejects.toThrow(FOREIGN)
			await expect(container.exportStatus(RUN_ID)).rejects.toThrow(FOREIGN)
			await expect(container.exportCheck({ dump: RUN_ID })).rejects.toThrow(FOREIGN)
			expect({ selfName, touched }).toEqual({ selfName, touched: [] })
		}
	})

	test("the run's own keyed instance proceeds to the run's status in R2", async () => {
		const touched: string[] = []
		const container = instance(await runnerInstanceName(RUNNER_KEY, RUN_ID), touched)

		// Past the check the backstop reads the persisted status; the failed read reschedules the tick.
		const diagnostic = spyOn(console, 'error').mockImplementation(() => {})
		try {
			await container.backstopCheck({ runId: RUN_ID, deadline: Date.now() + 60_000 })
		} finally {
			diagnostic.mockRestore()
		}
		expect(touched).toContain('r2')
	})
})

/** The run's own instance over a running, healthy container whose run is still in flight; records what it does. */
async function inFlightRun(
	events: string[],
	dispatchedAt?: number,
	exported: () => Response = () => Response.json({ state: 'running' }),
	accepted: () => Response = () => new Response(null, { status: 202 }),
) {
	const stored = new Map<string, unknown>([['__CF_CONTAINER_STATE', { status: 'healthy', lastChange: Date.now() }]])
	if (dispatchedAt !== undefined) stored.set('dispatchedAt', dispatchedAt)
	const objects = new Map<string, string>()
	let running = true
	const exited = Promise.withResolvers<void>()
	const ctx = {
		id: id(await runnerInstanceName(RUNNER_KEY, RUN_ID)),
		container: {
			get running() {
				return running
			},
			monitor: () => exited.promise,
			getTcpPort: () => ({
				fetch: async (url: string) => {
					const path = new URL(url).pathname
					events.push(`fetch ${path}`)
					if (path === '/export') return exported()
					if (path === '/run') return accepted()
					if (path === '/status') return Response.json({ runId: RUN_ID, state: 'installing', startedAt: 1 })
					return new Response(`${JSON.stringify({ ts: 1, stream: 'stdout', text: 'bun install' })}\n`)
				},
			}),
			start: () => {
				events.push('container.start')
				running = true
			},
			destroy: async () => {
				events.push('container.destroy')
				running = false
				exited.resolve()
			},
		},
		storage: {
			sql: {
				exec: (query: string, ...values: unknown[]) => {
					if (query.startsWith('DELETE FROM container_schedules WHERE callback')) events.push(`unschedule ${String(values[0])}`)
					return []
				},
			},
			get: async (key: string) => stored.get(key),
			delete: async (key: string) => {
				events.push(`storage.delete ${key}`)
				return stored.delete(key)
			},
			put: async (key: string, value: unknown) => {
				if (!key.startsWith('__CF')) events.push(`storage.put ${key}`)
				stored.set(key, value)
			},
			setAlarm: () => Promise.resolve(),
			getAlarm: () => Promise.resolve(null),
			deleteAlarm: () => Promise.resolve(),
			sync: () => Promise.resolve(),
		},
		blockConcurrencyWhile: () => Promise.resolve(),
	}
	const unused = (): never => {
		throw new Error('unexpected')
	}
	// Untyped like worker.test.ts's: R2's `put` overloads admit no plain fake, and only these members are reached.
	const env = {
		RUNNER: { idFromName: (name: string) => id(name), newUniqueId: unused, idFromString: unused, get: unused, getByName: unused, jurisdiction: unused },
		RUN_LOGS: {
			head: unused,
			// No status is persisted yet: the run is in flight.
			get: async () => null,
			put: async (key: string, value: string) => {
				events.push(`r2.put ${key.split('/').at(-1) ?? ''}`)
				objects.set(key, value)
			},
			createMultipartUpload: unused,
			resumeMultipartUpload: unused,
			delete: unused,
			list: unused,
		},
		ENVIRONMENT: 'stage',
		FABRIKA_RUNNER_KEY: RUNNER_KEY,
	}
	const created: unknown = Reflect.construct(RunnerContainer, [ctx, env])
	if (!(created instanceof RunnerContainer)) throw new Error('failed to construct the container DO')
	return { container: created, objects }
}

describe('RunnerContainer dispatches a run once', () => {
	test('a second /run is refused from storage, without reaching any container', async () => {
		const events: string[] = []
		const { container } = await inFlightRun(events, Date.now())
		const refused = await container.deployFetch('http://container/run', { method: 'POST', body: '{}' })
		expect(refused.status).toBe(409)
		expect(events).toEqual([])
	})

	test('the first /run records the dispatch before it reaches the container', async () => {
		const events: string[] = []
		const { container } = await inFlightRun(events)
		await container.deployFetch('http://container/run', { method: 'POST', body: '{}' })
		expect(events).toEqual(['storage.put dispatchedAt', 'fetch /run'])
		expect((await container.deployFetch('http://container/run', { method: 'POST', body: '{}' })).status).toBe(409)
		expect(events).toEqual(['storage.put dispatchedAt', 'fetch /run'])
	})
})

describe('RunnerContainer whose container is of an older release', () => {
	const refusal = (error: string) => () => Response.json({ error }, { status: 400 })
	const OLDER_RUNNER = 'the runner is of an older release than Control: the runner is 0.9.0-dev.117, Control 0.9.0-dev.118'

	test('gives the refused job back, so the next start gets a new container and the job again', async () => {
		const events: string[] = []
		const { container } = await inFlightRun(events, undefined, undefined, refusal(OLDER_RUNNER))
		const post = () => container.deployFetch('http://container/run', { method: 'POST', body: '{}' })

		const refused = await post()
		expect(refused.status).toBe(400)
		expect(await refused.text()).toContain(OLDER_RUNNER)
		// The earlier backstop's deadline would otherwise stop the repeated run.
		expect(events).toEqual([
			'storage.put dispatchedAt',
			'fetch /run',
			'storage.put refusal',
			'storage.delete dispatchedAt',
			'unschedule backstopCheck',
			'container.destroy',
		])
	})

	test('the next start boots a container again and hands it the job once', async () => {
		const answers = [refusal(OLDER_RUNNER), () => new Response(null, { status: 202 })]
		const events: string[] = []
		const { container } = await inFlightRun(events, undefined, undefined, () => (answers.shift() ?? refusal('no more answers'))())
		const post = () => container.deployFetch('http://container/run', { method: 'POST', body: '{}' })

		await container.startDeploy(RUN_ID, false)
		expect((await post()).status).toBe(400)
		events.length = 0
		await container.startDeploy(RUN_ID, false)
		expect((await post()).status).toBe(202)
		expect((await post()).status).toBe(409)
		expect(events.filter((event) => event === 'container.start' || event === 'fetch /run')).toEqual(['container.start', 'fetch /run'])
	})

	test('a run cancelled while it waits starts no other container', async () => {
		const events: string[] = []
		const { container } = await inFlightRun(events, undefined, undefined, refusal(OLDER_RUNNER))
		await container.startDeploy(RUN_ID, false)
		await container.deployFetch('http://container/run', { method: 'POST', body: '{}' })
		await container.cancelDeploy()
		events.length = 0
		await expect(container.startDeploy(RUN_ID, false)).rejects.toThrow('run cancelled')
		expect(events).toEqual([])
	})

	test('a run that ends before a newer container took it says why, and that it changed nothing', async () => {
		const { container } = await inFlightRun([], undefined, undefined, refusal(OLDER_RUNNER))
		await container.startDeploy(RUN_ID, false)
		await container.deployFetch('http://container/run', { method: 'POST', body: '{}' })
		expect(await container.recoverDeploy(RUN_ID)).toMatchObject({ state: 'failed', error: OLDER_RUNNER, untouched: true })
	})

	test('any other refusal keeps the dispatch', async () => {
		const events: string[] = []
		const { container } = await inFlightRun(events, undefined, undefined, refusal('body is not a valid CloudflareRunnerJob: invalid job'))
		expect((await container.deployFetch('http://container/run', { method: 'POST', body: '{}' })).status).toBe(400)
		expect(events).toEqual(['storage.put dispatchedAt', 'fetch /run'])
	})
})

describe('RunnerContainer recovers a run that was never dispatched', () => {
	test('one it was asked to start changed nothing; one it never heard of may run in another instance', async () => {
		const asked = (await inFlightRun([])).container
		await asked.startDeploy(RUN_ID, false)
		expect(await asked.recoverDeploy(RUN_ID)).toMatchObject({ state: 'failed', error: NEVER_DISPATCHED, untouched: true })
		await expect(asked.deployFetch('http://container/run', { method: 'POST', body: '{}' })).rejects.toThrow('run cancelled')

		const unasked = (await inFlightRun([])).container
		const recovered = await unasked.recoverDeploy(RUN_ID)
		expect(recovered).toMatchObject({ state: 'failed', error: NEVER_DISPATCHED })
		expect(recovered?.untouched).toBeUndefined()
	})
})

describe('RunnerContainer past the deadline', () => {
	test('the backstop stops a container still in flight before it persists the failure, and nothing boots it again', async () => {
		const events: string[] = []
		const { container, objects } = await inFlightRun(events)

		await container.backstopCheck({ runId: RUN_ID, deadline: Date.now() - 1 })

		expect(events).toEqual([
			'fetch /status',
			'fetch /logs',
			'r2.put logs.ndjson',
			'storage.put runCancelled',
			'container.destroy',
			'r2.put status.json',
		])
		expect(JSON.parse(objects.get(`runs/${RUN_ID}/status.json`) ?? 'null')).toMatchObject({ state: 'failed', error: DEADLINE_PASSED })
		// A relay still polling the container is refused instead of booting a fresh one.
		await expect(container.deployFetch('http://container/status')).rejects.toThrow('run cancelled')
		expect(events).not.toContain('container.start')
	})

	test("Control's recovery stops it the same way when it settles the run first", async () => {
		const events: string[] = []
		const { container } = await inFlightRun(events, Date.now() - RUN_DEADLINE_MS - 1)
		expect(await container.recoverDeploy(RUN_ID)).toMatchObject({ state: 'failed', error: DEADLINE_PASSED })
		expect(events.slice(-3)).toEqual(['storage.put runCancelled', 'container.destroy', 'r2.put status.json'])
	})

	test('before the deadline the backstop leaves the container running', async () => {
		const events: string[] = []
		const { container } = await inFlightRun(events)
		await container.backstopCheck({ runId: RUN_ID, deadline: Date.now() + 60_000 })
		expect(events).toEqual(['fetch /status'])
	})
})

describe('RunnerContainer runs a database export', () => {
	test('a started job reaches the container once', async () => {
		const events: string[] = []
		const { container } = await inFlightRun(events, undefined, () => Response.json({ accepted: true }, { status: 202 }))
		expect(await container.exportStatus(RUN_ID)).toBeNull()
		await container.startExport(exportJob)
		await container.startExport(exportJob)
		expect(events).toEqual(['fetch /', 'fetch /export', 'storage.put dispatchedAt'])
	})

	test('a refused start is not recorded, so a later one sends the job again', async () => {
		const events: string[] = []
		const { container } = await inFlightRun(events, undefined, () => Response.json({ error: 'no' }, { status: 400 }))
		await expect(container.startExport(exportJob)).rejects.toThrow('refused the export (400)')
		expect(await container.exportStatus(RUN_ID)).toBeNull()
	})

	test('an outcome is stored, then the container is stopped, and later answers come from storage', async () => {
		const events: string[] = []
		const failed = { state: 'failed', code: 'export_incomplete' } as const
		const { container } = await inFlightRun(events, Date.now(), () => Response.json(failed))
		expect(await container.exportStatus(RUN_ID)).toEqual(failed)
		expect(await container.exportStatus(RUN_ID)).toEqual(failed)
		expect(events).toEqual(['fetch /export', 'storage.put exportStatus', 'storage.put runCancelled', 'container.destroy'])
	})

	test('a repeated start after the job ended changes nothing', async () => {
		const events: string[] = []
		const { container } = await inFlightRun(events, Date.now(), () => Response.json({ state: 'succeeded' }))
		await container.exportStatus(RUN_ID)
		const before = [...events]
		await container.startExport(exportJob)
		expect(events).toEqual(before)
		expect(await container.exportStatus(RUN_ID)).toEqual({ state: 'succeeded' })
	})

	test('a cancelled job has failed at once', async () => {
		const { container } = await inFlightRun([], Date.now())
		await container.cancelDeploy()
		expect(await container.exportStatus(RUN_ID)).toEqual({ state: 'failed', code: 'export_lost' })
	})

	test('a container that was replaced holds no job: the export is lost', async () => {
		const { container } = await inFlightRun([], Date.now(), () => Response.json({ error: 'no export started' }, { status: 404 }))
		expect(await container.exportStatus(RUN_ID)).toEqual({ state: 'failed', code: 'export_lost' })
	})

	test("past its own limit, not a deploy's, a job still running is stopped and has failed", async () => {
		const running = await inFlightRun([], Date.now() - RUN_DEADLINE_MS - 1)
		expect(await running.container.exportStatus(RUN_ID)).toEqual({ state: 'running' })

		const events: string[] = []
		const late = await inFlightRun(events, Date.now() - EXPORT_DEADLINE_MS - 1)
		expect(await late.container.exportStatus(RUN_ID)).toEqual({ state: 'failed', code: 'export_timed_out' })
		expect(events).toEqual(['fetch /export', 'storage.put runCancelled', 'container.destroy', 'storage.put exportStatus'])
	})
})
