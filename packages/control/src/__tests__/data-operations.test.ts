// Control drives a data operation on an environment's object (ADR-0069 §3) against a fake ops endpoint that keeps a
// published state the way the object does, with the real SQL lease on SQLite always and on Postgres when
// FABRIKA_TEST_POSTGRES_URL is set.

import type { AuthContext } from '@fabrika/auth'
import {
	type OpsContentView,
	type OpsInspectRequest,
	type OpsMaintenance,
	type OpsMigrationRecord,
	type OpsPublishedState,
	type OpsStateAck,
	type OpsStateRequest,
	opsTransitionRefused,
} from '@fabrika/auth-core'
import { type SqlDatabase, SqlDeployLocks, uuidv7 } from '@fabrika/platform'
import { ProviderInvocationAbort } from '@fabrika/provider-contract'
import { afterEach, describe, expect, test } from 'bun:test'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import { OPERATOR_DATABASE } from '../api/data-operation-result'
import {
	advanceDataOperation,
	type DataOperationDeps,
	httpOpsTransport,
	type OpsAnswer,
	type OpsDataAnswer,
	type OpsFencedAnswer,
	type OpsInspection,
	type OpsTarget,
	type OpsTransport,
	recordedMaintenance,
	startMaintenance,
	startRecovery,
} from '../data-operations'
import { type ControlRepositories, createControlRepositories } from '../db'
import { acquireLease, LEASE_TTL_MS, runLeaseKey } from '../lease'
import type { OpsKey } from '../ops-key'
import { DATA_OPERATION_WAIT_S, executeDeploy, executeDeployUnderLease, type RunDeps } from '../run-lifecycle'
import { VaultSecretResolver } from '../secret-resolver'
import type { ControlRpcDeps } from '../services'
import { createHarness } from './helpers/harness'
import { authWithActions, authWithPermissions } from './helpers/iam'
import { ManualClock } from './helpers/lease'
import { createPostgres, hasPostgres, skipReason } from './helpers/postgres'
import { fakeControlProvider, providerEnvironment } from './helpers/provider'
import { rpcRequest, rpcResult } from './helpers/rpc'

if (!hasPostgres) console.warn(`data-operations.test.ts Postgres half ${skipReason}`)

const APP = 'crm'
const ENV = 'prod'
const TARGET: OpsTarget = { appId: APP, env: ENV }
const KEY = runLeaseKey(APP, ENV)

/**
 * What the fake object does with one transition: answer it, apply it and lose the answer, never receive it, or answer
 * the 501 of a release that does not serve it.
 */
type Behaviour = 'answer' | 'lose' | 'down' | 'not_served'

type Sent =
	| { readonly op: 'inspect'; readonly content: boolean }
	| { readonly op: 'state'; readonly generation: number; readonly mode: OpsStateRequest['mode'] }

/** The object as Control sees it: a published state judged by the wire's own rule, and every request it was sent. */
class FakeObject implements OpsTransport {
	published: OpsPublishedState | null = null
	readonly sent: Sent[] = []
	behaviour: (request: OpsStateRequest) => Behaviour | Promise<Behaviour> = () => 'answer'
	reachable = true

	inspect(_target: OpsTarget, request: OpsInspectRequest): Promise<OpsAnswer<OpsInspection>> {
		this.sent.push({ op: 'inspect', content: request.content })
		if (!this.reachable) return Promise.resolve({ kind: 'unavailable', reason: 'unreachable' })
		const maintenance: OpsMaintenance = this.published === null
			? { mode: 'open', generation: null, published: false }
			: { ...this.published, published: true }
		const value: OpsInspection = request.content
			? { content: true, view: contentView(maintenance) }
			: { content: false, view: { ...contentView(maintenance), bootFailure: { at: BOOT_FAILED_AT } } }
		return Promise.resolve({ kind: 'ok', value })
	}

	async state(_target: OpsTarget, request: OpsStateRequest): Promise<OpsFencedAnswer<OpsStateAck>> {
		this.sent.push({ op: 'state', generation: request.generation, mode: request.mode })
		const behaviour = await this.behaviour(request)
		if (!this.reachable || behaviour === 'down') return { kind: 'unavailable', reason: 'unreachable' }
		if (behaviour === 'not_served') return { kind: 'unavailable', reason: 'not_served' }
		if (opsTransitionRefused(this.published, request)) return { kind: 'stale', published: this.published }
		this.published = { generation: request.generation, mode: request.mode }
		if (behaviour === 'lose') return { kind: 'unavailable', reason: 'unreachable' }
		return { kind: 'ok', value: { generation: request.generation, mode: request.mode, stillRunning: 0 } }
	}

	migrate(): Promise<OpsFencedAnswer<never>> {
		return Promise.resolve({ kind: 'unavailable', reason: 'invalid_answer' })
	}

	export(): Promise<OpsDataAnswer<never>> {
		return Promise.resolve({ kind: 'unavailable', reason: 'invalid_answer' })
	}

	import(): Promise<OpsDataAnswer<never>> {
		return Promise.resolve({ kind: 'unavailable', reason: 'invalid_answer' })
	}

	restore(): Promise<OpsDataAnswer<never>> {
		return Promise.resolve({ kind: 'unavailable', reason: 'invalid_answer' })
	}

	erase(): Promise<OpsDataAnswer<never>> {
		return Promise.resolve({ kind: 'unavailable', reason: 'invalid_answer' })
	}

	transitions(): { generation: number; mode: string }[] {
		return this.sent.flatMap((sent) => sent.op === 'state' ? [{ generation: sent.generation, mode: sent.mode }] : [])
	}
}

const BOOT_FAILED_AT = '2026-10-24T10:00:00.000Z'

function contentView(maintenance: OpsMaintenance): OpsContentView {
	return {
		release: '0.9.0',
		maintenance,
		database: { sizeBytes: 4096, tables: [{ name: 'notes', rows: 3 }] },
		migrations: [],
		scheduler: { alarm: null },
		jobs: [],
		files: [],
		webhooks: [],
		bootFailure: { at: BOOT_FAILED_AT, message: 'tenant 7 broke the boot', stack: 'at boot (app.ts:1)' },
	}
}

interface Backend {
	repositories: ControlRepositories
	db: SqlDatabase
	close(): Promise<void>
}

const backends: { name: string; skip: boolean; open(): Promise<Backend> }[] = [
	{
		name: 'sqlite',
		skip: false,
		open: () => {
			const harness = createHarness()
			return Promise.resolve({
				repositories: harness.repositories,
				db: harness.d1,
				close: () => {
					harness.sqlite.close()
					return Promise.resolve()
				},
			})
		},
	},
	{
		name: 'postgres',
		skip: !hasPostgres,
		open: async () => {
			const fixture = await createPostgres('data_operations')
			return { repositories: createControlRepositories(fixture.db), db: fixture.db, close: () => fixture.close() }
		},
	},
]

for (const backend of backends) {
	describe.skipIf(backend.skip)(`data operations (${backend.name})`, () => {
		let opened: Backend | null = null

		afterEach(async () => {
			await opened?.close()
			opened = null
		})

		async function open(): Promise<{ b: Backend; object: FakeObject; deps(clock?: ManualClock): DataOperationDeps }> {
			const b = await backend.open()
			opened = b
			await b.repositories.registry.createApp({ id: APP, repoUrl: 'github.com/acme/crm' })
			await b.repositories.registry.upsertAppEnv(providerEnvironment(APP, ENV, { domain: 'crm.example.com' }))
			const object = new FakeObject()
			return {
				b,
				object,
				deps: (clock) => ({
					repositories: b.repositories,
					lock: new SqlDeployLocks(b.db, clock === undefined ? {} : { now: clock.now }),
					...(clock === undefined ? {} : { leaseClock: clock }),
					ops: object,
				}),
			}
		}

		/** An operation whose object never answered: it keeps running at its step, holding the environment restricted. */
		async function stuckReadOnly(deps: DataOperationDeps, object: FakeObject): Promise<string> {
			object.behaviour = () => 'down'
			const outcome = await startMaintenance(deps, { ...TARGET, mode: 'read-only', actor: 'user:test' })
			if (outcome.kind !== 'driven') throw new Error('the operation was not recorded')
			expect(outcome.result).toBe('interrupted')
			expect(outcome.operation).toMatchObject({ state: 'running', step: 'restrict', generation: 1 })
			object.behaviour = () => 'answer'
			return outcome.operation.id
		}

		test('a transition publishes a fresh generation and finishes on its acknowledgement', async () => {
			const { b, object, deps } = await open()
			const outcome = await startMaintenance(deps(), { ...TARGET, mode: 'read-only', actor: 'user:test' })
			expect(outcome).toMatchObject({ kind: 'driven', result: 'succeeded', operation: { state: 'succeeded', generation: 1 } })
			expect(object.published).toEqual({ generation: 1, mode: 'read-only' })
			expect(await recordedMaintenance(b, TARGET)).toBe('read-only')
			expect(await startMaintenance(deps(), { ...TARGET, mode: 'open', actor: 'user:test' })).toMatchObject({ result: 'succeeded' })
			expect(object.published).toEqual({ generation: 2, mode: 'open' })
			expect(await recordedMaintenance(b, TARGET)).toBe('open')
		})

		test('a lost answer repeats the same generation and mode, and allocates nothing new', async () => {
			const { b, object, deps } = await open()
			let first = true
			object.behaviour = () => {
				const behaviour = first ? 'lose' : 'answer'
				first = false
				return behaviour
			}
			const outcome = await startMaintenance(deps(), { ...TARGET, mode: 'closed', actor: 'user:test' })
			expect(outcome).toMatchObject({ result: 'succeeded', operation: { generation: 1 } })
			expect(object.transitions()).toEqual([{ generation: 1, mode: 'closed' }, { generation: 1, mode: 'closed' }])
			expect(await b.repositories.dataOperations.allocateGeneration(APP, ENV)).toBe(2)
		})

		test('an environment Control cannot reach gets no record, and a stuck operation is recovered, never overtaken', async () => {
			const { b, object, deps } = await open()
			object.reachable = false
			expect(await startMaintenance(deps(), { ...TARGET, mode: 'read-only', actor: 'user:test' })).toEqual({ kind: 'refused', reason: 'unreachable' })
			expect(await b.repositories.dataOperations.listForEnvironment(APP, ENV, { limit: 10 })).toEqual([])
			object.reachable = true
			await stuckReadOnly(deps(), object)
			expect(await recordedMaintenance(b, TARGET)).toBe('unsettled')
			expect(await startMaintenance(deps(), { ...TARGET, mode: 'open', actor: 'user:test' })).toEqual({ kind: 'refused', reason: 'operation_running' })
		})

		test('recovery publishes closed at a fresh generation, then resumes the interrupted operation', async () => {
			const { b, object, deps } = await open()
			const stuck = await stuckReadOnly(deps(), object)
			object.sent.length = 0
			const outcome = await startRecovery(deps(), { ...TARGET, operationId: stuck, resolution: 'resume', actor: 'user:ops' })
			expect(outcome).toMatchObject({
				kind: 'driven',
				result: 'succeeded',
				operation: { kind: 'recovery', state: 'succeeded', target_mode: 'read-only' },
			})
			expect(object.sent).toEqual([
				{ op: 'inspect', content: false },
				{ op: 'state', generation: 2, mode: 'closed' },
				{ op: 'state', generation: 3, mode: 'read-only' },
			])
			expect(await b.repositories.dataOperations.get(stuck)).toMatchObject({ state: 'succeeded', generation: 3 })
			expect(await recordedMaintenance(b, TARGET)).toBe('read-only')
		})

		test('recovery publishes closed, then opens at a new generation and retires the interrupted operation', async () => {
			const { b, object, deps } = await open()
			const stuck = await stuckReadOnly(deps(), object)
			object.sent.length = 0
			const outcome = await startRecovery(deps(), { ...TARGET, operationId: stuck, resolution: 'open', actor: 'user:ops' })
			expect(outcome).toMatchObject({ result: 'succeeded', operation: { step: 'open', target_mode: 'open', generation: 3 } })
			expect(object.transitions()).toEqual([{ generation: 2, mode: 'closed' }, { generation: 3, mode: 'open' }])
			expect(await b.repositories.dataOperations.get(stuck)).toMatchObject({ state: 'failed', error_code: 'recovered_open' })
			expect(await recordedMaintenance(b, TARGET)).toBe('open')
		})

		test('an opening recovery of an interrupted recovery retires the whole chain, so the oldest operation cannot close the object', async () => {
			const { b, object, deps } = await open()
			const lines: string[] = []
			const maintenance = await stuckReadOnly(deps(), object)
			// The first recovery fences in closed, then loses the object while it resumes the maintenance.
			object.behaviour = (request) => request.mode === 'read-only' ? 'down' : 'answer'
			const first = await startRecovery(deps(), { ...TARGET, operationId: maintenance, resolution: 'resume', actor: 'user:ops' })
			if (first.kind !== 'driven') throw new Error('the recovery was not recorded')
			expect(first).toMatchObject({ result: 'interrupted', operation: { state: 'running', step: 'resume' } })
			object.behaviour = () => 'answer'
			const second = await startRecovery(deps(), { ...TARGET, operationId: first.operation.id, resolution: 'open', actor: 'user:ops' })
			expect(second).toMatchObject({ result: 'succeeded', operation: { state: 'succeeded', target_mode: 'open' } })
			expect(await b.repositories.dataOperations.get(first.operation.id)).toMatchObject({ state: 'failed', error_code: 'recovered_open' })
			expect(await b.repositories.dataOperations.get(maintenance)).toMatchObject({ state: 'failed', error_code: 'recovered_open' })
			const published = object.published
			object.sent.length = 0
			expect(await advanceDataOperation(deps(), maintenance)).toEqual({ kind: 'refused', reason: 'superseded' })
			expect(object.sent).toEqual([])
			expect(object.published).toEqual(published)
			expect(object.published?.mode).toBe('open')
			expect(await recordedMaintenance(b, TARGET)).toBe('open')
			// The record and the object agree, so a deploy runs.
			const run = uuidv7()
			await b.repositories.runs.createRun({ id: run, appId: APP, env: ENV, ref: 'refs/heads/main', trigger: 'manual', actor: 'user:test' })
			const runDeps: RunDeps = {
				repositories: b.repositories,
				lock: new SqlDeployLocks(b.db),
				secrets: new VaultSecretResolver({}),
				provider: fakeControlProvider,
				logs: {
					get: () => Promise.resolve(null),
					put: (_key, contents) => {
						if (typeof contents === 'string') lines.push(contents)
						return Promise.resolve()
					},
				},
			}
			expect(await executeDeploy(runDeps, { runId: run, dryRun: true })).toEqual({ runId: run, status: 'succeeded' })
		})

		test('advancing an operation a newer one superseded is refused without calling the object', async () => {
			const { b, object, deps } = await open()
			const clock = new ManualClock()
			const operationDeps = deps(clock)
			// An older operation left running by a dead holder, and a newer one recorded after it.
			const holder = await acquireLease(operationDeps.lock, KEY, clock)
			if (holder === null) throw new Error('lease missing')
			const record = async (targetMode: 'read-only' | 'closed') => {
				const id = uuidv7()
				const generation = await b.repositories.dataOperations.allocateGeneration(APP, ENV)
				const fields = { id, appId: APP, env: ENV, step: 'restrict', targetMode, generation, actor: 'user:test' } as const
				expect(await b.repositories.dataOperations.create({ ...fields, kind: 'maintenance' }, holder.fence())).not.toBeNull()
				return id
			}
			const older = await record('read-only')
			const newer = await record('closed')
			await clock.advance(LEASE_TTL_MS + 1)
			expect(await advanceDataOperation(operationDeps, older)).toEqual({ kind: 'refused', reason: 'superseded' })
			expect(object.sent).toEqual([])
			expect(await b.repositories.dataOperations.get(older)).toMatchObject({ state: 'running', generation: 1 })
			expect(await advanceDataOperation(operationDeps, newer)).toMatchObject({ result: 'succeeded', operation: { generation: 3 } })
			expect(object.transitions()).toEqual([{ generation: 3, mode: 'closed' }])
			await holder.release()
		})

		test('a recovery that resumes an operation into open also retires an older maintenance left running', async () => {
			const { b, object, deps } = await open()
			const clock = new ManualClock()
			const operationDeps = deps(clock)
			// Two maintenances left running by a dead holder: an older one closing the object, a newer one opening it.
			const holder = await acquireLease(operationDeps.lock, KEY, clock)
			if (holder === null) throw new Error('lease missing')
			const record = async (step: 'restrict' | 'open', targetMode: 'closed' | 'open') => {
				const id = uuidv7()
				const generation = await b.repositories.dataOperations.allocateGeneration(APP, ENV)
				const fields = { id, appId: APP, env: ENV, step, targetMode, generation, actor: 'user:test' } as const
				expect(await b.repositories.dataOperations.create({ ...fields, kind: 'maintenance' }, holder.fence())).not.toBeNull()
				return id
			}
			const older = await record('restrict', 'closed')
			const newer = await record('open', 'open')
			await clock.advance(LEASE_TTL_MS + 1)
			const outcome = await startRecovery(operationDeps, { ...TARGET, operationId: newer, resolution: 'resume', actor: 'user:ops' })
			expect(outcome).toMatchObject({ result: 'succeeded', operation: { kind: 'recovery', state: 'succeeded', target_mode: 'open' } })
			expect(await b.repositories.dataOperations.get(newer)).toMatchObject({ state: 'succeeded' })
			expect(await b.repositories.dataOperations.get(older)).toMatchObject({ state: 'failed', error_code: 'recovered_open' })
			object.sent.length = 0
			expect(await advanceDataOperation(operationDeps, older)).toEqual({ kind: 'refused', reason: 'superseded' })
			expect(object.sent).toEqual([])
			expect(object.published?.mode).toBe('open')
			expect(await recordedMaintenance(b, TARGET)).toBe('open')
		})

		test('after a restart an operation resumes from its recorded step, not from the start', async () => {
			const { b, object, deps } = await open()
			const stuck = await stuckReadOnly(deps(), object)
			// The recovery's closed fence lands; the object stops answering before it opens.
			object.behaviour = (request) => request.mode === 'open' ? 'down' : 'answer'
			const interrupted = await startRecovery(deps(), { ...TARGET, operationId: stuck, resolution: 'open', actor: 'user:ops' })
			if (interrupted.kind !== 'driven') throw new Error('the recovery was not recorded')
			expect(interrupted).toMatchObject({ result: 'interrupted', operation: { state: 'running', step: 'open', generation: 3 } })
			object.behaviour = () => 'answer'
			object.sent.length = 0
			const resumed = await advanceDataOperation(deps(), interrupted.operation.id)
			expect(resumed).toMatchObject({ result: 'succeeded', operation: { state: 'succeeded', generation: 4 } })
			// A successor fences above every reserved generation in the recorded mode, and does nothing the record had done.
			expect(object.sent).toEqual([{ op: 'state', generation: 4, mode: 'open' }])
			expect(await recordedMaintenance(b, TARGET)).toBe('open')
		})

		test('a successor fences its dead predecessor: the late request of the former holder is refused', async () => {
			const { b, object, deps } = await open()
			const clock = new ManualClock()
			const operationDeps = deps(clock)
			const dead = await acquireLease(operationDeps.lock, KEY, clock)
			if (dead === null) throw new Error('lease missing')
			const generation = await b.repositories.dataOperations.allocateGeneration(APP, ENV)
			const id = uuidv7()
			const fields = { id, appId: APP, env: ENV, step: 'restrict', targetMode: 'read-only', generation, actor: 'user:test' } as const
			expect(await b.repositories.dataOperations.create({ ...fields, kind: 'maintenance' }, dead.fence())).not.toBeNull()
			expect(await advanceDataOperation(operationDeps, id)).toEqual({ kind: 'busy' })
			// The holder dies with its request still in flight; its lease expires.
			await clock.advance(LEASE_TTL_MS + 1)
			expect(await advanceDataOperation(operationDeps, id)).toMatchObject({ result: 'succeeded', operation: { generation: 2 } })
			expect(await object.state(TARGET, { object: 'application', generation: 1, mode: 'read-only' })).toEqual({
				kind: 'stale',
				published: { generation: 2, mode: 'read-only' },
			})
			await dead.release()
		})

		test('a 409 naming a higher generation is adopted under a held lease, and the transition is sent again above it', async () => {
			const { b, object, deps } = await open()
			let first = true
			object.behaviour = async (): Promise<Behaviour> => {
				if (first) {
					first = false
					// Another driver's generation reached the object first.
					object.published = { generation: await b.repositories.dataOperations.allocateGeneration(APP, ENV), mode: 'closed' }
				}
				return 'answer'
			}
			const outcome = await startMaintenance(deps(), { ...TARGET, mode: 'read-only', actor: 'user:test' })
			expect(outcome).toMatchObject({ result: 'succeeded', operation: { generation: 3 } })
			expect(object.transitions()).toEqual([{ generation: 1, mode: 'read-only' }, { generation: 3, mode: 'read-only' }])
		})

		test('a 409 that cannot be adopted fails the operation, leaving the environment unsettled', async () => {
			const { b, object, deps } = await open()
			object.behaviour = () => {
				object.published = { generation: 1, mode: 'closed' }
				return 'answer'
			}
			const outcome = await startMaintenance(deps(), { ...TARGET, mode: 'read-only', actor: 'user:test' })
			expect(outcome).toMatchObject({ result: 'failed', operation: { state: 'failed', error_code: 'stale_generation', generation: 1 } })
			expect(await recordedMaintenance(b, TARGET)).toBe('unsettled')
		})

		test('a lost lease aborts the operation without effect: no record moves, no request follows', async () => {
			const { b, object, deps } = await open()
			const clock = new ManualClock()
			const operationDeps = deps(clock)
			object.behaviour = async (): Promise<Behaviour> => {
				// The holder stalls past its lease; another holder takes the environment and publishes.
				await clock.advance(LEASE_TTL_MS + 1)
				expect(await operationDeps.lock.acquire(KEY, 'takeover', LEASE_TTL_MS)).toBe(true)
				object.published = { generation: await b.repositories.dataOperations.allocateGeneration(APP, ENV), mode: 'closed' }
				return 'answer'
			}
			const outcome = await startMaintenance(operationDeps, { ...TARGET, mode: 'read-only', actor: 'user:test' })
			expect(outcome).toMatchObject({ result: 'lease_lost', operation: { state: 'running', step: 'restrict', generation: 1 } })
			expect(object.transitions()).toEqual([{ generation: 1, mode: 'read-only' }])
			expect(object.published).toEqual({ generation: 2, mode: 'closed' })
			expect(await b.db.prepare('SELECT holder FROM deploy_locks WHERE lock_key = ?').bind(KEY).first<{ holder: string }>()).toEqual({
				holder: 'takeover',
			})
		})

		describe('deploys', () => {
			function runDeps(b: Backend, lines: string[]): RunDeps {
				return {
					repositories: b.repositories,
					lock: new SqlDeployLocks(b.db),
					secrets: new VaultSecretResolver({}),
					provider: fakeControlProvider,
					logs: {
						get: () => Promise.resolve(null),
						put: (_key, contents) => {
							if (typeof contents === 'string') lines.push(contents)
							return Promise.resolve()
						},
					},
				}
			}

			async function run(b: Backend): Promise<string> {
				const id = uuidv7()
				await b.repositories.runs.createRun({ id, appId: APP, env: ENV, ref: 'refs/heads/main', trigger: 'manual', actor: 'user:test' })
				return id
			}

			test('a deploy is refused while the environment is read-only, and runs again once it opens', async () => {
				const { b, deps } = await open()
				const lines: string[] = []
				expect(await startMaintenance(deps(), { ...TARGET, mode: 'read-only', actor: 'user:test' })).toMatchObject({ result: 'succeeded' })
				const refused = await run(b)
				expect(await executeDeploy(runDeps(b, lines), { runId: refused, dryRun: true })).toEqual({ runId: refused, status: 'failed' })
				expect(lines.at(-1)).toContain('the environment is not open (read-only)')
				expect(await startMaintenance(deps(), { ...TARGET, mode: 'open', actor: 'user:test' })).toMatchObject({ result: 'succeeded' })
				const next = await run(b)
				expect(await executeDeploy(runDeps(b, lines), { runId: next, dryRun: true })).toEqual({ runId: next, status: 'succeeded' })
			})

			test('an object whose release does not serve state fails the operation, so the last settled mode stands and deploys run', async () => {
				const { b, object, deps } = await open()
				const lines: string[] = []
				expect(await startMaintenance(deps(), { ...TARGET, mode: 'read-only', actor: 'user:test' })).toMatchObject({ result: 'succeeded' })
				expect(await startMaintenance(deps(), { ...TARGET, mode: 'open', actor: 'user:test' })).toMatchObject({ result: 'succeeded' })
				object.behaviour = () => 'not_served'
				const outcome = await startMaintenance(deps(), { ...TARGET, mode: 'closed', actor: 'user:test' })
				expect(outcome).toMatchObject({ kind: 'driven', result: 'failed', operation: { state: 'failed', error_code: 'not_served' } })
				expect(object.transitions()).toEqual([{ generation: 1, mode: 'read-only' }, { generation: 2, mode: 'open' }, {
					generation: 3,
					mode: 'closed',
				}])
				expect(await recordedMaintenance(b, TARGET)).toBe('open')
				const id = await run(b)
				expect(await executeDeploy(runDeps(b, lines), { runId: id, dryRun: true })).toEqual({ runId: id, status: 'succeeded' })
				// Nothing is left to recover, and the next operation starts.
				object.behaviour = () => 'answer'
				expect(await startMaintenance(deps(), { ...TARGET, mode: 'read-only', actor: 'user:test' })).toMatchObject({ result: 'succeeded' })
				expect(await recordedMaintenance(b, TARGET)).toBe('read-only')
			})

			test('with no operation settled before it, an operation the release did not serve leaves the environment open', async () => {
				const { b, object, deps } = await open()
				object.behaviour = () => 'not_served'
				for (const mode of ['read-only', 'closed'] as const) {
					expect(await startMaintenance(deps(), { ...TARGET, mode, actor: 'user:test' })).toMatchObject({ result: 'failed' })
				}
				expect(await recordedMaintenance(b, TARGET)).toBe('open')
				const id = await run(b)
				expect(await executeDeploy(runDeps(b, []), { runId: id, dryRun: true })).toEqual({ runId: id, status: 'succeeded' })
			})

			test('the operation holding the lease deploys under it; an unrelated deploy stays excluded', async () => {
				const { b } = await open()
				const lines: string[] = []
				const deps = runDeps(b, lines)
				const lease = await acquireLease(deps.lock, KEY)
				if (lease === null) throw new Error('lease missing')
				const holder = lease.fence().holder
				const generation = await b.repositories.dataOperations.allocateGeneration(APP, ENV)
				const restricting = { id: uuidv7(), appId: APP, env: ENV, step: 'deploy', targetMode: 'read-only', generation, actor: 'user:test' } as const
				const own = await run(b)
				expect(
					await b.repositories.dataOperations.create(
						{ ...restricting, kind: 'migrate', runId: own, recordsBookmark: false, dataLoss: false },
						lease.fence(),
					),
				).toMatchObject({ run_id: own })
				const unrelated = await run(b)
				expect(await executeDeploy(deps, { runId: unrelated, dryRun: true })).toEqual({ runId: unrelated, status: 'deferred' })
				expect(await executeDeployUnderLease(deps, { runId: own, dryRun: true }, lease)).toEqual({ runId: own, status: 'succeeded' })
				// The deploy neither released nor broke the operation's lease.
				expect(lease.signal.aborted).toBe(false)
				expect(lease.fence().holder).toBe(holder)
				expect(await b.db.prepare('SELECT holder FROM deploy_locks WHERE lock_key = ?').bind(KEY).first<{ holder: string }>()).toEqual({ holder })
				expect(await executeDeploy(deps, { runId: unrelated, dryRun: true })).toEqual({ runId: unrelated, status: 'deferred' })
				await lease.release()
				// Without the operation's lease, a deploy of an environment that is not open is refused: a running migration may
				// wait for a person's recovery, so nothing waits for it.
				expect(await executeDeploy(deps, { runId: unrelated, dryRun: true })).toEqual({ runId: unrelated, status: 'failed' })
				expect(lines.at(-1)).toContain('the environment is not open (unsettled)')
			})

			test('a deploy that arrives while a backup runs waits for it, then starts and says how long it waited', async () => {
				const { b } = await open()
				const lines: string[] = []
				const lease = await acquireLease(new SqlDeployLocks(b.db), KEY)
				if (lease === null) throw new Error('lease missing')
				const generation = await b.repositories.dataOperations.allocateGeneration(APP, ENV)
				const backup = uuidv7()
				// A backup that is about to reopen the object, between two maintenance passes: its lease is free.
				await b.repositories.dataOperations.create(
					{ id: backup, appId: APP, env: ENV, kind: 'backup', step: 'open', targetMode: 'open', generation, actor: 'user:test' },
					lease.fence(),
				)
				await lease.release()
				const waiting = await run(b)
				expect(await executeDeploy(runDeps(b, lines), { runId: waiting, dryRun: true })).toEqual({
					runId: waiting,
					status: 'deferred',
					waitingOn: backup,
				})
				expect((await b.repositories.runs.getRun(waiting))?.status).toBe('pending')
				const finishing = await acquireLease(new SqlDeployLocks(b.db), KEY)
				if (finishing === null) throw new Error('lease missing')
				expect(await b.repositories.dataOperations.finish(backup, finishing.fence())).toBe(true)
				await finishing.release()
				expect(await executeDeploy(runDeps(b, lines), { runId: waiting, dryRun: true, waitingOn: backup })).toEqual({
					runId: waiting,
					status: 'succeeded',
				})
				expect(lines.join('\n')).toMatch(new RegExp(`waited for the backup ${backup} to end; started \\d+ s after the run was created`))
			})

			test.each(['backup', 'verify'] as const)('a deploy does not wait for a backup whose object serves, at its step %s', async (step) => {
				const { b } = await open()
				const lease = await acquireLease(new SqlDeployLocks(b.db), KEY)
				if (lease === null) throw new Error('lease missing')
				const generation = await b.repositories.dataOperations.allocateGeneration(APP, ENV)
				await b.repositories.dataOperations.create(
					{ id: uuidv7(), appId: APP, env: ENV, kind: 'backup', step, targetMode: 'open', generation, actor: 'schedule' },
					lease.fence(),
				)
				await lease.release()
				const runId = await run(b)
				expect(await executeDeploy(runDeps(b, []), { runId, dryRun: true })).toEqual({ runId, status: 'succeeded' })
			})

			test('a backup that fails while a deploy waits refuses it, and a waiting run that is cancelled settles', async () => {
				const { b } = await open()
				const lines: string[] = []
				const lease = await acquireLease(new SqlDeployLocks(b.db), KEY)
				if (lease === null) throw new Error('lease missing')
				const generation = await b.repositories.dataOperations.allocateGeneration(APP, ENV)
				const backup = uuidv7()
				await b.repositories.dataOperations.create(
					{ id: backup, appId: APP, env: ENV, kind: 'backup', step: 'backup', targetMode: 'read-only', generation, actor: 'user:test' },
					lease.fence(),
				)
				await lease.release()
				const waiting = await run(b)
				const cancelled = await run(b)
				expect(await executeDeploy(runDeps(b, lines), { runId: waiting, dryRun: true })).toMatchObject({ status: 'deferred' })
				expect(await executeDeploy(runDeps(b, lines), { runId: cancelled, dryRun: true })).toMatchObject({ status: 'deferred' })
				await b.repositories.runs.requestRunCancellation(cancelled)
				expect(await executeDeploy(runDeps(b, lines), { runId: cancelled, dryRun: true, waitingOn: backup })).not.toMatchObject({
					status: 'deferred',
				})
				expect((await b.repositories.runs.getRun(cancelled))?.status).not.toBe('pending')
				// The export failed with the object possibly restricted: a person decides, so the waiting run is refused at once.
				const failing = await acquireLease(new SqlDeployLocks(b.db), KEY)
				if (failing === null) throw new Error('lease missing')
				expect(await b.repositories.dataOperations.fail(backup, 'no_channel', failing.fence())).toBe(true)
				await failing.release()
				expect(await executeDeploy(runDeps(b, lines), { runId: waiting, dryRun: true, waitingOn: backup })).toEqual({
					runId: waiting,
					status: 'failed',
				})
				expect(lines.at(-1)).toContain('the environment is not open (unsettled)')
				expect(lines.at(-1)).not.toContain('still runs')
			})

			test('a backup still running after the wait fails the deploy, naming the backup', async () => {
				const { b } = await open()
				const lines: string[] = []
				const lease = await acquireLease(new SqlDeployLocks(b.db), KEY)
				if (lease === null) throw new Error('lease missing')
				const generation = await b.repositories.dataOperations.allocateGeneration(APP, ENV)
				const backup = uuidv7()
				await b.repositories.dataOperations.create(
					{ id: backup, appId: APP, env: ENV, kind: 'backup', step: 'backup', targetMode: 'read-only', generation, actor: 'user:test' },
					lease.fence(),
				)
				await lease.release()
				const clock = new ManualClock()
				clock.value = Date.now()
				const deps = { ...runDeps(b, lines), opsClock: clock }
				const waiting = await run(b)
				expect(await executeDeploy(deps, { runId: waiting, dryRun: true })).toEqual({ runId: waiting, status: 'deferred', waitingOn: backup })
				await clock.advance(DATA_OPERATION_WAIT_S * 1000)
				expect(await executeDeploy(deps, { runId: waiting, dryRun: true, waitingOn: backup })).toEqual({ runId: waiting, status: 'failed' })
				expect(lines.at(-1)).toContain(
					`the environment is not open (unsettled): a data operation must open it before it deploys; the backup ${backup} still runs 20 minutes after the run was created`,
				)
			})

			test('a failed operation that may have left the object restricted refuses a deploy at once', async () => {
				const { b } = await open()
				const lines: string[] = []
				const lease = await acquireLease(new SqlDeployLocks(b.db), KEY)
				if (lease === null) throw new Error('lease missing')
				const generation = await b.repositories.dataOperations.allocateGeneration(APP, ENV)
				const backup = uuidv7()
				await b.repositories.dataOperations.create(
					{ id: backup, appId: APP, env: ENV, kind: 'backup', step: 'backup', targetMode: 'read-only', generation, actor: 'user:test' },
					lease.fence(),
				)
				expect(await b.repositories.dataOperations.fail(backup, 'no_channel', lease.fence())).toBe(true)
				await lease.release()
				const refused = await run(b)
				expect(await executeDeploy(runDeps(b, lines), { runId: refused, dryRun: true })).toEqual({ runId: refused, status: 'failed' })
				expect(lines.at(-1)).toContain('the environment is not open (unsettled)')
				expect(lines.at(-1)).not.toContain('still runs')
			})

			test("a lost lease aborts the operation's deploy before it starts, and a lease of another environment deploys nothing", async () => {
				const { b } = await open()
				await b.repositories.registry.upsertAppEnv(providerEnvironment(APP, 'stage', { domain: 'stage.crm.example.com' }))
				const deps = runDeps(b, [])
				const own = await run(b)
				const stage = await acquireLease(deps.lock, runLeaseKey(APP, 'stage'))
				if (stage === null) throw new Error('lease missing')
				await expect(executeDeployUnderLease(deps, { runId: own, dryRun: true }, stage)).rejects.toThrow("another environment's lease")
				await stage.release()
				const lease = await acquireLease(deps.lock, KEY)
				if (lease === null) throw new Error('lease missing')
				lease.abandon()
				await expect(executeDeployUnderLease(deps, { runId: own, dryRun: true }, lease)).rejects.toBeInstanceOf(ProviderInvocationAbort)
				expect((await b.repositories.runs.getRun(own))?.status).toBe('pending')
				await lease.release()
			})
		})
	})
}

describe('the HTTP ops transport', () => {
	interface Sent {
		url: string
		authorization: string | null
		redirect: RequestRedirect | undefined
		body: unknown
	}

	/** `answer` builds each response afresh, from the key the request carried. */
	/** Each key is bound to `domain` unless it names its own. */
	async function transport(answer: (key: string) => Response, options: { domain?: string; keys?: readonly (string | OpsKey)[] } = {}) {
		const domain = options.domain ?? 'crm.example.com'
		const keys = (options.keys ?? ['ops-key']).map((key) => typeof key === 'string' ? { key, domain } : key)
		const sent: Sent[] = []
		const ops = httpOpsTransport({
			opsKeysFor: () => Promise.resolve(keys),
			fetch: (url, init) => {
				const body = typeof init.body === 'string' ? JSON.parse(init.body) : null
				const authorization = new Headers(init.headers).get('authorization')
				sent.push({ url, authorization, redirect: init.redirect, body })
				return Promise.resolve(answer(authorization?.replace(/^Bearer /, '') ?? ''))
			},
		})
		return { ops, sent }
	}

	const signal = new AbortController().signal
	const transition = { object: 'application', generation: 4, mode: 'read-only' } as const
	const ack = () => Response.json({ generation: 4, mode: 'read-only', stillRunning: 1 })
	const refusal = () => new Response(null, { status: 404 })

	test("calls the environment's own domain with the ops key, follows no redirect, and parses the acknowledgement", async () => {
		const { ops, sent } = await transport(ack)
		expect(await ops.state(TARGET, transition, signal)).toEqual({ kind: 'ok', value: { generation: 4, mode: 'read-only', stillRunning: 1 } })
		expect(sent).toEqual([{
			url: 'https://crm.example.com/__fabrika/ops/state',
			authorization: 'Bearer ops-key',
			redirect: 'manual',
			body: transition,
		}])
	})

	test('`erase` names its object, parses what it holds strictly, and reads an older release as no usable answer', async () => {
		const contents = { sizeBytes: 0, tables: [], migrations: [], entries: 0 }
		const request = { object: 'application', step: 'erase', contents: 'a'.repeat(64) } as const
		const { ops, sent } = await transport(() => Response.json({ step: 'erase', contents }))
		expect(await ops.erase(TARGET, request, signal)).toEqual({ kind: 'ok', value: { step: 'erase', contents } })
		expect(sent).toMatchObject([{ url: 'https://crm.example.com/__fabrika/ops/erase', redirect: 'manual', body: request }])
		const looked = await transport(() => Response.json({ step: 'look', contents }))
		expect(await looked.ops.erase(TARGET, request, signal)).toMatchObject({ kind: 'unavailable' })
		const changed = await transport(() => Response.json({ refused: 'contents_changed', table: null }, { status: 422 }))
		expect(await changed.ops.erase(TARGET, request, signal)).toEqual({ kind: 'refused', refusal: { refused: 'contents_changed', table: null } })
		const older = await transport(refusal)
		expect((await older.ops.erase(TARGET, request, signal)).kind).toBe('unavailable')
	})

	test("`migrate`'s 422 is the new version's failed migrating boot, parsed strictly; its 500 is no answer", async () => {
		const record: OpsMigrationRecord = {
			id: '0192c4a0-0000-7000-8000-00000000f00d',
			version: 'version-0002',
			bookmark: 'bookmark-0001',
			startDigest: 'a'.repeat(64),
			files: [{ bundle: 'app', name: '0002_tags.sql', checksum: 'b'.repeat(64) }],
			at: '2027-01-15T08:00:00.000Z',
			outcome: 'rolled_back',
			committedBookmark: null,
			booted: null,
		}
		const request = { object: 'application', generation: 4 }
		const failed = await transport(() => Response.json({ refused: 'migration_failed', reason: 'rolled_back', record }, { status: 422 }))
		expect(await failed.ops.migrate(TARGET, request, signal)).toEqual({
			kind: 'failed',
			failure: { refused: 'migration_failed', reason: 'rolled_back', record },
		})
		// A reason its record does not bear out, and a dump step's refusal, are no answer to act on.
		const disagrees = await transport(() => Response.json({ refused: 'migration_failed', reason: 'committed', record }, { status: 422 }))
		expect(await disagrees.ops.migrate(TARGET, request, signal)).toEqual({ kind: 'unavailable', reason: 'invalid_answer' })
		const dump = await transport(() => Response.json({ refused: 'wrong_mode', table: null }, { status: 422 }))
		expect(await dump.ops.migrate(TARGET, request, signal)).toEqual({ kind: 'unavailable', reason: 'invalid_answer' })
		const crashed = await transport(() => Response.json({ error: 'boot failed' }, { status: 500 }))
		expect(await crashed.ops.migrate(TARGET, request, signal)).toEqual({ kind: 'unavailable', reason: 'unreachable' })
	})

	test('a key the object refuses uniformly moves on to the next candidate, newest first', async () => {
		const { ops, sent } = await transport((key) => key === 'previous-key' ? ack() : refusal(), { keys: ['newest-key', 'previous-key'] })
		expect(await ops.state(TARGET, transition, signal)).toMatchObject({ kind: 'ok' })
		expect(sent.map((request) => request.authorization)).toEqual(['Bearer newest-key', 'Bearer previous-key'])
	})

	test('every candidate refused fails as an unreachable object would', async () => {
		const refused = await transport(refusal, { keys: ['newest-key', 'previous-key'] })
		expect(await refused.ops.state(TARGET, transition, signal)).toEqual({ kind: 'unavailable', reason: 'unreachable' })
		expect(refused.sent).toHaveLength(2)
	})

	test('each key goes only to the domain it was deployed to, whatever the registry names now', async () => {
		const { ops, sent } = await transport(refusal, {
			keys: [{ key: 'newest-key', domain: 'next.example.com' }, { key: 'previous-key', domain: 'crm.example.com' }],
		})
		expect(await ops.state(TARGET, transition, signal)).toEqual({ kind: 'unavailable', reason: 'unreachable' })
		expect(sent.map((request) => [request.url, request.authorization])).toEqual([
			['https://next.example.com/__fabrika/ops/state', 'Bearer newest-key'],
			['https://crm.example.com/__fabrika/ops/state', 'Bearer previous-key'],
		])
	})

	test('any answer but the uniform refusal is final: no other key is tried', async () => {
		const answers: [() => Response, OpsFencedAnswer<OpsStateAck>][] = [
			[() => Response.json({ refused: 'stale_generation', published: { generation: 6, mode: 'closed' } }, { status: 409 }), {
				kind: 'stale',
				published: { generation: 6, mode: 'closed' },
			}],
			[() => new Response('not found', { status: 404 }), { kind: 'unavailable', reason: 'channel_refused' }],
			[() => new Response(null, { status: 503 }), { kind: 'unavailable', reason: 'unreachable' }],
			[() => Response.json({ refused: 'not_implemented' }, { status: 501 }), { kind: 'unavailable', reason: 'not_served' }],
			// A 501 that is not the object's own answer is no proof the release lacks the operation.
			[() => new Response('Not Implemented', { status: 501 }), { kind: 'unavailable', reason: 'unreachable' }],
			[() => new Response(null, { status: 302 }), { kind: 'unavailable', reason: 'invalid_answer' }],
		]
		for (const [answer, expected] of answers) {
			const { ops, sent } = await transport(answer, { keys: ['newest-key', 'previous-key'] })
			expect(await ops.state(TARGET, transition, signal)).toEqual(expected)
			expect(sent).toHaveLength(1)
		}
	})

	test('a metadata request refuses an answer that carries content', async () => {
		const { ops } = await transport(() => Response.json(contentView({ mode: 'open', generation: null, published: false })))
		expect(await ops.inspect(TARGET, { object: 'application', content: false }, signal)).toEqual({ kind: 'unavailable', reason: 'invalid_answer' })
	})

	test('without a key deployed to a domain there is no channel, and nothing is sent', async () => {
		for (const keys of [[], [{ key: 'ops-key', domain: 'crm.example.com/path' }]]) {
			const { ops, sent } = await transport(ack, { keys })
			expect(await ops.state(TARGET, transition, signal)).toEqual({ kind: 'unavailable', reason: 'no_channel' })
			expect(sent).toEqual([])
		}
	})
})

describe('data RPC', () => {
	function fixture() {
		const harness = createHarness()
		const repositories = harness.repositories
		const object = new FakeObject()
		const call = async (auth: AuthContext, method: string, input: unknown): Promise<{ status: number; body: unknown }> => {
			const deps: ControlRpcDeps & { opsTransport: OpsTransport } = {
				repositories,
				auth,
				queue: { send: () => Promise.resolve() },
				logs: { get: () => Promise.resolve(null) },
				provider: fakeControlProvider,
				lock: new SqlDeployLocks(harness.d1),
				cancelRun: () => Promise.resolve(),
				opsTransport: object,
			}
			const response = await rpcResult(rpcRequest(method, input), deps)
			return { status: response.status, body: await response.json() }
		}
		const seed = async (): Promise<void> => {
			await repositories.registry.createApp({ id: APP, repoUrl: 'github.com/acme/crm' })
			await repositories.registry.upsertAppEnv(providerEnvironment(APP, ENV, { domain: 'crm.example.com' }))
		}
		return { object, call, seed, repositories, lock: new SqlDeployLocks(harness.d1), d1: harness.d1 }
	}

	const appGrant = (action: string) => ({ action, scope: { type: 'app', value: APP } })

	test('an environment on Postgres through Hyperdrive answers every data operation in its own words, before any ops request', async () => {
		const f = fixture()
		await f.seed()
		const snapshot = JSON.stringify({ version: 1, contract: notesArtifact, migrations: [], storage: 'postgres', checker: '0.9.0' })
		await f.d1.prepare('UPDATE app_envs SET published_run_id = ?, published_snapshot_json = ? WHERE app_id = ? AND env = ?').bind(
			'01920000-0000-7000-8000-0000000000aa',
			snapshot,
			APP,
			ENV,
		).run()
		const operator = authWithActions(['data.read', 'data.manage', 'data.content.read', 'data.content.write'])
		const calls: readonly [string, unknown][] = [
			['data.view', TARGET],
			['data.content', TARGET],
			['data.start', { ...TARGET, kind: 'maintenance', mode: 'read-only' }],
			['data.start', { ...TARGET, kind: 'restore', at: '2026-01-01T00:00:00.000Z' }],
			['data.start', { ...TARGET, kind: 'backup' }],
			['data.start', { ...TARGET, kind: 'relocate' }],
			['data.start', { ...TARGET, kind: 'import', dump: uuidv7(), digest: 'a'.repeat(64) }],
			['data.imports.upload', TARGET],
			['data.backups.schedule', TARGET],
			['data.backups.setSchedule', { ...TARGET, daily: true }],
		]
		for (const [method, input] of calls) {
			const answer = await f.call(operator, method, input)
			expect({ method, status: answer.status }).toEqual({ method, status: 409 })
			expect(JSON.stringify(answer.body)).toContain(OPERATOR_DATABASE)
			expect(JSON.stringify(answer.body)).not.toContain('needs a domain')
		}
		expect(f.object.sent).toEqual([])
		expect(await f.repositories.backups.getSchedule(APP, ENV)).toBeNull()
	})

	test('an app-scoped data.content.read grant never reads content; a global one does', async () => {
		const f = fixture()
		await f.seed()
		const owner = authWithPermissions([appGrant('data.read'), appGrant('data.content.read'), appGrant('data.manage')])
		const refused = await f.call(owner, 'data.content', TARGET)
		const operator = authWithActions(['data.content.read'])
		expect(refused).toEqual(await f.call(operator, 'data.content', { ...TARGET, env: 'missing' }))
		expect(refused.status).toBe(404)
		expect(f.object.sent).toEqual([])
		const content = await f.call(operator, 'data.content', TARGET)
		expect(content.status).toBe(200)
		expect(content.body).toMatchObject({ bootFailure: { message: 'tenant 7 broke the boot' } })
		expect(f.object.sent).toEqual([{ op: 'inspect', content: true }])
	})

	test('data.read never returns content fields', async () => {
		const f = fixture()
		await f.seed()
		const reader = authWithPermissions([appGrant('data.read'), appGrant('data.manage')])
		const view = await f.call(reader, 'data.view', TARGET)
		expect(view.status).toBe(200)
		expect(view.body).toMatchObject({ release: '0.9.0', bootFailure: { at: BOOT_FAILED_AT } })
		expect(JSON.stringify(view.body)).not.toContain('tenant 7')
		expect(f.object.sent).toEqual([{ op: 'inspect', content: false }])
		const started = await startMaintenance({ repositories: f.repositories, lock: f.lock, ops: f.object }, {
			...TARGET,
			mode: 'read-only',
			actor: 'user:test',
		})
		if (started.kind !== 'driven') throw new Error(`maintenance not driven: ${started.kind}`)
		expect(started.operation).toMatchObject({ kind: 'maintenance', state: 'succeeded', target_mode: 'read-only', generation: 1 })
		const listed = await f.call(reader, 'data.operations.list', TARGET)
		expect(listed.status).toBe(200)
		const got = await f.call(reader, 'data.operations.get', { operationId: started.operation.id })
		expect(listed.body).toEqual({ items: [got.body], nextCursor: null })
		expect(typeof got.body === 'object' && got.body !== null ? Object.keys(got.body).sort() : null).toEqual([
			'actor',
			'appId',
			'candidateRecovered',
			'createdAt',
			'env',
			'errorCode',
			'filesFrom',
			'filesRefusal',
			'finishedAt',
			'generation',
			'id',
			'importDump',
			'importRefusal',
			'kind',
			'migrationFailure',
			'recordsBookmark',
			'recoversOperationId',
			'resolution',
			'restoreBackup',
			'revertRunId',
			'rewindRefusal',
			'rewound',
			'rollbackAndOpen',
			'runId',
			'state',
			'step',
			'targetMode',
			'updatedAt',
		])
	})

	test('data.environments names the environments whose data the caller reads, by the rule of data.view, and nothing of any other', async () => {
		const f = fixture()
		await f.repositories.registry.createApp({ id: 'crm', repoUrl: 'github.com/acme/crm' })
		await f.repositories.registry.createApp({ id: 'payroll', repoUrl: 'github.com/acme/payroll' })
		await f.repositories.registry.createApp({ id: 'bare', repoUrl: 'github.com/acme/bare' })
		const every = [['crm', 'prod'], ['crm', 'stage'], ['payroll', 'audit'], ['payroll', 'prod']].map(([appId = '', env = '']) => ({ appId, env }))
		for (const { appId, env } of [...every].reverse()) {
			await f.repositories.registry.upsertAppEnv(providerEnvironment(appId, env, { domain: `${env}.${appId}.example.com` }))
		}
		const at = (type: string, value: string, action = 'data.read') => ({ action, scope: { type, value } })
		const callers: { auth: AuthContext; reads: typeof every }[] = [
			{ auth: authWithActions(['data.read']), reads: every },
			{ auth: authWithActions(['data.*']), reads: every },
			{ auth: authWithPermissions([at('app', 'crm')]), reads: every.filter(({ appId }) => appId === 'crm') },
			{ auth: authWithPermissions([at('environment', 'prod')]), reads: every.filter(({ env }) => env === 'prod') },
			{
				auth: authWithPermissions([at('app', 'crm'), at('environment', 'audit')]),
				reads: every.filter(({ appId, env }) => appId === 'crm' || env === 'audit'),
			},
			// A grant at names that do not exist, and every action beside `data.read`, one of them at the app.
			{ auth: authWithPermissions([at('app', 'missing'), at('app', 'bare')]), reads: [] },
			{
				auth: authWithPermissions([
					...['data.manage', 'data.content.read', 'app.manage', 'deploy.read'].map((action) => ({ action, scope: null })),
					at('app', 'crm', 'data.manage'),
				]),
				reads: [],
			},
			{ auth: authWithActions([]), reads: [] },
		]
		for (const { auth, reads } of callers) {
			// The exact answer: application and environment names, and no other field, count or hint of what was left out.
			expect(await f.call(auth, 'data.environments', undefined)).toEqual({ status: 200, body: { items: reads } })
			for (const target of every) {
				const viewed = (await f.call(auth, 'data.view', target)).status
				expect({ ...target, viewed }).toEqual({
					...target,
					viewed: reads.some(({ appId, env }) => appId === target.appId && env === target.env) ? 200 : 404,
				})
			}
		}
	})

	test('a metadata answer that carries content is refused, never passed on', async () => {
		const f = fixture()
		await f.seed()
		f.object.inspect = () =>
			Promise.resolve({ kind: 'ok', value: { content: true, view: contentView({ mode: 'open', generation: null, published: false }) } })
		const view = await f.call(authWithActions(['data.read']), 'data.view', TARGET)
		expect(view.status).toBe(502)
		expect(JSON.stringify(view.body)).not.toContain('tenant 7')
	})

	test('data.start drives a maintenance operation and data.recover a recovery', async () => {
		const f = fixture()
		await f.seed()
		const manager = authWithPermissions([appGrant('data.read'), appGrant('data.manage')])
		f.object.behaviour = () => 'down'
		const stuck = await f.call(manager, 'data.start', { ...TARGET, kind: 'maintenance', mode: 'read-only' })
		expect(stuck).toMatchObject({ status: 200, body: { kind: 'maintenance', state: 'running', step: 'restrict', generation: 1 } })
		const stuckId = typeof stuck.body === 'object' && stuck.body !== null ? Reflect.get(stuck.body, 'id') : null
		f.object.behaviour = () => 'answer'
		const reader = authWithPermissions([appGrant('data.read')])
		expect(await f.call(reader, 'data.operations.recovery', TARGET)).toMatchObject({
			status: 200,
			body: { operation: { id: stuckId, state: 'running' }, resolutions: ['resume', 'open'], stoppedBy: null },
		})
		const recovered = await f.call(manager, 'data.recover', { ...TARGET, operationId: stuckId, resolution: 'open' })
		expect(recovered).toMatchObject({ status: 200, body: { kind: 'recovery', state: 'succeeded', targetMode: 'open' } })
		expect(f.object.published).toEqual({ generation: 3, mode: 'open' })
		expect(await recordedMaintenance({ repositories: f.repositories }, TARGET)).toBe('open')
		expect(await f.call(reader, 'data.operations.recovery', TARGET)).toMatchObject({
			status: 200,
			body: { operation: null, resolutions: [], stoppedBy: null },
		})
	})

	test('data.start on an object whose release does not serve state answers the failed record, and the environment stays open', async () => {
		const f = fixture()
		await f.seed()
		f.object.behaviour = () => 'not_served'
		const manager = authWithPermissions([appGrant('data.read'), appGrant('data.manage')])
		const started = await f.call(manager, 'data.start', { ...TARGET, kind: 'maintenance', mode: 'read-only' })
		expect(started).toMatchObject({ status: 200, body: { state: 'failed', errorCode: 'not_served' } })
		expect(await recordedMaintenance({ repositories: f.repositories }, TARGET)).toBe('open')
	})

	test('an environment the caller may not act on is the same 404 as one that does not exist', async () => {
		const f = fixture()
		await f.seed()
		const stranger = authWithPermissions([{ action: 'data.read', scope: { type: 'app', value: 'other' } }, {
			action: 'data.manage',
			scope: { type: 'app', value: 'other' },
		}])
		for (
			const [method, input] of [
				['data.view', TARGET],
				['data.operations.list', TARGET],
				['data.operations.recovery', TARGET],
				['data.start', { ...TARGET, kind: 'maintenance', mode: 'closed' }],
				['data.recover', { ...TARGET, operationId: uuidv7(), resolution: 'open' }],
			] as const
		) {
			expect((await f.call(stranger, method, input)).status).toBe(404)
			expect((await f.call(authWithActions(['data.read', 'data.manage']), method, { ...input, env: 'missing' })).status).toBe(404)
		}
		const reader = authWithPermissions([appGrant('data.read')])
		expect((await f.call(reader, 'data.start', { ...TARGET, kind: 'maintenance', mode: 'closed' })).status).toBe(404)
		expect(f.object.sent).toEqual([])
	})
})
