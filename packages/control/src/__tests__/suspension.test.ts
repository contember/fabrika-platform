// `apps.environments.suspend` and `resume`, through the RPC router against the real schema: behind a namespace proxy the
// member reaches the provider's republish flagged, and is refused where the pinned proxy cannot read the flag; without
// one the environment's object goes into maintenance `closed` and returns to the mode it was in; on Postgres through
// Hyperdrive the provider sets its switch and confirms it, and a deploy of the suspended environment writes it again.

import type { AuthContext, DomainEvent } from '@fabrika/auth'
import type { OpsMaintenance, OpsPublishedState, OpsStateAck, OpsStateRequest, OpsView } from '@fabrika/auth-core'
import { CONTROL_ACTIONS, STRICT_POLICY } from '@fabrika/control-contract'
import type { DeployLocks } from '@fabrika/platform'
import { type ControlProvider, ProviderNamespaceError, type ProviderNamespaceMember } from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { OPERATOR_DATABASE_SUSPENSION } from '../api/data-operation-result'
import { republishNamespace } from '../api/namespaces'
import { storedPolicy } from '../approval/categories'
import { type OpsAnswer, type OpsDataAnswer, type OpsFencedAnswer, type OpsInspection, type OpsTransport, startMaintenance } from '../data-operations'
import { acquireLease, namespaceLeaseKey, runLeaseKey } from '../lease'
import type { ControlRpcDeps } from '../services'
import { createHarness, harnessDatabase } from './helpers/harness'
import { authWithPermissions } from './helpers/iam'
import { fixtureProtect, makeFakeLock } from './helpers/lock'
import { fakeControlProvider, providerEnvironment, TEST_PROVIDER_ID } from './helpers/provider'
import { rpcRequest, rpcResult } from './helpers/rpc'
import { FakeSwitch, POSTGRES_RUN_ID, POSTGRES_SNAPSHOT } from './helpers/suspension-switch'

const APP = 'notes'
const ENV = 'prod'
const TARGET = { appId: APP, env: ENV }

/** Every principal action allowed, every audit event kept. */
function auditingAuth(audits: DomainEvent[]): AuthContext {
	return {
		ok: true,
		principal: { id: 'operator', type: 'user', label: 'operator@test' },
		can: () => true,
		scopedTo: () => null,
		audit: (event) => {
			audits.push(event)
			return Promise.resolve()
		},
	}
}

/** The object as the ops channel reaches it: it applies every transition it is sent and acknowledges it. */
class FakeObject implements OpsTransport {
	published: OpsPublishedState | null = null
	readonly modes: string[] = []

	inspect(): Promise<OpsAnswer<OpsInspection>> {
		const maintenance: OpsMaintenance = this.published === null
			? { mode: 'open', generation: null, published: false }
			: { ...this.published, published: true }
		const view: OpsView = {
			release: '0.9.0',
			maintenance,
			database: { sizeBytes: 4096, tables: [] },
			migrations: [],
			scheduler: { alarm: null },
			jobs: [],
			files: [],
			webhooks: [],
			bootFailure: null,
		}
		return Promise.resolve({ kind: 'ok', value: { content: false, view } })
	}

	state(_target: unknown, request: OpsStateRequest): Promise<OpsFencedAnswer<OpsStateAck>> {
		this.modes.push(request.mode)
		this.published = { generation: request.generation, mode: request.mode }
		return Promise.resolve({ kind: 'ok', value: { generation: request.generation, mode: request.mode, stillRunning: 0 } })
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
}

interface ProxyRecording {
	/** The members each republish was handed. */
	readonly republished: ProviderNamespaceMember[][]
	/** Whether the namespace's pinned proxy reads the flag. */
	pinReadsSuspension: boolean
}

function proxyProvider(recording: ProxyRecording): ControlProvider {
	return {
		...fakeControlProvider,
		namespaces: {
			normalize: (namespace) => namespace,
			namespaceResourceClaims: (namespace) => [`service:proxy:${namespace.id}`],
			registrationResourceClaims: () => [],
			provision: (input) => Promise.resolve(input.namespace),
			reconcile: (input) => Promise.resolve(input.namespace),
			republish: (input) => {
				recording.republished.push([...input.members])
				return Promise.resolve({ namespace: input.namespace, settled: true })
			},
			assertSuspendable: (namespace) => {
				if (recording.pinReadsSuspension) return
				throw new ProviderNamespaceError(
					`the proxy of deployment namespace \`${namespace.id}\` is pinned to a source that cannot take an environment offline; re-pin it with \`fabrika control namespaces update --namespace=${namespace.id} --proxy-source=current\``,
					'proxySuspensionUnsupported',
					false,
				)
			},
		},
	}
}

async function proxyHarness(recording: ProxyRecording) {
	const { db } = createHarness()
	const audits: DomainEvent[] = []
	const provider = proxyProvider(recording)
	const queue = { send: () => Promise.resolve() }
	const deps: ControlRpcDeps = {
		repositories: db,
		auth: auditingAuth(audits),
		queue,
		logs: { get: () => Promise.resolve(null) },
		provider,
		cancelRun: () => Promise.resolve(),
		// What `buildControlRpcDeps` wires for a provider that republishes: the real republish, waiting until it starts.
		namespaceProxyChanged: (namespaceId) =>
			republishNamespace({ repositories: db, provider, lock: makeFakeLock(db), queue }, namespaceId, { wait: 'started' }),
	}
	for (const id of ['apps-prod', 'apps-other']) {
		await db.registry.createDeploymentNamespaceWithResourceClaims({
			id,
			env: ENV,
			provider: TEST_PROVIDER_ID,
			exclusiveAppId: null,
			providerTargetJson: JSON.stringify({ provider: TEST_PROVIDER_ID, version: 1, payload: {} }),
			state: 'ready',
		}, [`service:proxy:${id}`])
	}
	await db.registry.createApp({ id: APP, repoUrl: 'github.com/acme/notes' })
	await db.registry.upsertAppEnv({ ...providerEnvironment(APP, ENV, { domain: 'notes.example.com' }), namespaceId: 'apps-prod' })
	return { deps, audits }
}

async function objectHarness() {
	const { db } = createHarness()
	const audits: DomainEvent[] = []
	const object = new FakeObject()
	const lock = makeFakeLock(db)
	const deps: ControlRpcDeps = {
		repositories: db,
		auth: auditingAuth(audits),
		queue: { send: () => Promise.resolve() },
		logs: { get: () => Promise.resolve(null) },
		provider: fakeControlProvider,
		cancelRun: () => Promise.resolve(),
		lock,
		opsTransport: object,
	}
	await db.registry.createApp({ id: APP, repoUrl: 'github.com/acme/notes' })
	await db.registry.upsertAppEnv(providerEnvironment(APP, ENV, { domain: 'notes.example.com' }))
	return { deps, audits, object, lock }
}

/** What the tests read of an answer: an `AppEnvDto`'s suspension, or a refusal's message. */
const answerSchema = z.object({
	appId: z.string().optional(),
	env: z.string().optional(),
	suspendedAt: z.number().optional(),
	error: z.string().optional(),
})

const call = async (deps: ControlRpcDeps, verb: 'suspend' | 'resume') => {
	const response = await rpcResult(rpcRequest(`apps.environments.${verb}`, TARGET), deps, { consoleOrigin: 'https://control.test' })
	return { status: response.status, body: answerSchema.parse(await response.json()) }
}

/** A builder key: every action allowed, but a service principal, which no gate mode makes a person. */
function keyOf(deps: ControlRpcDeps, audits: DomainEvent[]): ControlRpcDeps {
	return { ...deps, auth: { ...auditingAuth(audits), principal: { id: 'svc', type: 'service', label: 'builder' } } }
}

/** `data: off` lets a key's suspend and resume of the protected environment through the gate (ADR-0083 §3). */
async function dataOff(deps: ControlRpcDeps): Promise<void> {
	const row = await fixtureProtect(
		deps.repositories.registry,
		makeFakeLock(deps.repositories),
		TARGET,
		true,
		Date.now,
		storedPolicy({ ...STRICT_POLICY, data: 'off' }),
	)
	expect(row?.protected).toBe(1)
}

const RESUME_REFUSAL = 'environment `prod` is protected: only a person in the console resumes it'

const parsedJson = (text: string): unknown => JSON.parse(text)

/** A stored snapshot as plain fields. */
const snapshotSchema = z.object({ storage: z.string().optional(), provisioningSecret: z.string().optional() }).passthrough()

const suspendedOf = (members: readonly ProviderNamespaceMember[] | undefined) =>
	members?.map((member) => [`${member.appId}@${member.env}`, member.suspended])

describe('behind a namespace proxy', () => {
	test('suspend hands the republish the member flagged, resume hands it back unflagged, and both are audited', async () => {
		const recording: ProxyRecording = { republished: [], pinReadsSuspension: true }
		const { deps, audits } = await proxyHarness(recording)

		const suspended = await call(deps, 'suspend')
		expect(suspended.status).toBe(200)
		expect(suspended.body).toMatchObject({ appId: APP, env: ENV, suspendedAt: expect.any(Number) })
		expect(suspendedOf(recording.republished.at(-1))).toEqual([['notes@prod', true]])

		const resumed = await call(deps, 'resume')
		expect(resumed.status).toBe(200)
		expect(resumed.body.suspendedAt).toBeUndefined()
		expect(suspendedOf(recording.republished.at(-1))).toEqual([['notes@prod', undefined]])
		const stored = await deps.repositories.registry.getAppEnv(APP, ENV)
		expect(stored).toMatchObject({ suspended_at: null, suspended_from_mode: null })

		expect(audits.map((event) => [event.action, event.resourceType, event.resourceId, event.metadata])).toEqual([
			['app.env.suspend', 'app_env', 'notes/prod', { namespaceId: 'apps-prod' }],
			['app.env.resume', 'app_env', 'notes/prod', { namespaceId: 'apps-prod' }],
		])
	})

	test('a repeated suspend republishes again and keeps the time it was first suspended', async () => {
		const recording: ProxyRecording = { republished: [], pinReadsSuspension: true }
		const { deps } = await proxyHarness(recording)
		const first = await call(deps, 'suspend')
		const again = await call(deps, 'suspend')
		expect(again.body.suspendedAt).toBe(first.body.suspendedAt)
		expect(recording.republished).toHaveLength(2)
	})

	test('a namespace another operation holds is no failure: the reconcile its republish queued publishes the suspension after it', async () => {
		const recording: ProxyRecording = { republished: [], pinReadsSuspension: true }
		const { deps, audits } = await proxyHarness(recording)
		const held = await acquireLease(makeFakeLock(deps.repositories), namespaceLeaseKey('apps-prod'))
		if (held === null) throw new Error('the namespace lease is free in a fresh harness')

		const suspended = await call(deps, 'suspend')

		expect(suspended.status).toBe(200)
		expect(suspended.body.suspendedAt).toEqual(expect.any(Number))
		expect(recording.republished).toEqual([])
		expect(await deps.repositories.registry.getDeploymentNamespace('apps-prod')).toMatchObject({ state: 'pending' })
		expect(audits.map((event) => event.action)).toEqual(['app.env.suspend'])
		await held.release()
	})

	test('a republish that fails is still a 502, with the suspension recorded for the reconcile', async () => {
		const recording: ProxyRecording = { republished: [], pinReadsSuspension: true }
		const { deps } = await proxyHarness(recording)
		const failing: ControlRpcDeps = { ...deps, namespaceProxyChanged: () => Promise.reject(new Error('the proxy build was refused')) }

		const suspended = await call(failing, 'suspend')

		expect(suspended.status).toBe(502)
		expect(suspended.body.error).toContain('apps-prod')
		expect(await deps.repositories.registry.getAppEnv(APP, ENV)).toMatchObject({ suspended_at: expect.any(Number) })
	})

	test('a namespace pinned to an older proxy is refused with the re-pin, before anything is written, republished or audited', async () => {
		const recording: ProxyRecording = { republished: [], pinReadsSuspension: false }
		const { deps, audits } = await proxyHarness(recording)

		const refused = await call(deps, 'suspend')
		expect(refused.status).toBe(409)
		expect(refused.body.error).toContain('fabrika control namespaces update --namespace=apps-prod --proxy-source=current')
		expect(await deps.repositories.registry.getAppEnv(APP, ENV)).toMatchObject({ suspended_at: null })
		expect(recording.republished).toEqual([])
		expect(audits).toEqual([])
	})

	test('a suspended environment cannot move to another namespace, whose pinned proxy may not read the flag', async () => {
		const recording: ProxyRecording = { republished: [], pinReadsSuspension: true }
		const { deps } = await proxyHarness(recording)
		const stored = await deps.repositories.registry.getAppEnv(APP, ENV)
		if (stored === null) throw new Error('the environment is missing')
		const move = rpcRequest('apps.environments.put', {
			...TARGET,
			environment: {
				namespaceId: 'apps-other',
				domain: stored.domain,
				target: parsedJson(stored.provider_target_json),
				artifact: parsedJson(stored.provider_artifact_json),
			},
		})
		expect((await call(deps, 'suspend')).status).toBe(200)

		const refused = await rpcResult(move, deps)
		expect(refused.status).toBe(409)
		expect(answerSchema.parse(await refused.json()).error).toContain('is suspended; resume it before it changes deployment namespace')
		expect(await deps.repositories.registry.getAppEnv(APP, ENV)).toMatchObject({ namespace_id: 'apps-prod' })
	})

	test('app.manage on another app cannot suspend this one', async () => {
		const recording: ProxyRecording = { republished: [], pinReadsSuspension: true }
		const { deps } = await proxyHarness(recording)
		const scoped = { ...deps, auth: authWithPermissions([{ action: CONTROL_ACTIONS.APP_MANAGE, scope: { type: 'app', value: 'other' } }]) }

		expect((await call(scoped, 'suspend')).status).toBe(403)
		expect(recording.republished).toEqual([])
	})
})

describe("through the environment's object", () => {
	test('suspend closes an open object and resume opens it again, both audited with their operation', async () => {
		const { deps, audits, object } = await objectHarness()

		const suspended = await call(deps, 'suspend')
		expect(suspended.status).toBe(200)
		expect(suspended.body).toMatchObject({ suspendedAt: expect.any(Number) })
		expect(object.modes).toEqual(['closed'])
		expect(await deps.repositories.registry.getAppEnv(APP, ENV)).toMatchObject({ suspended_from_mode: 'open' })

		const resumed = await call(deps, 'resume')
		expect(resumed.status).toBe(200)
		expect(resumed.body.suspendedAt).toBeUndefined()
		expect(object.modes).toEqual(['closed', 'open'])

		expect(audits.map((event) => [event.action, event.metadata])).toEqual([
			['app.env.suspend', { mode: 'closed', operationId: expect.any(String), state: 'succeeded' }],
			['app.env.resume', { mode: 'open', operationId: expect.any(String), state: 'succeeded' }],
		])
	})

	test('resume returns a read-only object to read-only, not to open', async () => {
		const { deps, object, lock } = await objectHarness()
		await startMaintenance({ repositories: deps.repositories, lock, ops: object }, { ...TARGET, mode: 'read-only', actor: 'user:test' })

		expect((await call(deps, 'suspend')).status).toBe(200)
		expect((await call(deps, 'resume')).status).toBe(200)
		expect(object.modes).toEqual(['read-only', 'closed', 'read-only'])
	})

	test('an object already closed by maintenance is refused, and nothing is recorded', async () => {
		const { deps, audits, object, lock } = await objectHarness()
		await startMaintenance({ repositories: deps.repositories, lock, ops: object }, { ...TARGET, mode: 'closed', actor: 'user:test' })

		const refused = await call(deps, 'suspend')
		expect(refused.status).toBe(409)
		expect(refused.body.error).toContain('already in maintenance `closed`')
		expect(await deps.repositories.registry.getAppEnv(APP, ENV)).toMatchObject({ suspended_at: null })
		expect(audits).toEqual([])
	})

	test('a suspend the deploy lease refuses leaves no record behind', async () => {
		const { deps, object, lock } = await objectHarness()
		expect(await lock.acquire(runLeaseKey(APP, ENV), 'a-running-deploy', 60_000)).toBe(true)

		expect((await call(deps, 'suspend')).status).toBe(409)
		expect(await deps.repositories.registry.getAppEnv(APP, ENV)).toMatchObject({ suspended_at: null, suspended_from_mode: null })
		expect(object.modes).toEqual([])
	})

	test('an environment on Postgres through Hyperdrive, where the provider has no switch, is refused in its own words, before anything is recorded or sent', async () => {
		// A provider without a switch for it.
		const { deps, audits, object } = await objectHarness()
		await publishPostgres(deps)

		const refused = await call(deps, 'suspend')
		expect(refused.status).toBe(409)
		expect(refused.body.error).toBe(OPERATOR_DATABASE_SUSPENSION)
		expect(refused.body.error).not.toContain('needs a domain')
		expect(await deps.repositories.registry.getAppEnv(APP, ENV)).toMatchObject({ suspended_at: null, suspended_from_mode: null })
		expect(object.modes).toEqual([])
		expect(audits).toEqual([])

		// Protected, where the suspension would wait for a person: refused when it is asked for, too.
		await fixtureProtect(deps.repositories.registry, makeFakeLock(deps.repositories), TARGET, true, Date.now, storedPolicy(STRICT_POLICY))
		const asked = await call(keyOf(deps, audits), 'suspend')
		expect(asked.status).toBe(409)
		expect(asked.body.error).toBe(OPERATOR_DATABASE_SUSPENSION)
		expect(object.modes).toEqual([])
	})

	test('resume of an environment that is not suspended is refused', async () => {
		const { deps, object } = await objectHarness()
		expect((await call(deps, 'resume')).status).toBe(409)
		expect(object.modes).toEqual([])
	})
})

/** Publishes the notes contract on Postgres through Hyperdrive, as a run that read the storage from the config does. */
async function publishPostgres(deps: ControlRpcDeps): Promise<void> {
	await harnessDatabase(deps.repositories).prepare(
		'UPDATE app_envs SET published_run_id = ?, published_snapshot_json = ? WHERE app_id = ? AND env = ?',
	)
		.bind(POSTGRES_RUN_ID, POSTGRES_SNAPSHOT, APP, ENV).run()
}

/** An environment on Postgres through Hyperdrive whose provider has a switch for it, beside an object it never touches. */
async function switchHarness() {
	const harness = await objectHarness()
	const toggle = new FakeSwitch()
	const deps: ControlRpcDeps = { ...harness.deps, provider: { ...fakeControlProvider, suspension: toggle.suspension } }
	await publishPostgres(deps)
	return { ...harness, deps, toggle }
}

/**
 * A second actor on the same database, whose request stops on its way to the environment's lease: it has read the
 * environment and holds nothing yet, as a request does whose lease query is slow. `arrived` settles once it is there,
 * and `enter` lets it go on to the real lease, with whatever the other actor did meanwhile already committed.
 */
function slowActor(deps: ControlRpcDeps, lock: DeployLocks) {
	const arrived = Promise.withResolvers<void>()
	const entered = Promise.withResolvers<void>()
	const slow: DeployLocks = {
		acquire: async (key, holder, ttlMs) => {
			arrived.resolve()
			await entered.promise
			return lock.acquire(key, holder, ttlMs)
		},
		renew: (key, holder, ttlMs) => lock.renew(key, holder, ttlMs),
		release: (key, holder) => lock.release(key, holder),
	}
	return { deps: { ...deps, lock: slow }, arrived: arrived.promise, enter: () => entered.resolve() }
}

/** The environment's lease runs out, as it does for a Control that stalls past its TTL. */
async function expireLease(deps: ControlRpcDeps): Promise<void> {
	await harnessDatabase(deps.repositories).prepare('UPDATE deploy_locks SET expires_at = 0 WHERE lock_key = ?').bind(runLeaseKey(APP, ENV)).run()
}

/** `deps` whose provider sets its switch and runs `meanwhile` before Control hears of it. */
function stallingAfterSet(deps: ControlRpcDeps, meanwhile: () => Promise<void>): ControlRpcDeps {
	const suspension = deps.provider.suspension
	if (suspension === undefined) throw new Error('the provider has no switch')
	return {
		...deps,
		provider: {
			...deps.provider,
			suspension: {
				...suspension,
				set: async (input) => {
					const answer = await suspension.set(input)
					await meanwhile()
					return answer
				},
			},
		},
	}
}

describe('two people suspending and resuming at once', () => {
	/** What Control records and what the Worker holds, which must agree once both actors are done. */
	const state = async (deps: ControlRpcDeps, toggle: FakeSwitch) => ({
		recorded: (await deps.repositories.registry.getAppEnv(APP, ENV))?.suspended_at !== null,
		holds: toggle.holds,
	})

	test('a repeated suspend overtaken by a resume suspends again with a record, and the environment can be resumed', async () => {
		const { deps, lock, toggle } = await switchHarness()
		expect((await call(deps, 'suspend')).status).toBe(200)

		const second = slowActor(deps, lock)
		const repeated = call(second.deps, 'suspend')
		await second.arrived
		expect((await call(deps, 'resume')).status).toBe(200)
		second.enter()

		const answer = await repeated
		expect(answer.status).toBe(200)
		expect(answer.body.suspendedAt).toEqual(expect.any(Number))
		expect(toggle.sets).toEqual([true, false, true])
		expect(await state(deps, toggle)).toEqual({ recorded: true, holds: true })
		expect((await call(deps, 'resume')).status).toBe(200)
		expect(await state(deps, toggle)).toEqual({ recorded: false, holds: false })
	})

	test('a resume overtaken by a resume and a new suspension clears the record it finds, never the switch alone', async () => {
		const { deps, lock, toggle } = await switchHarness()
		// Suspended long ago, so the new suspension below has a time of its own.
		await deps.repositories.registry.setAppEnvSuspension(APP, ENV, { at: 100, fromMode: null }, null)
		toggle.holds = true

		const second = slowActor(deps, lock)
		const resumed = call(second.deps, 'resume')
		await second.arrived
		expect((await call(deps, 'resume')).status).toBe(200)
		expect((await call(deps, 'suspend')).status).toBe(200)
		second.enter()

		const answer = await resumed
		expect(answer.status).toBe(200)
		expect(answer.body.suspendedAt).toBeUndefined()
		expect(await state(deps, toggle)).toEqual({ recorded: false, holds: false })
	})

	test.each(['suspended before', 'without a record'])(
		'a resume that loses its lease once the switch is cleared leaves the record of the suspension that took it over (%s)',
		async (found) => {
			const { deps, toggle } = await switchHarness()
			if (found === 'suspended before') expect((await call(deps, 'suspend')).status).toBe(200)
			else toggle.holds = true

			// Control stalls with the provider's answer until the lease runs out, and another Control suspends meanwhile.
			const stalled = stallingAfterSet(deps, async () => {
				await expireLease(deps)
				expect((await call(deps, 'suspend')).status).toBe(200)
			})
			expect((await call(stalled, 'resume')).status).not.toBe(200)

			expect(await state(deps, toggle)).toEqual({ recorded: true, holds: true })
			// What the operator sees is what they can undo.
			expect((await call(deps, 'resume')).status).toBe(200)
			expect(await state(deps, toggle)).toEqual({ recorded: false, holds: false })
		},
	)

	test('a suspend that lost its lease before its record records nothing over the resume that took it over', async () => {
		const { deps, lock, toggle } = await switchHarness()
		// The lease is granted, and its row expires before the call goes on.
		const late: DeployLocks = {
			acquire: async (key, holder, ttlMs) => {
				const granted = await lock.acquire(key, holder, ttlMs)
				await expireLease(deps)
				return granted
			},
			renew: (key, holder, ttlMs) => lock.renew(key, holder, ttlMs),
			release: (key, holder) => lock.release(key, holder),
		}
		expect((await call({ ...deps, lock: late }, 'suspend')).status).not.toBe(200)
		expect(toggle.sets).toEqual([])
		expect(await state(deps, toggle)).toEqual({ recorded: false, holds: false })
	})

	test('a key whose resume waited while the environment became protected is refused, and nothing changes', async () => {
		const { deps, audits, lock, toggle } = await switchHarness()
		await fixtureProtect(deps.repositories.registry, lock, TARGET, false)
		expect((await call(deps, 'suspend')).status).toBe(200)
		const second = slowActor(keyOf(deps, audits), lock)
		const resumed = call(second.deps, 'resume')
		await second.arrived
		await dataOff(deps)
		second.enter()

		const refused = await resumed
		expect(refused.status).toBe(403)
		expect(refused.body.error).toContain(RESUME_REFUSAL)
		expect(await state(deps, toggle)).toEqual({ recorded: true, holds: true })
	})

	test('a suspend overtaken by a deploy that moved the environment off Postgres sets no switch and records nothing', async () => {
		const { deps, lock, toggle } = await switchHarness()
		const second = slowActor(deps, lock)
		const suspended = call(second.deps, 'suspend')
		await second.arrived
		// The publication of a commit without `database`, which an environment no run deployed may still take.
		const { storage: _storage, provisioningSecret: _secret, ...sqlite } = snapshotSchema.parse(JSON.parse(POSTGRES_SNAPSHOT))
		await harnessDatabase(deps.repositories).prepare('UPDATE app_envs SET published_snapshot_json = ? WHERE app_id = ? AND env = ?')
			.bind(JSON.stringify(sqlite), APP, ENV).run()
		second.enter()

		const refused = await suspended
		expect(refused.status).toBe(409)
		expect(refused.body.error).toContain('changed since this was asked')
		expect(toggle.sets).toEqual([])
		expect(await state(deps, toggle)).toEqual({ recorded: false, holds: false })
	})
})

describe("with the provider's switch (Postgres through Hyperdrive)", () => {
	test('suspend records it and sets the switch, resume clears both, each audited with the version the provider confirmed', async () => {
		const { deps, audits, object, toggle } = await switchHarness()

		const suspended = await call(deps, 'suspend')
		expect(suspended.status).toBe(200)
		expect(suspended.body).toMatchObject({ suspendedAt: expect.any(Number) })
		expect(toggle.sets).toEqual([true])
		expect(toggle.holds).toBe(true)
		// No maintenance mode to return to: the object was never asked anything.
		expect(await deps.repositories.registry.getAppEnv(APP, ENV)).toMatchObject({ suspended_at: expect.any(Number), suspended_from_mode: null })
		expect(object.modes).toEqual([])

		// A repeated suspend is a retry: it sets the switch again and keeps the time it was first suspended.
		const first = (await deps.repositories.registry.getAppEnv(APP, ENV))?.suspended_at
		expect((await call(deps, 'suspend')).status).toBe(200)
		expect((await deps.repositories.registry.getAppEnv(APP, ENV))?.suspended_at).toBe(first)

		const resumed = await call(deps, 'resume')
		expect(resumed.status).toBe(200)
		expect(resumed.body.suspendedAt).toBeUndefined()
		expect(toggle.sets).toEqual([true, true, false])
		expect(toggle.holds).toBe(false)
		expect(object.modes).toEqual([])

		expect(audits.map((event) => [event.action, event.metadata])).toEqual([
			['app.env.suspend', { switch: 'FABRIKA_SUSPENDED', version: 'v1' }],
			['app.env.suspend', { switch: 'FABRIKA_SUSPENDED', version: 'v2' }],
			['app.env.resume', { switch: 'FABRIKA_SUSPENDED', version: 'v3' }],
		])
	})

	test('a switch the provider does not confirm is a 502 with the suspension recorded; a retry confirms it', async () => {
		const { deps, audits, toggle } = await switchHarness()
		toggle.interrupt = 'before'

		const unconfirmed = await call(deps, 'suspend')
		expect(unconfirmed.status).toBe(502)
		expect(unconfirmed.body.error).toContain('may still serve; suspend again, or resume')
		expect(await deps.repositories.registry.getAppEnv(APP, ENV)).toMatchObject({ suspended_at: expect.any(Number) })
		expect(audits.map((event) => [event.action, event.metadata])).toEqual([['app.env.suspend', { switch: 'FABRIKA_SUSPENDED', version: null }]])

		expect((await call(deps, 'suspend')).status).toBe(200)
		expect(toggle.holds).toBe(true)

		// A resume whose clearing is not confirmed keeps the record, so a retry still knows to clear the switch.
		toggle.interrupt = 'after'
		const stillOffline = await call(deps, 'resume')
		expect(stillOffline.status).toBe(502)
		expect(stillOffline.body.error).toContain('resume again')
		expect(await deps.repositories.registry.getAppEnv(APP, ENV)).toMatchObject({ suspended_at: expect.any(Number) })
		expect((await call(deps, 'resume')).status).toBe(200)
		expect(await deps.repositories.registry.getAppEnv(APP, ENV)).toMatchObject({ suspended_at: null })
	})

	test('resume clears a switch Control has no record of, as a rollback of the platform leaves it, and refuses only where none is set', async () => {
		const { deps, audits, toggle } = await switchHarness()
		expect((await call(deps, 'suspend')).status).toBe(200)
		// A Control from before the switch resumes such an environment by clearing its record alone (`v0.9.0-dev.112`).
		const recorded = (await deps.repositories.registry.getAppEnv(APP, ENV))?.suspended_at ?? null
		expect(await deps.repositories.registry.setAppEnvSuspension(APP, ENV, null, recorded)).not.toBeNull()
		expect(toggle.holds).toBe(true)

		// The provider cannot say: nothing is changed, and it is not reported as an environment that serves.
		toggle.unreadable = true
		const unread = await call(deps, 'resume')
		expect(unread.status).toBe(502)
		expect(unread.body.error).toContain('did not say whether its Worker holds FABRIKA_SUSPENDED: nothing was changed')
		expect(toggle.sets).toEqual([true])

		// Cut off once the switch was written: the suspension is on the record again, so the retry finishes the clearing.
		toggle.interrupt = 'after'
		expect((await call(deps, 'resume')).status).toBe(502)
		expect(toggle.holds).toBe(false)
		expect((await deps.repositories.registry.getAppEnv(APP, ENV))?.suspended_at).toEqual(expect.any(Number))

		const resumed = await call(deps, 'resume')
		expect(resumed.status).toBe(200)
		expect(resumed.body.suspendedAt).toBeUndefined()
		expect(toggle.sets).toEqual([true, false, false])
		expect(toggle.holds).toBe(false)
		expect(await deps.repositories.registry.getAppEnv(APP, ENV)).toMatchObject({ suspended_at: null })
		expect(audits.map((event) => [event.action, event.metadata])).toEqual([
			['app.env.suspend', { switch: 'FABRIKA_SUSPENDED', version: 'v1' }],
			['app.env.resume', { switch: 'FABRIKA_SUSPENDED', version: null }],
			['app.env.resume', { switch: 'FABRIKA_SUSPENDED', version: 'v3' }],
		])

		const serving = await call(deps, 'resume')
		expect(serving.status).toBe(409)
		expect(serving.body.error).toContain('is not suspended')
		expect(toggle.sets).toEqual([true, false, false])
	})

	test("the provider's refusal (the application's release) is a 409 before anything is recorded or set", async () => {
		const { deps, audits, toggle } = await switchHarness()
		toggle.refusal = "the environment's application pins @fabrika/app 0.9.0-dev.90, whose Worker reads no FABRIKA_SUSPENDED"

		const refused = await call(deps, 'suspend')
		expect(refused.status).toBe(409)
		expect(refused.body.error).toBe(toggle.refusal)
		expect(await deps.repositories.registry.getAppEnv(APP, ENV)).toMatchObject({ suspended_at: null })
		expect(toggle.sets).toEqual([])
		expect(audits).toEqual([])
	})

	test('a deploy holding the lease, or a run still running, refuses it before anything is recorded or set', async () => {
		const { deps, toggle, lock } = await switchHarness()
		expect(await lock.acquire(runLeaseKey(APP, ENV), 'a-running-deploy', 60_000)).toBe(true)
		expect((await call(deps, 'suspend')).status).toBe(409)
		await lock.release(runLeaseKey(APP, ENV), 'a-running-deploy')

		// A run its holder left running (a Control restart) may still be writing the Worker.
		await deps.repositories.runs.createRun({
			id: '01920000-0000-7000-8000-0000000000bb',
			appId: APP,
			env: ENV,
			ref: 'refs/heads/main',
			trigger: 'manual',
			actor: 'user:test',
		})
		const holder = 'a-run'
		expect(await lock.acquire(runLeaseKey(APP, ENV), holder, 60_000)).toBe(true)
		expect(await deps.repositories.runs.markRunStarted('01920000-0000-7000-8000-0000000000bb', 'logs/run', { holder, nowMs: Date.now() })).toBe(true)
		await lock.release(runLeaseKey(APP, ENV), holder)
		const running = await call(deps, 'suspend')
		expect(running.status).toBe(409)
		expect(running.body.error).toContain('still running')

		expect(await deps.repositories.registry.getAppEnv(APP, ENV)).toMatchObject({ suspended_at: null })
		expect(toggle.sets).toEqual([])
	})

	test('a key cannot resume a protected environment; a person resumes it and the switch is cleared', async () => {
		const { deps, audits, toggle } = await switchHarness()
		await dataOff(deps)
		const key = keyOf(deps, audits)

		expect((await call(key, 'suspend')).status).toBe(200)
		const refused = await call(key, 'resume')
		expect(refused.status).toBe(403)
		expect(refused.body.error).toContain(RESUME_REFUSAL)
		expect(toggle.holds).toBe(true)

		expect((await call(deps, 'resume')).status).toBe(200)
		expect(toggle.sets).toEqual([true, false])
	})
})

describe('resuming a protected environment', () => {
	test('behind a namespace proxy a key suspends but cannot resume, and a person resumes, audited', async () => {
		const recording: ProxyRecording = { republished: [], pinReadsSuspension: true }
		const { deps, audits } = await proxyHarness(recording)
		await dataOff(deps)
		const key = keyOf(deps, audits)

		expect((await call(key, 'suspend')).status).toBe(200)
		const refused = await call(key, 'resume')
		expect(refused.status).toBe(403)
		expect(refused.body.error).toContain(RESUME_REFUSAL)
		expect(await deps.repositories.registry.getAppEnv(APP, ENV)).toMatchObject({ suspended_at: expect.any(Number) })
		expect(recording.republished).toHaveLength(1)

		expect((await call(deps, 'resume')).status).toBe(200)
		expect(await deps.repositories.registry.getAppEnv(APP, ENV)).toMatchObject({ suspended_at: null })
		expect(audits.map((event) => [event.action, event.metadata])).toEqual([
			['app.env.suspend', { namespaceId: 'apps-prod' }],
			['app.env.resume', { namespaceId: 'apps-prod' }],
		])
	})

	test("through the environment's object a key cannot resume and the object stays closed; a person resumes, audited", async () => {
		const { deps, audits, object } = await objectHarness()
		await dataOff(deps)
		const key = keyOf(deps, audits)

		expect((await call(key, 'suspend')).status).toBe(200)
		const refused = await call(key, 'resume')
		expect(refused.status).toBe(403)
		expect(refused.body.error).toContain(RESUME_REFUSAL)
		expect(object.modes).toEqual(['closed'])

		expect((await call(deps, 'resume')).status).toBe(200)
		expect(object.modes).toEqual(['closed', 'open'])
		expect(audits.map((event) => [event.action, event.metadata])).toEqual([
			['app.env.suspend', { mode: 'closed', operationId: expect.any(String), state: 'succeeded' }],
			['app.env.resume', { mode: 'open', operationId: expect.any(String), state: 'succeeded' }],
		])
	})

	test("a key cannot open a suspended protected environment's object through a data operation; it may keep it closed", async () => {
		const { deps, audits, object } = await objectHarness()
		await dataOff(deps)
		const key = keyOf(deps, audits)
		const asked = async (auth: ControlRpcDeps, procedure: string, input: Record<string, unknown>) => {
			const response = await rpcResult(rpcRequest(procedure, { ...TARGET, ...input }), auth, { consoleOrigin: 'https://control.test' })
			return { status: response.status, body: answerSchema.parse(await response.json()) }
		}
		const refusal = 'environment `prod` is protected and suspended: only a person in the console starts a data operation'

		expect((await call(key, 'suspend')).status).toBe(200)
		for (const mode of ['open', 'read-only', 'inspect']) {
			const opened = await asked(key, 'data.start', { kind: 'maintenance', mode })
			expect(opened.status).toBe(403)
			expect(opened.body.error).toContain(refusal)
		}
		const restored = await asked(key, 'data.start', { kind: 'restore', at: '2026-11-01T00:00:00Z' })
		expect(restored.status).toBe(403)
		const recovered = await asked(key, 'data.recover', { operationId: 'any', resolution: 'open' })
		expect(recovered.status).toBe(403)
		expect(recovered.body.error).toContain(refusal)
		expect(object.modes).toEqual(['closed'])

		expect((await asked(key, 'data.start', { kind: 'maintenance', mode: 'closed' })).status).toBe(200)
		expect((await asked(deps, 'data.start', { kind: 'maintenance', mode: 'open' })).status).toBe(200)
		expect(object.modes).toEqual(['closed', 'closed', 'open'])
	})

	test("a person's own key is a key: with a bearer, the person cannot resume a protected environment", async () => {
		const { deps, object } = await objectHarness()
		expect((await call(deps, 'suspend')).status).toBe(200)
		const request = rpcRequest('apps.environments.resume', TARGET)
		const headers = new Headers(request.headers)
		headers.set('Authorization', 'Bearer px_test')
		// Under the default `data: person` the bearer's resume waits for a person as a request; nothing resumes.
		const response = await rpcResult(new Request(request, { headers }), deps, { consoleOrigin: 'https://control.test' })
		expect(response.status).toBe(409)
		expect(await deps.repositories.registry.getAppEnv(APP, ENV)).toMatchObject({ suspended_at: expect.any(Number) })
		await dataOff(deps)
		const refused = await rpcResult(new Request(request, { headers }), deps, { consoleOrigin: 'https://control.test' })
		expect(refused.status).toBe(403)
		expect(object.modes).toEqual(['closed'])
	})

	test('a key resumes an unprotected environment', async () => {
		const { deps, audits, object } = await objectHarness()
		expect((await fixtureProtect(deps.repositories.registry, makeFakeLock(deps.repositories), TARGET, false))?.protected).toBe(0)
		const key = keyOf(deps, audits)

		expect((await call(key, 'suspend')).status).toBe(200)
		expect((await call(key, 'resume')).status).toBe(200)
		expect(object.modes).toEqual(['closed', 'open'])
	})
})

describe('the suspension record', () => {
	test('of two concurrent writers only the first records it, and a clear holding a stale record changes nothing', async () => {
		const { db } = createHarness()
		await db.registry.createApp({ id: APP, repoUrl: 'github.com/acme/notes' })
		await db.registry.upsertAppEnv(providerEnvironment(APP, ENV, { domain: 'notes.example.com' }))

		expect(await db.registry.setAppEnvSuspension(APP, ENV, { at: 100, fromMode: 'read-only' }, null)).toMatchObject({ suspended_at: 100 })
		expect(await db.registry.setAppEnvSuspension(APP, ENV, { at: 100, fromMode: 'open' }, null)).toBeNull()
		expect(await db.registry.setAppEnvSuspension(APP, ENV, null, 99)).toBeNull()
		expect(await db.registry.getAppEnv(APP, ENV)).toMatchObject({ suspended_at: 100, suspended_from_mode: 'read-only' })

		expect(await db.registry.setAppEnvSuspension(APP, ENV, null, 100)).toMatchObject({ suspended_at: null, suspended_from_mode: null })
	})
})
