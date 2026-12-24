// Namespace provisioning as a QUEUED job (backlog 74). The request used to run the whole provider
// mutation — minutes of project import, proxy build and subdomain publication — inside the HTTP call,
// so the caller always received a gateway timeout and the row was left `failed` whenever control's own
// wait was cut short, even though the provider had checkpointed real progress.
//
// What is proven here: the request answers before the provider is touched, the work finishes with
// nobody attached, and a redelivered message never re-runs finished work.

import type { AuthContext } from '@fabrika/auth'
import { SqlDeployLocks, uuidv7 } from '@fabrika/platform'
import type { ControlProvider, ProviderDeploymentNamespace, ProviderEnvelope } from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import { type NamespaceJobDeps, republishNamespace, runNamespaceJob } from '../api/namespaces'
import { decodeControlJobMessage, runControlJob } from '../consumer'
import type { Env } from '../env'
import { acquireLease, runLeaseKey } from '../lease'
import { type ControlJobMessage, MAX_RUN_RESTARTS, type NamespaceJobMessage, type PullRequestAccessJobMessage } from '../run-lifecycle'
import type { ControlRpcDeps } from '../services'
import { createHarness, type Harness } from './helpers/harness'
import { heldLeases, makeFakeLock } from './helpers/lock'
import { providerEnvironment } from './helpers/provider'
import { rpcRequest, rpcResult } from './helpers/rpc'

const target = (phase: string): ProviderEnvelope => ({ provider: 'harbor', version: 1, payload: { phase } })

const withTarget = (namespace: ProviderDeploymentNamespace, nextTarget: ProviderEnvelope): ProviderDeploymentNamespace => ({
	id: namespace.id,
	env: namespace.env,
	...(namespace.exclusiveAppId === undefined ? {} : { exclusiveAppId: namespace.exclusiveAppId }),
	target: nextTarget,
})

interface Recording {
	provisions: string[]
	reconciles: string[]
	/** The signal each provider call received — a request's signal would be aborted by a lost caller. */
	signals: AbortSignal[]
	/** The target each provider call started from, so a resumed job can be told from a fresh one. */
	seen: ProviderEnvelope[]
	/** Held open to keep a mutation in flight while the test looks at the world around it. */
	gate: Promise<void> | null
	entered: () => void
	fail: boolean
}

function recording(): Recording {
	return { provisions: [], reconciles: [], signals: [], seen: [], gate: null, entered: () => {}, fail: false }
}

function namespacedProvider(record: Recording): ControlProvider {
	const run = async (
		input: { namespace: ProviderDeploymentNamespace; signal: AbortSignal; events: { checkpoint(n: ProviderDeploymentNamespace): Promise<void> } },
	): Promise<ProviderDeploymentNamespace> => {
		record.signals.push(input.signal)
		record.seen.push(input.namespace.target)
		record.entered()
		const checkpoint = withTarget(input.namespace, target('checkpoint'))
		await input.events.checkpoint(checkpoint)
		if (record.gate !== null) await record.gate
		if (record.fail) throw new Error('provider details must not escape')
		return withTarget(checkpoint, target('ready'))
	}
	return {
		id: 'harbor',
		normalizeRegistration: (input) => input,
		deploy: () => Promise.resolve({ state: 'succeeded' }),
		namespaces: {
			normalize: (namespace) => namespace,
			namespaceResourceClaims: () => ['service:proxy'],
			registrationResourceClaims: (registration) => [`service:${registration.app.id}`],
			provision(input) {
				record.provisions.push(input.namespace.id)
				return run(input)
			},
			reconcile(input) {
				record.reconciles.push(input.namespace.id)
				return run(input)
			},
		},
	}
}

const auth = (): AuthContext => ({
	ok: true,
	principal: { id: 'operator', type: 'user', label: 'operator@test' },
	can: () => true,
	scopedTo: () => null,
	audit: () => Promise.resolve(),
})

function apiDeps(harness: Harness, provider: ControlProvider, sent: ControlJobMessage[]): ControlRpcDeps {
	return {
		repositories: harness.repositories,
		auth: auth(),
		queue: {
			send(message) {
				sent.push(message)
				return Promise.resolve()
			},
		},
		logs: { get: () => Promise.resolve(null) },
		provider,
		cancelRun: () => Promise.resolve(),
	}
}

/** The runtime bag `runControlJob` composes from — enough of it for a job that never assembles a deploy. */
function jobEnv(harness: Harness, sent: ControlJobMessage[]): Env {
	return {
		DB: harness.d1,
		REPOSITORIES: harness.repositories,
		ASSETS: { fetch: () => Promise.resolve(new Response('dashboard')) },
		RUN_LOGS: { put: () => Promise.resolve(), get: () => Promise.resolve(null), delete: () => Promise.resolve() },
		DEPLOY_QUEUE: {
			send(message) {
				sent.push(message)
				return Promise.resolve()
			},
		},
		WAIT_UNTIL: () => {},
		ENVIRONMENT: 'local',
	}
}

function jobDeps(harness: Harness, provider: ControlProvider): NamespaceJobDeps {
	return { repositories: harness.repositories, provider, lock: makeFakeLock(harness.repositories) }
}

function queueInto(sent: ControlJobMessage[]): { send(message: ControlJobMessage): Promise<void> } {
	return {
		send(message) {
			sent.push(message)
			return Promise.resolve()
		},
	}
}

const provisionJob = (namespaceId: string): NamespaceJobMessage => ({ kind: 'namespace', namespaceId, mutation: 'provision' })

/** Round-trip the message through the wire so the decode boundary is part of every dispatch here. */
function decoded(message: ControlJobMessage): NamespaceJobMessage {
	const parsed: unknown = JSON.parse(JSON.stringify(message))
	const control = decodeControlJobMessage(parsed)
	if (control.kind !== 'namespace') throw new Error('expected a namespace job')
	return control
}

const createRequest = (signal: AbortSignal): Request =>
	rpcRequest('namespaces.create', { id: 'apps-prod', env: 'prod', target: target('requested') }, signal)

describe('namespace provisioning outlives the request that asked for it', () => {
	test('create answers while provisioning is still running, and finishes with no caller attached', async () => {
		const record = recording()
		let release = (): void => {}
		record.gate = new Promise<void>((resolve) => {
			release = resolve
		})
		let entered = (): void => {}
		const provisionEntered = new Promise<void>((resolve) => {
			entered = resolve
		})
		record.entered = entered
		const harness = createHarness()
		const provider = namespacedProvider(record)
		const sent: ControlJobMessage[] = []
		const deps = apiDeps(harness, provider, sent)
		const caller = new AbortController()

		const created = await rpcResult(createRequest(caller.signal), deps)

		// Answered inside the request, with the provider not yet asked for anything.
		expect(created.status).toBe(200)
		const body: { id: string; state: string } = await created.json()
		expect(body).toEqual(expect.objectContaining({ id: 'apps-prod', state: 'pending' }))
		expect(record.provisions).toEqual([])
		expect(sent).toEqual([provisionJob('apps-prod')])

		// The caller goes away: the tab closes, the CLI is killed, the balancer gives up.
		caller.abort()

		const job = runNamespaceJob(jobDeps(harness, provider), decoded(sent[0] ?? provisionJob('apps-prod')))
		await provisionEntered
		expect((await harness.repositories.registry.getDeploymentNamespace('apps-prod'))?.state).toBe('provisioning')
		expect(record.signals[0]?.aborted).toBe(false)
		release()

		expect(await job).toEqual({ namespaceId: 'apps-prod', status: 'ready' })
		// Returning the lease invalidates the invocation, even after a successful terminal checkpoint.
		expect(record.signals[0]?.aborted).toBe(true)
		const row = await harness.repositories.registry.getDeploymentNamespace('apps-prod')
		expect(row?.state).toBe('ready')
		expect(row?.last_error).toBeNull()
		expect(JSON.parse(row?.provider_target_json ?? '{}')).toEqual(target('ready'))
	})

	test('a redelivered job never re-runs a namespace that already settled', async () => {
		const record = recording()
		const harness = createHarness()
		const provider = namespacedProvider(record)
		const deps = jobDeps(harness, provider)
		await harness.repositories.registry.createDeploymentNamespace({
			id: 'apps-prod',
			env: 'prod',
			provider: 'harbor',
			exclusiveAppId: null,
			providerTargetJson: JSON.stringify(target('requested')),
		})

		expect(await runNamespaceJob(deps, provisionJob('apps-prod'))).toEqual({ namespaceId: 'apps-prod', status: 'ready' })
		expect(await runNamespaceJob(deps, provisionJob('apps-prod'))).toEqual({ namespaceId: 'apps-prod', status: 'skipped' })

		expect(record.provisions).toEqual(['apps-prod'])
	})

	test('a job for a failed, foreign, or vanished namespace is a no-op', async () => {
		const record = recording()
		const harness = createHarness()
		const deps = jobDeps(harness, namespacedProvider(record))
		await harness.repositories.registry.createDeploymentNamespace({
			id: 'failed-prod',
			env: 'prod',
			provider: 'harbor',
			exclusiveAppId: null,
			providerTargetJson: JSON.stringify(target('checkpoint')),
			state: 'failed',
			lastError: 'namespace provision failed',
		})
		await harness.repositories.registry.createDeploymentNamespace({
			id: 'foreign-prod',
			env: 'prod',
			provider: 'other',
			exclusiveAppId: null,
			providerTargetJson: JSON.stringify({ provider: 'other', version: 1, payload: {} }),
		})

		expect(await runNamespaceJob(deps, provisionJob('failed-prod'))).toEqual({ namespaceId: 'failed-prod', status: 'skipped' })
		expect(await runNamespaceJob(deps, provisionJob('foreign-prod'))).toEqual({ namespaceId: 'foreign-prod', status: 'skipped' })
		expect(await runNamespaceJob(deps, provisionJob('missing'))).toEqual({ namespaceId: 'missing', status: 'skipped' })

		expect(record.provisions).toEqual([])
		// A failure stays a failure: only an explicit reconcile re-enqueues it.
		expect((await harness.repositories.registry.getDeploymentNamespace('failed-prod'))?.last_error).toBe('namespace provision failed')
	})

	test('a namespace left provisioning by a crashed worker resumes from its checkpoint', async () => {
		const record = recording()
		const harness = createHarness()
		const provider = namespacedProvider(record)
		await harness.repositories.registry.createDeploymentNamespace({
			id: 'apps-prod',
			env: 'prod',
			provider: 'harbor',
			exclusiveAppId: null,
			providerTargetJson: JSON.stringify(target('checkpoint')),
			state: 'provisioning',
		})

		expect(await runNamespaceJob(jobDeps(harness, provider), provisionJob('apps-prod'))).toEqual({
			namespaceId: 'apps-prod',
			status: 'ready',
		})

		// The provider is handed the CHECKPOINT, which is what lets it resume instead of starting over.
		expect(record.seen).toEqual([target('checkpoint')])
		expect((await harness.repositories.registry.getDeploymentNamespace('apps-prod'))?.state).toBe('ready')
	})

	test("a logo IAM does not answer for publishes fabrika's mark and never fails the namespace (ADR-0066)", async () => {
		const record = recording()
		const harness = createHarness()
		const provider = namespacedProvider(record)
		const namespaces = provider.namespaces
		if (namespaces === undefined) throw new Error('test provider must support namespaces')
		const brands: unknown[] = []
		const reading: ControlProvider = {
			...provider,
			namespaces: {
				...namespaces,
				reconcile(input) {
					brands.push(input.brand)
					return namespaces.reconcile(input)
				},
			},
		}
		await harness.repositories.registry.createDeploymentNamespace({
			id: 'apps-prod',
			env: 'prod',
			provider: 'harbor',
			exclusiveAppId: null,
			providerTargetJson: JSON.stringify(target('checkpoint')),
			state: 'provisioning',
		})
		const deps: NamespaceJobDeps = { ...jobDeps(harness, reading), brand: { read: () => Promise.reject(new Error('IAM is unavailable')) } }

		expect(await runNamespaceJob(deps, { kind: 'namespace', namespaceId: 'apps-prod', mutation: 'reconcile' })).toEqual({
			namespaceId: 'apps-prod',
			status: 'ready',
		})
		expect(brands).toEqual([null])
		expect((await harness.repositories.registry.getDeploymentNamespace('apps-prod'))?.state).toBe('ready')
	})

	test('a provider refusal is a handled job, recorded on the row rather than thrown', async () => {
		const record = recording()
		record.fail = true
		const harness = createHarness()
		await harness.repositories.registry.createDeploymentNamespace({
			id: 'apps-prod',
			env: 'prod',
			provider: 'harbor',
			exclusiveAppId: null,
			providerTargetJson: JSON.stringify(target('requested')),
		})

		expect(await runNamespaceJob(jobDeps(harness, namespacedProvider(record)), provisionJob('apps-prod'))).toEqual({
			namespaceId: 'apps-prod',
			status: 'failed',
		})

		const row = await harness.repositories.registry.getDeploymentNamespace('apps-prod')
		expect(row?.state).toBe('failed')
		expect(row?.last_error).toBe('internal: namespace provision failed')
		expect(JSON.parse(row?.provider_target_json ?? '{}')).toEqual(target('checkpoint'))
	})

	test('a reconcile of a settling namespace requeues its state and enqueues, but never rewrites the checkpoint', async () => {
		const record = recording()
		const harness = createHarness()
		const provider = namespacedProvider(record)
		const sent: ControlJobMessage[] = []
		const deps = apiDeps(harness, provider, sent)
		// The state a worker leaves behind mid-flight: `provisioning`, with a checkpoint the job just wrote.
		await harness.repositories.registry.createDeploymentNamespace({
			id: 'apps-prod',
			env: 'prod',
			provider: 'harbor',
			exclusiveAppId: null,
			providerTargetJson: JSON.stringify(target('checkpoint')),
			state: 'provisioning',
		})

		const response = await rpcResult(rpcRequest('namespaces.reconcile', { namespaceId: 'apps-prod' }), deps)

		expect(response.status).toBe(200)
		const body: { state: string; target: ProviderEnvelope } = await response.json()
		expect(body.state).toBe('pending')
		// The request left the target alone: rewriting it here would roll back the in-flight job's checkpoint.
		const row = await harness.repositories.registry.getDeploymentNamespace('apps-prod')
		expect(row?.state).toBe('pending')
		expect(JSON.parse(row?.provider_target_json ?? '{}')).toEqual(target('checkpoint'))
		expect(body.target).toEqual(target('checkpoint'))
		expect(sent).toEqual([{ kind: 'namespace', namespaceId: 'apps-prod', mutation: 'reconcile' }])
	})

	test('a reconcile of a settled namespace re-queues it without touching its target', async () => {
		const record = recording()
		const harness = createHarness()
		const provider = namespacedProvider(record)
		const sent: ControlJobMessage[] = []
		const deps = apiDeps(harness, provider, sent)
		await harness.repositories.registry.createDeploymentNamespace({
			id: 'apps-prod',
			env: 'prod',
			provider: 'harbor',
			exclusiveAppId: null,
			providerTargetJson: JSON.stringify(target('ready')),
			state: 'failed',
			lastError: 'namespace provision failed',
		})

		const response = await rpcResult(rpcRequest('namespaces.reconcile', { namespaceId: 'apps-prod' }), deps)

		expect(response.status).toBe(200)
		const row = await harness.repositories.registry.getDeploymentNamespace('apps-prod')
		expect(row?.state).toBe('pending')
		expect(row?.last_error).toBeNull()
		expect(JSON.parse(row?.provider_target_json ?? '{}')).toEqual(target('ready'))
		expect(sent).toEqual([{ kind: 'namespace', namespaceId: 'apps-prod', mutation: 'reconcile' }])
	})

	test('a namespace that settles between the first read and the lease is skipped', async () => {
		const record = recording()
		const harness = createHarness()
		const provider = namespacedProvider(record)
		await harness.repositories.registry.createDeploymentNamespace({
			id: 'apps-prod',
			env: 'prod',
			provider: 'harbor',
			exclusiveAppId: null,
			providerTargetJson: JSON.stringify(target('requested')),
		})
		const lock = makeFakeLock(harness.repositories)
		const deps: NamespaceJobDeps = {
			repositories: harness.repositories,
			provider,
			lock: {
				renew: (key, holder, ttlMs) => lock.renew(key, holder, ttlMs),
				async acquire(key, holder, ttlMs) {
					// Another worker finished this namespace while we were waiting for the lease.
					expect(await runNamespaceJob(jobDeps(harness, namespacedProvider(recording())), provisionJob('apps-prod')))
						.toEqual({ namespaceId: 'apps-prod', status: 'ready' })
					return lock.acquire(key, holder, ttlMs)
				},
				release: (key, holder) => lock.release(key, holder),
			},
		}

		expect(await runNamespaceJob(deps, provisionJob('apps-prod'))).toEqual({ namespaceId: 'apps-prod', status: 'skipped' })

		expect(record.provisions).toEqual([])
		// The lease is still released, so the namespace is not wedged for the next job.
		expect(await heldLeases(harness.repositories)).toEqual([])
	})

	test('a contended namespace defers and comes back as a fresh message', async () => {
		const record = recording()
		const harness = createHarness()
		const provider = namespacedProvider(record)
		const sent: ControlJobMessage[] = []
		const env = jobEnv(harness, sent)
		await harness.repositories.registry.createDeploymentNamespace({
			id: 'apps-prod',
			env: 'prod',
			provider: 'harbor',
			exclusiveAppId: null,
			providerTargetJson: JSON.stringify(target('requested')),
		})
		// Another worker holds the namespace's lease, in the real lock table under the real key.
		expect(await new SqlDeployLocks(harness.d1).acquire('namespace:apps-prod', 'other-worker', 60_000)).toBe(true)

		const result = await runControlJob(env, provider, provisionJob('apps-prod'))

		expect(result).toEqual({ kind: 'namespace', namespaceId: 'apps-prod', status: 'deferred' })
		expect(sent).toEqual([provisionJob('apps-prod')])
		expect(record.provisions).toEqual([])
		expect((await harness.repositories.registry.getDeploymentNamespace('apps-prod'))?.state).toBe('pending')
	})

	test('one queue, two kinds: a payload without a kind still takes the deploy path', async () => {
		const harness = createHarness()
		const sent: ControlJobMessage[] = []

		expect(decodeControlJobMessage({ runId: 'run-1' })).toEqual({ runId: 'run-1' })
		expect(decodeControlJobMessage({ runId: 'run-1', dryRun: true })).toEqual({ runId: 'run-1', dryRun: true })
		// The data operation a deferred run waits for rides along; a malformed one is dropped, never the delivery.
		const operation = '01a237f8-507b-70c1-8ead-da3516d7a228'
		expect(decodeControlJobMessage({ runId: 'run-1', waitingOn: operation })).toEqual({ runId: 'run-1', waitingOn: operation })
		expect(decodeControlJobMessage({ runId: 'run-1', waitingOn: 'not an id' })).toEqual({ runId: 'run-1' })
		// A restart count rides along; a malformed one restarts nothing more, never drops the delivery.
		expect(decodeControlJobMessage({ runId: 'run-1', restarts: 1 })).toEqual({ runId: 'run-1', restarts: 1 })
		expect(decodeControlJobMessage({ runId: 'run-1', restarts: 'many' })).toEqual({ runId: 'run-1', restarts: MAX_RUN_RESTARTS })
		expect(decodeControlJobMessage({ kind: 'namespace', namespaceId: 'apps-prod', mutation: 'reconcile' })).toEqual({
			kind: 'namespace',
			namespaceId: 'apps-prod',
			mutation: 'reconcile',
		})
		const access: PullRequestAccessJobMessage = {
			kind: 'pull_request_access',
			connectionId: 'connection-a',
			installationId: 42,
			appId: 'notes',
			pullNumber: 7,
			headSha: 'a'.repeat(40),
			baseRef: 'main',
		}
		expect(decodeControlJobMessage(access)).toEqual(access)
		const rerun: PullRequestAccessJobMessage = { ...access, rerequested: true }
		expect(decodeControlJobMessage(rerun)).toEqual(rerun)
		expect(() => decodeControlJobMessage({ ...access, rerequested: false })).toThrow('pull request access job payload is invalid')
		expect(() => decodeControlJobMessage({ ...access, headSha: 'main' })).toThrow('pull request access job payload is invalid')
		expect(() => decodeControlJobMessage({ ...access, extra: true })).toThrow('pull request access job payload is invalid')
		expect(() => decodeControlJobMessage({ kind: 'sweep' })).toThrow('unknown kind')
		expect(() => decodeControlJobMessage({ kind: 'namespace', mutation: 'provision' })).toThrow('no namespaceId')
		expect(() => decodeControlJobMessage({ kind: 'namespace', namespaceId: '', mutation: 'reconcile' })).toThrow('no namespaceId')
		expect(() => decodeControlJobMessage({ kind: 'namespace', namespaceId: 'apps-prod' })).toThrow('no mutation')
		expect(() => decodeControlJobMessage({ kind: 'namespace', namespaceId: 'apps-prod', mutation: 'delete' })).toThrow('no mutation')

		expect(await runControlJob(jobEnv(harness, sent), namespacedProvider(recording()), { runId: 'missing' })).toEqual({
			kind: 'deploy',
			runId: 'missing',
			status: 'skipped',
		})
	})

	test('a deploy deferred for a backup that restricts writes is queued again with the backup it waits for', async () => {
		const harness = createHarness()
		const sent: ControlJobMessage[] = []
		await harness.repositories.registry.createApp({ id: 'notes', repoUrl: 'github.com/acme/notes' })
		await harness.repositories.registry.upsertAppEnv(providerEnvironment('notes', 'prod', { domain: 'notes.example.com' }))
		const lease = await acquireLease(new SqlDeployLocks(harness.d1), runLeaseKey('notes', 'prod'))
		if (lease === null) throw new Error('lease missing')
		const backup = uuidv7()
		const generation = await harness.repositories.dataOperations.allocateGeneration('notes', 'prod')
		await harness.repositories.dataOperations.create(
			{ id: backup, appId: 'notes', env: 'prod', kind: 'backup', step: 'backup', targetMode: 'read-only', generation, actor: 'user:test' },
			lease.fence(),
		)
		await lease.release()
		const runId = uuidv7()
		await harness.repositories.runs.createRun({ id: runId, appId: 'notes', env: 'prod', ref: 'refs/heads/main', trigger: 'webhook', actor: 'github' })

		expect(await runControlJob(jobEnv(harness, sent), namespacedProvider(recording()), { runId })).toEqual({
			kind: 'deploy',
			runId,
			status: 'deferred',
			waitingOn: backup,
		})
		expect(sent).toEqual([{ runId, waitingOn: backup }])
	})
})

describe('a namespace job or republish claims the resources of the targets it records', () => {
	const sandboxTarget = target('sandbox')
	/** A provider whose namespace adds `service:sandbox` once it records the sandbox target, at a checkpoint or as its result. */
	function sandboxProvider(via: 'checkpoint' | 'result'): ControlProvider {
		const run = async (
			input: { namespace: ProviderDeploymentNamespace; events: { checkpoint(n: ProviderDeploymentNamespace): Promise<void> } },
		): Promise<ProviderDeploymentNamespace> => {
			const next = withTarget(input.namespace, sandboxTarget)
			if (via === 'checkpoint') await input.events.checkpoint(next)
			return next
		}
		return {
			id: 'harbor',
			normalizeRegistration: (input) => input,
			deploy: () => Promise.resolve({ state: 'succeeded' }),
			namespaces: {
				normalize: (namespace) => namespace,
				namespaceResourceClaims: (namespace) =>
					JSON.stringify(namespace.target) === JSON.stringify(sandboxTarget) ? ['service:proxy', 'service:sandbox'] : ['service:proxy'],
				registrationResourceClaims: (registration) => [`service:${registration.app.id}`],
				provision: run,
				reconcile: run,
				republish: async (input) => ({ namespace: await run(input), settled: true }),
			},
		}
	}

	async function seed(harness: Harness, state: 'pending' | 'ready' = 'pending'): Promise<void> {
		await harness.repositories.registry.createDeploymentNamespaceWithResourceClaims({
			id: 'apps-prod',
			env: 'prod',
			provider: 'harbor',
			exclusiveAppId: null,
			providerTargetJson: JSON.stringify(target('requested')),
			state,
		}, ['service:proxy'])
	}

	/** An application environment of the namespace that already holds `service:sandbox`. */
	async function claimForApp(harness: Harness): Promise<void> {
		await harness.repositories.registry.createApp({ id: 'sandbox', repoUrl: 'github.com/acme/sandbox' })
		await harness.repositories.registry.upsertAppEnvWithNamespaceResourceClaims({
			appId: 'sandbox',
			env: 'prod',
			namespaceId: 'apps-prod',
			provider: 'harbor',
			providerTargetJson: JSON.stringify(target('app')),
			providerArtifactJson: JSON.stringify(target('artifact')),
		}, ['service:sandbox'])
	}

	const conflict =
		'resource service:sandbox of namespace apps-prod is claimed by an application environment, so the namespace cannot take it; the target that names it is not recorded'

	const claims = async (harness: Harness) =>
		(await harness.repositories.registry.listNamespaceResourceClaims('apps-prod')).map((claim) => ({
			key: claim.resource_key,
			owner: claim.owner_app_id,
		}))

	for (const via of ['checkpoint', 'result'] as const) {
		test(`the ${via} that names a new namespace resource acquires its claim`, async () => {
			const harness = createHarness()
			await seed(harness)

			expect(await runNamespaceJob(jobDeps(harness, sandboxProvider(via)), provisionJob('apps-prod'))).toEqual({
				namespaceId: 'apps-prod',
				status: 'ready',
			})

			expect(await claims(harness)).toEqual([{ key: 'service:proxy', owner: null }, { key: 'service:sandbox', owner: null }])
			expect(JSON.parse((await harness.repositories.registry.getDeploymentNamespace('apps-prod'))?.provider_target_json ?? '{}')).toEqual(
				sandboxTarget,
			)
		})

		test(`a ${via} whose resource an application already claims fails the job and is not recorded`, async () => {
			const harness = createHarness()
			await seed(harness)
			await claimForApp(harness)

			expect(await runNamespaceJob(jobDeps(harness, sandboxProvider(via)), provisionJob('apps-prod'))).toEqual({
				namespaceId: 'apps-prod',
				status: 'failed',
			})

			const row = await harness.repositories.registry.getDeploymentNamespace('apps-prod')
			expect(row?.state).toBe('failed')
			expect(row?.last_error).toBe(`resourceClaimConflict: ${conflict}`)
			expect(JSON.parse(row?.provider_target_json ?? '{}')).toEqual(target('requested'))
			expect(await claims(harness)).toEqual([{ key: 'service:proxy', owner: null }, { key: 'service:sandbox', owner: 'sandbox' }])
		})

		test(`a republish ${via} that names a new namespace resource acquires its claim`, async () => {
			const harness = createHarness()
			await seed(harness, 'ready')
			const sent: ControlJobMessage[] = []

			await republishNamespace({ ...jobDeps(harness, sandboxProvider(via)), queue: queueInto(sent) }, 'apps-prod', { wait: 'started' })

			expect(await claims(harness)).toEqual([{ key: 'service:proxy', owner: null }, { key: 'service:sandbox', owner: null }])
			const row = await harness.repositories.registry.getDeploymentNamespace('apps-prod')
			expect(row?.state).toBe('ready')
			expect(JSON.parse(row?.provider_target_json ?? '{}')).toEqual(sandboxTarget)
			expect(sent).toEqual([])
		})

		test(`a republish ${via} whose resource an application already claims throws, is not recorded, and queues a reconcile`, async () => {
			const harness = createHarness()
			await seed(harness, 'ready')
			await claimForApp(harness)
			const sent: ControlJobMessage[] = []

			await expect(
				republishNamespace({ ...jobDeps(harness, sandboxProvider(via)), queue: queueInto(sent) }, 'apps-prod', { wait: 'started' }),
			).rejects.toMatchObject({ code: 'resourceClaimConflict', message: conflict })

			expect(JSON.parse((await harness.repositories.registry.getDeploymentNamespace('apps-prod'))?.provider_target_json ?? '{}')).toEqual(
				target('requested'),
			)
			expect(await claims(harness)).toEqual([{ key: 'service:proxy', owner: null }, { key: 'service:sandbox', owner: 'sandbox' }])
			expect(sent).toEqual([{ kind: 'namespace', namespaceId: 'apps-prod', mutation: 'reconcile' }])
		})
	}
})
