import { uuidv7 } from '@fabrika/auth-core'
import type {
	ExecutionAccess,
	ExecutionArtifact,
	ExecutionAttempt,
	ExecutionHandle,
	ExecutionInput,
	ExecutionInventoryScope,
	ExecutionObservation,
	ExecutionProvider,
	ProviderEnvelope,
} from '@fabrika/provider-contract'
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { z } from 'zod'
import { PostgresDatabase } from '../../platform-node/src/sql-postgres'
import { BuilderExecutionRuntime } from './execution-coordinator'
import { BuilderError } from './model'
import { builderRestoreHasNoReplays, exportBuilderBackup, restoreBuilderBackup } from './persistence/backup'
import {
	CHECK_RECIPE,
	type ExecutionAttemptRecord,
	executionHandleSchema,
	executionIdentity,
	type QueueMessage,
	RECIPE_DIGEST,
	sha256,
} from './persistence/contracts'
import { SqlBuilderStore } from './persistence/repository'
import { MemoryBlobs, sqliteHarness } from './persistence/test-harness'

function gate() {
	let release = () => {}
	const promise = new Promise<void>((resolve) => {
		release = resolve
	})
	return { promise, release }
}

interface Resource {
	handle: ExecutionHandle
	attempt: ExecutionAttempt
	state: ExecutionObservation['state']
	admitted: boolean
	tombstone: boolean
	alive: boolean
	artifact: ExecutionArtifact | null
	inputDigest: string | null
}

class Backend implements ExecutionProvider {
	readonly id = 'test-execution'
	readonly resources = new Map<string, Resource>()
	readonly references = new Map<string, string>()
	readonly inputs: ExecutionInput[] = []
	readonly content = new TextEncoder().encode('export default { fetch: () => new Response("checked") }')
	dispatches = 0
	prepares = 0
	stopUnknown = false
	observationUnknown = false
	prepareResponseLost = false
	dispatchResponseLost = false
	failChecks = false
	corruptArtifact = false
	wrongArtifactProvider = false
	wrongHandleProvider = false
	wrongHandleVersion = false
	paused: ReturnType<typeof gate> | null = null
	readonly admitted = gate()
	beforeEffect: (() => Promise<void>) | null = null

	async prepare(input: { attempt: ExecutionAttempt; target: ProviderEnvelope }): Promise<ExecutionHandle> {
		this.prepares++
		let reference = this.references.get(input.attempt.attemptId)
		if (!reference) {
			reference = uuidv7()
			this.references.set(input.attempt.attemptId, reference)
			const handle = { provider: this.id, version: 1, payload: { reference } }
			this.resources.set(reference, {
				handle,
				attempt: input.attempt,
				state: 'prepared',
				admitted: false,
				tombstone: false,
				alive: false,
				artifact: null,
				inputDigest: null,
			})
		}
		if (this.prepareResponseLost) {
			this.prepareResponseLost = false
			throw new Error('Lost local preparation response')
		}
		return { provider: this.wrongHandleProvider ? 'different-provider' : this.id, version: this.wrongHandleVersion ? 2 : 1, payload: { reference } }
	}
	private resource(handle: ExecutionHandle): Resource {
		const parsed = executionHandleSchema.parse(handle)
		const resource = this.resources.get(parsed.payload.reference)
		if (parsed.provider !== this.id || !resource) throw new Error('Ownership mismatch')
		return resource
	}
	async dispatch(handle: ExecutionHandle, input: ExecutionInput, access: ExecutionAccess): Promise<void> {
		const resource = this.resource(handle)
		await access.assertCurrent()
		if (
			input.kind !== 'check' || resource.tombstone || resource.admitted
			|| [...this.resources.values()].some((other) =>
				other !== resource && other.attempt.projectId === resource.attempt.projectId && (other.admitted || other.alive)
			)
		) throw new Error('Admission denied')
		const digest = sha256(JSON.stringify(input))
		if (resource.inputDigest !== null && resource.inputDigest !== digest) throw new Error('Immutable input mismatch')
		resource.inputDigest = digest
		this.inputs.push(input)
		resource.admitted = true
		resource.state = 'pending'
		this.admitted.release()
		try {
			if (this.paused) await this.paused.promise
			if (this.beforeEffect) await this.beforeEffect()
			await access.assertCurrent()
			if (resource.tombstone) throw new Error('Closed admission')
			this.dispatches++
			resource.alive = true
			resource.state = this.failChecks ? 'failed' : 'succeeded'
			resource.artifact = this.failChecks ? null : {
				digest: sha256(this.content),
				revisionDigest: resource.attempt.revisionDigest,
				recipeDigest: input.recipeDigest,
				executionProvider: this.wrongArtifactProvider ? 'different-provider' : this.id,
				format: 'bun-server-js-v1',
				bytes: this.content.byteLength,
			}
		} finally {
			resource.admitted = false
			if (resource.tombstone) {
				resource.alive = false
				resource.state = 'stopped'
			}
		}
		if (this.dispatchResponseLost) throw new Error('Lost dispatch response')
	}
	async inspect(handle: ExecutionHandle): Promise<ExecutionObservation> {
		const resource = this.resource(handle)
		return { state: this.observationUnknown ? 'unknown' : resource.state, health: null, artifact: resource.artifact, failure: null }
	}
	async readArtifact(handle: ExecutionHandle): Promise<Uint8Array> {
		if (this.resource(handle).state !== 'succeeded') throw new Error('Artifact unavailable')
		return this.corruptArtifact ? new TextEncoder().encode('corrupt') : this.content
	}
	async renew(_handle: ExecutionHandle, access: ExecutionAccess): Promise<'not-required'> {
		await access.assertCurrent()
		return 'not-required'
	}
	async stop(handle: ExecutionHandle, access: ExecutionAccess): Promise<'confirmed' | 'unknown'> {
		await access.assertCurrent()
		const resource = this.resource(handle)
		resource.tombstone = true
		if (resource.admitted || this.stopUnknown) return 'unknown'
		resource.alive = false
		resource.state = 'stopped'
		return 'confirmed'
	}
	async forward(): Promise<Response> {
		throw new Error('Preview unavailable')
	}
	async inventory(scope: ExecutionInventoryScope) {
		const resources = [...this.resources.values()].filter((resource) => resource.attempt.installationId === scope.installationId)
		return {
			items: await Promise.all(
				resources.map(async (resource) => ({ handle: resource.handle, attempt: resource.attempt, observation: await this.inspect(resource.handle) })),
			),
			next: null,
		}
	}
}

const harnesses: ReturnType<typeof sqliteHarness>[] = []
afterEach(() => {
	for (const harness of harnesses.splice(0)) harness.sqlite.close()
})
const plan = { summary: 'Requests.', decisions: ['Persistent data.'], acceptance: ['Requests persist.'] }

async function fixture(store?: SqlBuilderStore) {
	let now = 1_800_000_000_000
	if (!store) {
		const harness = sqliteHarness({}, () => now)
		harnesses.push(harness)
		store = harness.store
	}
	const backend = new Backend()
	const blobs = new MemoryBlobs()
	const installationId = uuidv7()
	const target = { provider: backend.id, version: 1, payload: { operatorPresetReference: uuidv7() } }
	const options = { store, blobs, execution: backend, installationId, target, leaseMs: 3_000, maxOperationAgeMs: 30_000 }
	const runtime = new BuilderExecutionRuntime(options)
	const project = await store.createProject('Requests', 'Track requests.', plan, 'creator')
	const revision = await store.revision(project.currentRevision)
	const job = await runtime.check(revision, 'creator', 'check')
	return {
		store,
		backend,
		blobs,
		runtime,
		options,
		revision,
		job,
		advance: (ms = 3_001) => {
			now += ms
		},
	}
}

async function witness(store?: SqlBuilderStore) {
	const f = await fixture(store)
	const messages: QueueMessage[] = []
	await expect(f.store.dispatch({
		send: async (message) => {
			messages.push(message)
			throw new Error('Crash after send')
		},
	})).rejects.toThrow()
	await f.store.dispatch({
		send: async (message) => {
			messages.push(message)
		},
	})
	expect(messages).toEqual([{ operationId: f.job.id }, { operationId: f.job.id }])
	for (const message of messages) await f.runtime.execute(message)
	const completed = await f.store.job(f.job.id)
	expect(completed.status).toBe('passed')
	expect(f.backend.dispatches).toBe(1)
	if (!completed.artifact) throw new Error('Expected artifact')
	expect(await f.store.readArtifact(f.blobs, completed.artifact)).toEqual(f.backend.content)
	expect((await f.store.artifact(completed.artifact)).executionProvider).toBe(f.backend.id)
	expect((await f.store.executionAttempts(f.job.id)).every((attempt) => attempt.stopped)).toBe(true)
	expect(
		await f.store.dispatch({
			send: async () => {
				throw new Error('Terminal outbox must be absent')
			},
		}),
	).toBe(0)
	await new BuilderExecutionRuntime(f.options).execute({ operationId: f.job.id })
	expect(f.backend.dispatches).toBe(1)
	return f
}

async function competingHandleOwners(firstStore?: SqlBuilderStore, secondStore?: SqlBuilderStore) {
	const f = await fixture(firstStore)
	const otherStore = secondStore ?? f.store
	const project = await otherStore.createProject('Competing project', 'Another brief.', plan, 'creator')
	const revision = await otherStore.revision(project.currentRevision)
	const otherRuntime = new BuilderExecutionRuntime({ ...f.options, store: otherStore })
	const otherJob = await otherRuntime.check(revision, 'creator', 'competing-handle')
	const claims = await Promise.all([{ store: f.store, job: f.job }, { store: otherStore, job: otherJob }].map(async ({ store, job }) => {
		const holder = uuidv7()
		await store.db.prepare('INSERT INTO builder_deploy_locks VALUES (?, ?, ?)').bind(`${job.projectId}:check`, holder, store.now() + 30_000).run()
		const claim = await store.claimExecution({
			operationId: job.id,
			holder,
			ttlMs: 30_000,
			installationId: f.options.installationId,
			target: f.options.target,
		})
		if (!claim) throw new Error('Expected independent project claim')
		return { store, claim }
	}))
	const first = claims[0]
	if (!first) throw new Error('Expected first claim')
	const handle = await f.backend.prepare({ attempt: executionIdentity(first.claim.attempt), target: f.options.target })
	f.backend.prepare = async () => handle
	return { f, claims, handle, inspect: spyOn(f.backend, 'inspect'), stop: spyOn(f.backend, 'stop') }
}

async function verifyHandleCollision(
	input: Awaited<ReturnType<typeof competingHandleOwners>>,
	outcomes: PromiseSettledResult<ExecutionAttemptRecord>[],
) {
	expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1)
	expect(outcomes.filter((outcome) => outcome.status === 'rejected')).toHaveLength(1)
	for (const outcome of outcomes) {
		if (outcome.status !== 'rejected') continue
		const error: unknown = outcome.reason
		expect(error).toBeInstanceOf(BuilderError)
		if (!(error instanceof BuilderError)) throw new Error('Expected bounded persistence error')
		expect(error.message).toBe('Execution handle persistence rejected')
		expect(error.status).toBe(409)
	}
	const winner = outcomes.find((outcome) => outcome.status === 'fulfilled')
	if (winner?.status !== 'fulfilled') throw new Error('Expected one handle owner')
	const loser = input.claims.find(({ claim }) => claim.attempt.attemptId !== winner.value.attemptId)
	if (!loser) throw new Error('Expected rejected handle owner')
	const records = (await Promise.all(input.claims.map(({ store, claim }) => store.executionAttempts(claim.operationId)))).flat()
	expect(records.filter((attempt) => attempt.handle !== null)).toHaveLength(1)
	expect(records.find((attempt) => attempt.attemptId === loser.claim.attempt.attemptId)?.handle).toBeNull()
	expect(records.every((attempt) => !attempt.stopped)).toBe(true)
	expect(input.inspect).not.toHaveBeenCalled()
	expect(input.stop).not.toHaveBeenCalled()
	return loser
}

test('functional acceptance → duplicate outbox → execution → verified artifact → durable poll', async () => {
	const f = await witness()
	expect((await f.runtime.check(f.revision, 'creator', 'check')).id).toBe(f.job.id)
	const resource = [...f.backend.resources.values()][0]
	const input = f.backend.inputs[0]
	if (input?.kind !== 'check') throw new Error('Expected complete check input')
	expect(input.files).toEqual(f.revision.files)
	expect(JSON.stringify(input.recipe)).toBe(JSON.stringify(CHECK_RECIPE))
	expect(input.recipeDigest).toBe(RECIPE_DIGEST)
	expect(resource?.inputDigest).toBe(sha256(JSON.stringify(input)))
})

test('full revision validation precedes acceptance; preview and staging refuse without accepting', async () => {
	const f = await fixture()
	await expect(f.runtime.check({ ...f.revision, plan: { ...plan, summary: 'Changed' } }, 'creator', 'invalid')).rejects.toThrow(
		'Revision digest mismatch',
	)
	for (const kind of ['preview', 'staging']) {
		if (kind !== 'preview' && kind !== 'staging') throw new Error('Unexpected kind')
		try {
			await f.runtime.start(f.revision.projectId, f.revision.id, kind, 'creator', kind)
			throw new Error('Expected unavailable')
		} catch (error) {
			expect(error).toBeInstanceOf(BuilderError)
			if (error instanceof BuilderError) expect(error.status).toBe(503)
		}
	}
	expect((await f.store.operations(f.revision.projectId)).items).toHaveLength(1)
})

test('lost prepare response recovers the identical metadata identity before any new dispatch', async () => {
	const f = await fixture()
	f.backend.prepareResponseLost = true
	await expect(f.runtime.execute({ operationId: f.job.id })).rejects.toThrow('durable recovery')
	const first = (await f.store.executionAttempts(f.job.id))[0]
	expect(first?.handle).toBeNull()
	expect(f.backend.resources.size).toBe(1)
	f.advance()
	await new BuilderExecutionRuntime(f.options).reconcile()
	expect((await f.store.job(f.job.id)).status).toBe('passed')
	expect(f.backend.resources.size).toBe(2)
	expect(f.backend.dispatches).toBe(1)
	expect(f.backend.prepares).toBe(3)
})

test('crash after persisted handle but before dispatch stops the prior preparation', async () => {
	const f = await fixture()
	const original = f.store.persistExecutionHandle.bind(f.store)
	let crash = true
	f.store.persistExecutionHandle = async (...input) => {
		const result = await original(...input)
		if (crash) {
			crash = false
			throw new Error('Crash after durable handle')
		}
		return result
	}
	await expect(f.runtime.execute({ operationId: f.job.id })).rejects.toThrow()
	expect((await f.store.executionAttempts(f.job.id))[0]?.handle).not.toBeNull()
	expect(f.backend.dispatches).toBe(0)
	f.advance()
	await new BuilderExecutionRuntime(f.options).execute({ operationId: f.job.id })
	expect((await f.store.job(f.job.id)).status).toBe('passed')
	expect(f.backend.dispatches).toBe(1)
})

test('lost dispatch response with known completion reads the artifact without rerunning', async () => {
	const f = await fixture()
	f.backend.dispatchResponseLost = true
	await f.runtime.execute({ operationId: f.job.id })
	expect((await f.store.job(f.job.id)).status).toBe('passed')
	expect(f.backend.dispatches).toBe(1)
})

test('restart after dispatch reuses a known completed check', async () => {
	const f = await fixture()
	const inspect = f.backend.inspect.bind(f.backend)
	let crash = true
	f.backend.inspect = async (...input) => {
		if (crash) {
			crash = false
			throw new Error('Crash after dispatch')
		}
		return inspect(...input)
	}
	await expect(f.runtime.execute({ operationId: f.job.id })).rejects.toThrow()
	f.advance()
	await new BuilderExecutionRuntime(f.options).execute({ operationId: f.job.id })
	expect((await f.store.job(f.job.id)).status).toBe('passed')
	expect(f.backend.dispatches).toBe(1)
})

test('unknown observation survives elapsed age, exhausted claim budget, and restart without dispatch', async () => {
	const f = await fixture()
	f.backend.observationUnknown = true
	await expect(f.runtime.execute({ operationId: f.job.id })).rejects.toThrow()
	for (let i = 0; i < 4; i++) {
		f.advance(100_000)
		await expect(new BuilderExecutionRuntime(f.options).execute({ operationId: f.job.id })).rejects.toThrow()
	}
	expect((await f.store.job(f.job.id)).status).toBe('running')
	expect(f.backend.resources.size).toBe(1)
	expect(f.backend.dispatches).toBe(1)
	expect(await f.store.dispatch({ send: async () => {} })).toBe(1)
})

test('unknown stop preserves captured bytes and blocks passed until cleanup is confirmed', async () => {
	const f = await fixture()
	f.backend.stopUnknown = true
	await expect(f.runtime.execute({ operationId: f.job.id })).rejects.toThrow()
	expect((await f.store.job(f.job.id)).status).toBe('running')
	expect(f.blobs.values.size).toBe(0)
	f.advance()
	f.backend.stopUnknown = false
	await new BuilderExecutionRuntime(f.options).execute({ operationId: f.job.id })
	expect((await f.store.job(f.job.id)).status).toBe('passed')
	expect(f.backend.dispatches).toBe(1)
})

test('crash after confirmed stop and before blob upload recovers the durable captured artifact', async () => {
	const f = await fixture()
	const put = f.blobs.put.bind(f.blobs)
	let crash = true
	f.blobs.put = async (...input) => {
		if (crash) {
			crash = false
			throw new Error('Crash before upload')
		}
		return put(...input)
	}
	await expect(f.runtime.execute({ operationId: f.job.id })).rejects.toThrow()
	expect((await f.store.executionAttempts(f.job.id))[0]?.stopped).toBe(true)
	f.advance()
	await new BuilderExecutionRuntime(f.options).execute({ operationId: f.job.id })
	expect((await f.store.job(f.job.id)).status).toBe('passed')
	expect(f.backend.dispatches).toBe(1)
})

test('crash after artifact reservation keeps the same binding and object key on restart', async () => {
	const f = await fixture()
	const reserve = f.store.reserveExecutionArtifact.bind(f.store)
	let crash = true
	f.store.reserveExecutionArtifact = async (...input) => {
		const artifact = await reserve(...input)
		if (crash) {
			crash = false
			throw new Error('Crash after reservation')
		}
		return artifact
	}
	await expect(f.runtime.execute({ operationId: f.job.id })).rejects.toThrow()
	const before = (await f.store.inventory()).items[0]
	if (!before) throw new Error('Expected reserved artifact')
	f.advance()
	await new BuilderExecutionRuntime(f.options).execute({ operationId: f.job.id })
	expect((await f.store.inventory()).items).toEqual([before])
	expect((await f.store.job(f.job.id)).artifact).toBe(before?.id ?? null)
	expect(f.backend.dispatches).toBe(1)
})

test('lost artifact-upload response keeps the immutable key and verifies it on restart', async () => {
	const f = await fixture()
	const put = f.blobs.put.bind(f.blobs)
	let crash = true
	f.blobs.put = async (...input) => {
		await put(...input)
		if (crash) {
			crash = false
			throw new Error('Lost upload response')
		}
	}
	await expect(f.runtime.execute({ operationId: f.job.id })).rejects.toThrow()
	const keys = [...f.blobs.values.keys()]
	f.advance()
	await new BuilderExecutionRuntime(f.options).execute({ operationId: f.job.id })
	expect([...f.blobs.values.keys()]).toEqual(keys)
	expect((await f.store.job(f.job.id)).status).toBe('passed')
	expect(f.backend.dispatches).toBe(1)
})

test('paused admitted sender blocks cancellation across two instances and can never mutate after tombstone', async () => {
	const f = await fixture()
	f.backend.paused = gate()
	const first = f.runtime.execute({ operationId: f.job.id }).then(() => 'completed', () => 'deferred')
	await f.backend.admitted.promise
	await expect(new BuilderExecutionRuntime(f.options).execute({ operationId: f.job.id })).rejects.toThrow()
	await f.runtime.cancel(f.job.id)
	f.advance()
	await expect(new BuilderExecutionRuntime(f.options).execute({ operationId: f.job.id })).rejects.toThrow()
	expect((await f.store.job(f.job.id)).status).toBe('running')
	expect(f.backend.resources.size).toBe(1)
	f.backend.paused.release()
	expect(await first).toBe('deferred')
	expect(f.backend.dispatches).toBe(0)
	f.advance()
	await new BuilderExecutionRuntime(f.options).execute({ operationId: f.job.id })
	expect((await f.store.job(f.job.id)).status).toBe('cancelled')
	expect((await f.store.executionAttempts(f.job.id)).every((attempt) => attempt.stopped)).toBe(true)
})

test('cancelled queued work has no external dispatch; known failed checks finish only after confirmed stop', async () => {
	const f = await fixture()
	await f.runtime.cancel(f.job.id)
	await f.runtime.execute({ operationId: f.job.id })
	expect((await f.store.job(f.job.id)).status).toBe('cancelled')
	expect(f.backend.dispatches).toBe(0)
	const failed = await fixture()
	failed.backend.failChecks = true
	failed.backend.stopUnknown = true
	await expect(failed.runtime.execute({ operationId: failed.job.id })).rejects.toThrow()
	expect((await failed.store.job(failed.job.id)).status).toBe('running')
	failed.advance()
	failed.backend.stopUnknown = false
	await failed.runtime.execute({ operationId: failed.job.id })
	expect((await failed.store.job(failed.job.id)).status).toBe('failed')
	expect(failed.backend.dispatches).toBe(1)
})

test('provider artifact mismatch or corrupted provider bytes cannot produce a passed job', async () => {
	for (const corruption of ['provider', 'bytes']) {
		const f = await fixture()
		f.backend.wrongArtifactProvider = corruption === 'provider'
		f.backend.corruptArtifact = corruption === 'bytes'
		await expect(f.runtime.execute({ operationId: f.job.id })).rejects.toThrow()
		expect((await f.store.job(f.job.id)).status).toBe('running')
		expect(f.blobs.values.size).toBe(0)
	}
})

test('corrupt uploaded object stays immutable and cannot pass verification on restart', async () => {
	const f = await fixture()
	const put = f.blobs.put.bind(f.blobs)
	f.blobs.put = async (key, _value) => put(key, 'corrupt')
	await expect(f.runtime.execute({ operationId: f.job.id })).rejects.toThrow()
	const keys = [...f.blobs.values.keys()]
	f.advance()
	await expect(new BuilderExecutionRuntime(f.options).execute({ operationId: f.job.id })).rejects.toThrow()
	expect((await f.store.job(f.job.id)).status).toBe('running')
	expect([...f.blobs.values.keys()]).toEqual(keys)
	expect(f.backend.dispatches).toBe(1)
})

test('wrong provider/version handles refuse persistence and external dispatch', async () => {
	for (const mismatch of ['provider', 'version']) {
		const f = await fixture()
		f.backend.wrongHandleProvider = mismatch === 'provider'
		f.backend.wrongHandleVersion = mismatch === 'version'
		await expect(f.runtime.execute({ operationId: f.job.id })).rejects.toThrow()
		expect(f.backend.dispatches).toBe(0)
		expect((await f.store.executionAttempts(f.job.id))[0]?.handle).toBeNull()
	}
})

test('a data-only revision requires its own check and artifact binding', async () => {
	const f = await witness()
	const definition = {
		formatVersion: 1,
		schemaRevisionId: uuidv7(),
		kernelVersion: 1,
		entities: [],
		relations: [],
		actions: [],
		workflows: [],
	} satisfies import('@fabrika/data-contract').DataDefinition
	const modeled = await f.store.applyChanges(f.revision.projectId, f.revision.id, [], plan, 'creator', definition)
	expect(modeled.files).toEqual(f.revision.files)
	expect(modeled.digest).not.toBe(f.revision.digest)
	await expect(f.store.checkedJob(modeled.projectId, modeled.id)).rejects.toThrow('exact revision')
	const job = await f.runtime.check(modeled, 'creator', 'model-check')
	await f.runtime.execute({ operationId: job.id })
	const checked = await f.store.checkedJob(modeled.projectId, modeled.id)
	if (!checked.artifact) throw new Error('Expected checked model artifact')
	expect((await f.store.artifact(checked.artifact)).revisionDigest).toBe(modeled.digest)
	const next = await f.store.applyChanges(modeled.projectId, modeled.id, [], plan, 'creator', { ...definition, schemaRevisionId: uuidv7() })
	expect(next.files).toEqual(modeled.files)
	expect(next.digest).not.toBe(modeled.digest)
	await expect(f.store.checkedJob(next.projectId, next.id)).rejects.toThrow('exact revision')
	expect((await f.store.checkedJob(modeled.projectId, modeled.id)).id).toBe(job.id)
})

test('a handle already owned by another durable attempt cannot be rebound', async () => {
	const f = await witness()
	const previous = (await f.store.executionAttempts(f.job.id))[0]
	if (!previous?.handle) throw new Error('Expected prior handle')
	const stolen = previous.handle
	f.backend.prepare = async () => stolen
	const project = await f.store.createProject('Another project', 'Another brief.', plan, 'creator')
	const revision = await f.store.revision(project.currentRevision)
	const job = await f.runtime.check(revision, 'creator', 'stolen-handle')
	await expect(f.runtime.execute({ operationId: job.id })).rejects.toThrow()
	expect((await f.store.executionAttempts(job.id))[0]?.handle).toBeNull()
	expect(f.backend.dispatches).toBe(1)
})

test('SQLite gives a concurrent shared handle one owner and enforces the index beyond the application guard', async () => {
	const input = await competingHandleOwners()
	const outcomes = await Promise.allSettled(input.claims.map(({ store, claim }, index) =>
		store.persistExecutionHandle(
			claim,
			claim.attempt,
			index === 0 ? input.handle : { payload: input.handle.payload, version: input.handle.version, provider: input.handle.provider },
		)
	))
	const loser = await verifyHandleCollision(input, outcomes)
	await expect(
		loser.store.db.prepare('UPDATE builder_execution_attempts SET handle = ? WHERE attempt_id = ?')
			.bind(JSON.stringify(executionHandleSchema.parse(input.handle)), loser.claim.attempt.attemptId).run(),
	).rejects.toThrow()
	input.f.advance(30_001)
	const runtime = new BuilderExecutionRuntime({ ...input.f.options, store: loser.store })
	await runtime.cancel(loser.claim.operationId)
	await expect(runtime.execute({ operationId: loser.claim.operationId })).rejects.toThrow('durable recovery')
	expect(input.inspect).not.toHaveBeenCalled()
	expect(input.stop).not.toHaveBeenCalled()
	expect(input.f.backend.dispatches).toBe(0)
})

test('a known failed result survives a crash after cleanup without rerunning', async () => {
	const f = await fixture()
	f.backend.failChecks = true
	const finish = f.store.finish.bind(f.store)
	let crash = true
	f.store.finish = async (...input) => {
		if (crash) {
			crash = false
			throw new Error('Crash before terminal failure')
		}
		return finish(...input)
	}
	await expect(f.runtime.execute({ operationId: f.job.id })).rejects.toThrow()
	const attempt = (await f.store.executionAttempts(f.job.id))[0]
	expect(attempt?.stopped).toBe(true)
	expect(attempt?.checkFailed).toBe(true)
	f.advance()
	await new BuilderExecutionRuntime(f.options).execute({ operationId: f.job.id })
	expect((await f.store.job(f.job.id)).status).toBe('failed')
	expect(f.backend.dispatches).toBe(1)
})

test('live dispatch is aborted on cancellation and cleanup receives a fresh non-cancelled signal', async () => {
	const f = await fixture()
	const dispatched = gate()
	const dispatch = f.backend.dispatch.bind(f.backend)
	let aborted = false
	f.backend.dispatch = async (...input) => {
		await dispatch(...input)
		dispatched.release()
		await new Promise<void>((resolve) => {
			input[2].signal.addEventListener('abort', () => {
				aborted = true
				resolve()
			}, { once: true })
		})
	}
	const stop = f.backend.stop.bind(f.backend)
	f.backend.stop = async (handle, access) => {
		expect(access.signal.aborted).toBe(false)
		return stop(handle, access)
	}
	const running = f.runtime.execute({ operationId: f.job.id })
	await dispatched.promise
	await f.runtime.cancel(f.job.id)
	await running
	expect(aborted).toBe(true)
	expect((await f.store.job(f.job.id)).status).toBe('cancelled')
})

test('a stale claim cannot persist a handle or stop marker after a newer claim', async () => {
	const f = await fixture()
	const holder = uuidv7()
	await f.store.db.prepare('INSERT INTO builder_deploy_locks VALUES (?, ?, ?)').bind(`${f.revision.projectId}:check`, holder, 1_800_000_003_000).run()
	const first = await f.store.claimExecution({
		operationId: f.job.id,
		holder,
		ttlMs: 3_000,
		installationId: f.options.installationId,
		target: f.options.target,
	})
	if (!first) throw new Error('Expected first claim')
	const handle = await f.backend.prepare({ attempt: first.attempt, target: first.attempt.target })
	f.advance()
	const second = await f.store.claimExecution({
		operationId: f.job.id,
		holder: uuidv7(),
		ttlMs: 3_000,
		installationId: f.options.installationId,
		target: f.options.target,
	})
	if (!second) throw new Error('Expected newer claim')
	await expect(f.store.persistExecutionHandle(first, first.attempt, handle)).rejects.toThrow()
	await expect(f.store.markExecutionStopped(first, first.attempt)).rejects.toThrow()
	expect((await f.store.executionAttempts(f.job.id))[0]?.stopped).toBe(false)
})

test('installation mismatch, active legacy rows, and unknown inventory all fail closed', async () => {
	const f = await fixture()
	f.backend.prepareResponseLost = true
	await expect(f.runtime.execute({ operationId: f.job.id })).rejects.toThrow()
	f.advance()
	await expect(new BuilderExecutionRuntime({ ...f.options, installationId: uuidv7() }).execute({ operationId: f.job.id })).rejects.toThrow()
	expect(f.backend.dispatches).toBe(0)
	const legacy = await fixture()
	await legacy.store.claim(legacy.job.id, uuidv7(), 1_000)
	legacy.advance()
	await expect(legacy.runtime.execute({ operationId: legacy.job.id })).rejects.toThrow()
	expect(legacy.backend.prepares).toBe(0)
	const foreignAttempt = {
		installationId: f.options.installationId,
		operationId: uuidv7(),
		attemptId: uuidv7(),
		projectId: uuidv7(),
		revisionId: uuidv7(),
		revisionDigest: sha256('revision'),
		holder: uuidv7(),
		fence: 1,
	}
	await f.backend.prepare({ attempt: foreignAttempt, target: f.options.target })
	await expect(f.runtime.reconcile()).rejects.toThrow('operator recovery')
	expect([...f.backend.resources.values()].every((resource) => !resource.tombstone)).toBe(true)
})

test('unknown prior operation in the same project blocks new check dispatch', async () => {
	const f = await fixture()
	f.backend.observationUnknown = true
	await expect(f.runtime.execute({ operationId: f.job.id })).rejects.toThrow()
	f.advance()
	const other = await f.runtime.check(f.revision, 'creator', 'another-check')
	await expect(f.runtime.execute({ operationId: other.id })).rejects.toThrow()
	expect(f.backend.resources.size).toBe(1)
	expect(f.backend.dispatches).toBe(1)
	f.backend.observationUnknown = false
	f.advance()
	await f.runtime.execute({ operationId: f.job.id })
	expect((await f.store.job(f.job.id)).status).toBe('passed')
	await f.runtime.execute({ operationId: other.id })
	expect((await f.store.job(other.id)).status).toBe('passed')
	expect(f.backend.dispatches).toBe(2)
})

test('a legacy artifact reservation cannot silently acquire an execution-provider binding', async () => {
	const f = await fixture()
	const claim = await f.store.claim(f.job.id, uuidv7(), 1_000)
	if (!claim) throw new Error('Expected legacy claim')
	const old = await f.store.reserveArtifact(claim, f.backend.content)
	await f.store.markStopped(claim)
	f.advance()
	await expect(f.runtime.execute({ operationId: f.job.id })).rejects.toThrow()
	expect(await f.store.artifact(old.id)).toEqual(old)
	expect((await f.store.artifact(old.id)).executionProvider).toBeUndefined()
	expect(f.blobs.values.size).toBe(0)
	expect((await f.store.job(f.job.id)).status).toBe('running')
})

test('claim and logical attempt roll back together when the insert fails', async () => {
	const f = await fixture()
	await f.store.db.prepare(
		"CREATE TRIGGER reject_execution_insert BEFORE INSERT ON builder_execution_attempts BEGIN SELECT RAISE(ABORT, 'crash'); END",
	).run()
	await expect(f.runtime.execute({ operationId: f.job.id })).rejects.toThrow()
	expect((await f.store.operation(f.job.id)).fence).toBe(0)
	expect(await f.store.executionAttempts(f.job.id)).toHaveLength(0)
	expect(f.backend.prepares).toBe(0)
})

test('generic backup contains logical metadata only and restore has no execution custody or replays', async () => {
	const f = await witness()
	const backup = await exportBuilderBackup(f.store, f.blobs, 'sqlite')
	const serialized = JSON.stringify(backup)
	for (const attempt of await f.store.executionAttempts(f.job.id)) {
		expect(serialized).not.toContain(attempt.attemptId)
		if (attempt.handle) expect(serialized).not.toContain(attempt.handle.payload.reference)
	}
	const restored = sqliteHarness()
	harnesses.push(restored)
	const blobs = new MemoryBlobs()
	await restoreBuilderBackup(restored.store, blobs, backup)
	expect(await builderRestoreHasNoReplays(restored.db)).toBe(true)
	expect(await restored.store.executionAttempts()).toEqual([])
	expect((await restored.store.job(f.job.id)).status).toBe('passed')
	await expect(restoreBuilderBackup(f.store, new MemoryBlobs(), backup)).rejects.toThrow('execution custody')
	const active = await fixture()
	active.backend.observationUnknown = true
	await expect(active.runtime.execute({ operationId: active.job.id })).rejects.toThrow()
	const activeBackup = await exportBuilderBackup(active.store, active.blobs, 'sqlite')
	expect(activeBackup.operations[0]?.operation.status).toBe('failed')
	expect(await builderRestoreHasNoReplays(active.store.db)).toBe(false)
})

test('generic artifact retention releases captured content without forgetting execution custody', async () => {
	const f = await witness()
	const job = await f.store.job(f.job.id)
	if (!job.artifact) throw new Error('Expected artifact')
	const attempts = await f.store.executionAttempts(job.id)
	expect(await f.store.retireArtifact(f.blobs, job.artifact, '2099-01-01T00:00:00.000Z')).toBe(true)
	const retained = await f.store.executionAttempts(job.id)
	expect(retained.map((attempt) => attempt.handle)).toEqual(attempts.map((attempt) => attempt.handle))
	expect(retained.every((attempt) => attempt.stopped && attempt.artifactId === null && attempt.artifactContent === null)).toBe(true)
	expect((await f.store.job(job.id)).status).toBe('failed')
	await f.runtime.reconcile()
	expect(f.backend.dispatches).toBe(1)
})

const { FABRIKA_TEST_POSTGRES_URL: postgresUrl } = process.env
if (!postgresUrl) console.info('Generic CHECK Postgres witness skipped: set FABRIKA_TEST_POSTGRES_URL.')
describe.skipIf(!postgresUrl)('generic durable CHECK on isolated real Postgres', () => {
	test('two project connections passing the guards cannot persist the same handle', async () => {
		if (!postgresUrl) throw new Error('Postgres URL missing')
		const schema = `builder_handle_race_${uuidv7().replaceAll('-', '')}`
		const firstName = `${schema}_first`
		const secondName = `${schema}_second`
		const admin = PostgresDatabase.connect(postgresUrl, { max: 1 })
		await admin.prepare(`CREATE SCHEMA ${schema}`).run()
		const firstDb = PostgresDatabase.connect(postgresUrl, { connection: { search_path: schema, application_name: firstName }, max: 1 })
		const secondDb = PostgresDatabase.connect(postgresUrl, { connection: { search_path: schema, application_name: secondName }, max: 1 })
		let pending: Promise<PromiseSettledResult<ExecutionAttemptRecord>[]> | null = null
		let locked = false
		try {
			for (const file of ['0001_builder.sql', '0002_execution_handles.sql']) {
				await firstDb.prepare(readFileSync(`${import.meta.dir}/persistence/migrations/${file}`, 'utf8')).run()
			}
			let now = Date.now()
			const input = await competingHandleOwners(new SqlBuilderStore(firstDb, {}, () => now), new SqlBuilderStore(secondDb, {}, () => now))
			await firstDb.prepare(`
				CREATE FUNCTION ${schema}.pause_handle_write() RETURNS TRIGGER LANGUAGE plpgsql AS $$
				BEGIN
					PERFORM pg_advisory_xact_lock(hashtext(TG_TABLE_SCHEMA), 1);
					RETURN NEW;
				END;
				$$;
				CREATE TRIGGER pause_handle_write BEFORE UPDATE OF handle ON builder_execution_attempts
				FOR EACH ROW EXECUTE FUNCTION ${schema}.pause_handle_write()
			`).run()
			// Both transactions must pass NOT EXISTS before either handle write can finish.
			await admin.prepare('SELECT pg_advisory_lock(hashtext(?), 1)').bind(schema).run()
			locked = true
			pending = Promise.allSettled(input.claims.map(({ store, claim }, index) =>
				store.persistExecutionHandle(
					claim,
					claim.attempt,
					index === 0 ? input.handle : { payload: input.handle.payload, version: input.handle.version, provider: input.handle.provider },
				)
			))
			const deadline = Date.now() + 10_000
			for (;;) {
				const row = z.object({ count: z.number().int() }).parse(
					await admin.prepare(
						`SELECT CAST(COUNT(*) AS INTEGER) AS count FROM pg_stat_activity
					WHERE application_name IN (?, ?) AND wait_event_type = 'Lock' AND query LIKE '%UPDATE builder_execution_attempts SET handle%'`,
					).bind(firstName, secondName).first(),
				)
				if (row.count === 2) break
				if (Date.now() >= deadline) throw new Error('Both handle writes did not reach the concurrency barrier')
				await sleep(10)
			}
			await admin.prepare('SELECT pg_advisory_unlock(hashtext(?), 1)').bind(schema).run()
			locked = false
			const loser = await verifyHandleCollision(input, await pending)
			now += 30_001
			const runtime = new BuilderExecutionRuntime({ ...input.f.options, store: loser.store })
			await runtime.cancel(loser.claim.operationId)
			await expect(runtime.execute({ operationId: loser.claim.operationId })).rejects.toThrow('durable recovery')
			expect(input.inspect).not.toHaveBeenCalled()
			expect(input.stop).not.toHaveBeenCalled()
			expect(input.f.backend.dispatches).toBe(0)
		} finally {
			if (locked) await admin.prepare('SELECT pg_advisory_unlock(hashtext(?), 1)').bind(schema).run()
			if (pending) await pending
			await firstDb.close()
			await secondDb.close()
			await admin.prepare(`DROP SCHEMA ${schema} CASCADE`).run()
			await admin.close()
		}
	}, 30_000)
	test('accept/outbox/execute/artifact/poll and concurrent atomic claims', async () => {
		if (!postgresUrl) throw new Error('Postgres URL missing')
		const schema = `builder_execution_${uuidv7().replaceAll('-', '')}`
		const admin = PostgresDatabase.connect(postgresUrl)
		await admin.prepare(`CREATE SCHEMA ${schema}`).run()
		const db = PostgresDatabase.connect(postgresUrl, { connection: { search_path: schema }, max: 4 })
		try {
			for (const file of ['0001_builder.sql', '0002_execution_handles.sql']) {
				await db.prepare(readFileSync(`${import.meta.dir}/persistence/migrations/${file}`, 'utf8')).run()
			}
			const store = new SqlBuilderStore(db)
			const f = await witness(store)
			const job = await f.runtime.check(f.revision, 'creator', 'atomic-claims')
			const holder = uuidv7()
			const claims = await Promise.all(
				[1, 2].map(() =>
					store.claimExecution({ operationId: job.id, holder, ttlMs: 30_000, installationId: f.options.installationId, target: f.options.target })
				),
			)
			expect(claims.filter(Boolean)).toHaveLength(1)
			expect(await store.executionAttempts(job.id)).toHaveLength(1)
			const row = z.object({ fence: z.number() }).parse(await db.prepare('SELECT fence FROM builder_operations WHERE id = ?').bind(job.id).first())
			expect(row.fence).toBe(1)
		} finally {
			await db.close()
			await admin.prepare(`DROP SCHEMA ${schema} CASCADE`).run()
			await admin.close()
		}
	}, 30_000)
})
