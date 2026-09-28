import type { AuthContext } from '@fabrika/auth'
import type { ControlProvider, JsonValue, ProviderEnvelope, ProviderNamespaceUpdates } from '@fabrika/provider-contract'
import {
	createZeropsNamespaceCapabilities,
	type ZeropsApi,
	ZeropsApiError,
	type ZeropsAppVersion,
	type ZeropsProject,
	type ZeropsService,
	type ZeropsServiceEnv,
} from '@fabrika/provider-zerops'
import { describe, expect, test } from 'bun:test'
import { type NamespaceJobResult, runNamespaceJob } from '../api/namespaces'
import type { AppEnvRow } from '../db'
import { FakeRepoSource } from '../repo-source'
import { type ControlJobMessage, providerEnvironment } from '../run-lifecycle'
import type { ControlRpcDeps } from '../services'
import { createHarness } from './helpers/harness'
import { makeFakeLock } from './helpers/lock'
import { rpcRequest, rpcResult } from './helpers/rpc'

/**
 * A Zerops double that models what the namespace lifecycle touches, and one platform fact on purpose:
 * a re-import with `override` creates what is missing and CHANGES NOTHING that exists, so a changed
 * `profile` only lands through the autoscaling endpoint.
 */
interface FakeZerops {
	readonly api: ZeropsApi
	readonly calls: string[]
	readonly services: ZeropsService[]
	readonly faults: {
		/** Awaited inside the autoscaling PUT, so a test can act while an update is in flight. */
		hold: Promise<void> | null
		/** The PUT applies, then the connection drops while its process is polled. */
		processLost: boolean
		/** The connection drops during the PUT, before the platform applied anything. */
		putLost: boolean
		/** The platform refuses the PUT outright. */
		refused: boolean
	}
}

const never = (name: string) => (): never => {
	throw new Error(`the namespace lifecycle must not call ${name}`)
}

function fakeZerops(): FakeZerops {
	const calls: string[] = []
	const projects: ZeropsProject[] = []
	const services: ZeropsService[] = []
	const env = new Map<string, ZeropsServiceEnv[]>()
	const versions: ZeropsAppVersion[] = []
	const faults: FakeZerops['faults'] = { hold: null, processLost: false, putLost: false, refused: false }

	const importDocument = (projectId: string, yaml: string): void => {
		const document: unknown = Bun.YAML.parse(yaml)
		const declared = typeof document === 'object' && document !== null ? Reflect.get(document, 'services') : undefined
		if (!Array.isArray(declared)) throw new Error('import document has no services')
		for (const entry of declared) {
			const hostname: unknown = Reflect.get(entry, 'hostname')
			const type: unknown = Reflect.get(entry, 'type')
			const profile: unknown = Reflect.get(entry, 'profile')
			if (typeof hostname !== 'string' || typeof type !== 'string') throw new Error('import service needs hostname and type')
			if (services.some((service) => service.projectId === projectId && service.name === hostname)) continue
			services.push({
				id: `${hostname}-service`,
				name: hostname,
				projectId,
				base: type,
				status: 'ACTIVE',
				...(typeof profile === 'string' ? { autoscalingProfileId: profile } : {}),
			})
		}
	}

	const service = (serviceId: string): ZeropsService => {
		const found = services.find((candidate) => candidate.id === serviceId)
		if (found === undefined) throw new Error(`missing service ${serviceId}`)
		return found
	}

	const api: ZeropsApi = {
		importProject: async ({ yaml }) => {
			calls.push('importProject')
			const document: unknown = Bun.YAML.parse(yaml)
			const project = typeof document === 'object' && document !== null ? Reflect.get(document, 'project') : undefined
			const name: unknown = Reflect.get(project, 'name')
			const description: unknown = Reflect.get(project, 'description')
			const corePackage: unknown = Reflect.get(project, 'corePackage')
			if (typeof name !== 'string' || typeof description !== 'string') throw new Error('import project needs a name and description')
			projects.push({ id: 'project-1', name, description, mode: corePackage === 'SERIOUS' ? 'SERIOUS' : 'LIGHT', status: 'ACTIVE' })
			importDocument('project-1', yaml)
			return { projectId: 'project-1', services: [] }
		},
		importServices: async ({ projectId, yaml }) => {
			calls.push('importServices')
			importDocument(projectId, yaml)
			return { projectId, services: [] }
		},
		findProjects: async ({ name }) => projects.filter((project) => project.name === name),
		getProject: async ({ projectId }) => {
			const found = projects.find((project) => project.id === projectId)
			if (found === undefined) throw new Error(`missing project ${projectId}`)
			return found
		},
		listProjectServices: async ({ projectId }) => services.filter((candidate) => candidate.projectId === projectId),
		listServiceEnv: async ({ serviceId }) => [...(env.get(serviceId) ?? [])],
		putServiceEnv: async ({ serviceId, key, value }) => {
			const variables = (env.get(serviceId) ?? []).filter((variable) => variable.key !== key)
			env.set(serviceId, [...variables, { id: `${serviceId}:${key}`, key, content: value }])
		},
		latestAppVersion: async () => versions.at(-1) ?? null,
		triggerPipeline: async ({ serviceId }) => {
			const version: ZeropsAppVersion = {
				id: `version-${versions.length + 1}`,
				status: 'ACTIVE',
				sequence: versions.length + 1,
				serviceStackId: serviceId,
			}
			versions.push(version)
			return { id: `process-${version.id}`, appVersionId: version.id }
		},
		getAppVersion: async ({ appVersionId }) => {
			const found = versions.find((version) => version.id === appVersionId)
			if (found === undefined) throw new Error(`missing version ${appVersionId}`)
			return found
		},
		getService: async ({ serviceId }) => ({ ...service(serviceId) }),
		configureAutoscaling: async ({ serviceId, autoscalingProfileId }) => {
			calls.push(`configureAutoscaling:${serviceId}:${autoscalingProfileId}`)
			if (faults.hold !== null) await faults.hold
			if (faults.refused) throw new ZeropsApiError('zerops: configure autoscaling failed (400) — invalidUserInput: no', 400, 'invalidUserInput')
			if (faults.putLost) {
				faults.putLost = false
				throw new Error('socket hang up')
			}
			service(serviceId).autoscalingProfileId = autoscalingProfileId
			return { id: `autoscaling-${serviceId}`, status: 'PENDING', actionName: 'stack.autoscaling' }
		},
		getProcess: async ({ processId }) => {
			calls.push(`getProcess:${processId}`)
			if (faults.processLost) {
				faults.processLost = false
				throw new Error('socket hang up')
			}
			return { id: processId, status: 'FINISHED' }
		},
		createAppVersion: never('createAppVersion'),
		buildAndDeployAppVersion: never('buildAndDeployAppVersion'),
		deleteAppVersion: never('deleteAppVersion'),
		cancelBuild: never('cancelBuild'),
		enableSubdomainAccess: never('enableSubdomainAccess'),
		findService: never('findService'),
		listProjects: never('listProjects'),
		createServiceEnv: never('createServiceEnv'),
		deleteServiceEnv: never('deleteServiceEnv'),
		getProjectEnv: never('getProjectEnv'),
		createIntegrationToken: never('createIntegrationToken'),
		getLogAccess: never('getLogAccess'),
		readBuildLog: never('readBuildLog'),
	}
	return { api, calls, services, faults }
}

function zeropsProvider(zerops: FakeZerops): ControlProvider {
	return {
		id: 'zerops',
		normalizeRegistration: (input) => input,
		deploy: () => Promise.resolve({ state: 'succeeded' }),
		namespaces: createZeropsNamespaceCapabilities({
			clientId: 'client-1',
			proxyBuildFromGit: 'https://github.com/contember/fabrika-platform',
			iamUrl: 'https://iam.example.test',
			iamKey: 'proxy-key-that-must-never-be-persisted',
			api: zerops.api,
			sleep: async () => {},
		}),
	}
}

interface AuditRecord {
	action: string
	metadata?: unknown
}

interface Harness {
	deps: ControlRpcDeps
	audits: AuditRecord[]
	drain(): Promise<NamespaceJobResult[]>
}

function makeHarness(provider: ControlProvider, actions: readonly string[] = ['*']): Harness {
	const { db } = createHarness()
	const audits: AuditRecord[] = []
	const sent: ControlJobMessage[] = []
	const lock = makeFakeLock()
	const auth: AuthContext = {
		ok: true,
		principal: { id: 'operator', type: 'user', label: 'operator@test' },
		can: (action) => actions.includes('*') || actions.includes(action),
		scopedTo: () => null,
		audit: (event) => {
			audits.push(event)
			return Promise.resolve()
		},
	}
	return {
		deps: {
			repositories: db,
			auth,
			queue: {
				send(message) {
					sent.push(message)
					return Promise.resolve()
				},
			},
			logs: { get: () => Promise.resolve(null) },
			repoSource: new FakeRepoSource(),
			provider,
			cancelRun: () => Promise.resolve(),
		},
		audits,
		async drain() {
			const results: NamespaceJobResult[] = []
			for (const message of sent.splice(0)) {
				if (message.kind !== 'namespace') continue
				results.push(await runNamespaceJob({ repositories: db, provider, lock }, message))
			}
			return results
		},
	}
}

interface NamespaceBody {
	id: string
	state: string
	target: ProviderEnvelope
}

async function readNamespace(response: Response): Promise<NamespaceBody> {
	return response.json()
}

async function errorOf(response: Response): Promise<string> {
	const body: { error: string } = await response.json()
	return body.error
}

/** The payload with `postgres` replaced — everything else the caller sends back is what `get` answered. */
function withPostgres(target: ProviderEnvelope, postgres: { type: string; profile: string }): ProviderEnvelope {
	const payload = target.payload
	if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) throw new Error('expected an object payload')
	return { ...target, payload: { ...payload, postgres } }
}

function storedPostgres(target: ProviderEnvelope): unknown {
	const payload = target.payload
	if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) throw new Error('expected an object payload')
	return payload['postgres']
}

/** Plan and create on the ADR-0038 defaults through the public RPC, then let the worker provision it. */
async function createDefaultNamespace(harness: Harness): Promise<NamespaceBody> {
	const planned = await rpcResult(rpcRequest('namespaces.plan', { id: 'apps-prod', env: 'prod', preset: 'cheap' }), harness.deps)
	const plan: { namespace: { id: string; env: string; target: ProviderEnvelope } } = await planned.json()
	expect(storedPostgres(plan.namespace.target)).toEqual({ type: 'postgresql:single@18', profile: 'oltp-hobby' })
	const created = await rpcResult(rpcRequest('namespaces.create', plan.namespace), harness.deps)
	expect(created.status).toBe(200)
	expect(await harness.drain()).toEqual([{ namespaceId: 'apps-prod', status: 'ready' }])
	return readNamespace(await rpcResult(rpcRequest('namespaces.get', { namespaceId: 'apps-prod' }), harness.deps))
}

interface NamespaceFailureBody extends NamespaceBody {
	lastError: string | null
	lastErrorCode: string | null
}

const toProduction = { postgres: { type: 'postgresql:single@18', profile: 'oltp-production' } }

/** Only what changes — the provider merges it over the stored target. */
const updateRequest = (payload: JsonValue = toProduction) =>
	rpcRequest('namespaces.update', { namespaceId: 'apps-prod', namespace: { target: { provider: 'zerops', version: 1, payload } } })

const livePostgres = (zerops: FakeZerops): ZeropsService => {
	const found = zerops.services.find((service) => service.name === 'postgres')
	if (found === undefined) throw new Error('missing postgres service')
	return found
}

async function storedRow(harness: Harness) {
	const row = await harness.deps.repositories.registry.getDeploymentNamespace('apps-prod')
	if (row === null) throw new Error('missing namespace row')
	return row
}

describe('namespaces.update against the Zerops namespace capability', () => {
	test('moves a namespace created on the defaults to oltp-production from a payload naming only postgres', async () => {
		const zerops = fakeZerops()
		const harness = makeHarness(zeropsProvider(zerops))
		const ready = await createDefaultNamespace(harness)
		expect(livePostgres(zerops).autoscalingProfileId).toBe('oltp-hobby')

		const updated = await rpcResult(updateRequest(), harness.deps)

		expect(updated.status).toBe(200)
		const body = await readNamespace(updated)
		expect(body.state).toBe('ready')
		expect(body.target).toEqual(withPostgres(ready.target, { type: 'postgresql:single@18', profile: 'oltp-production' }))
		expect(zerops.calls).toContain('configureAutoscaling:postgres-service:oltp-production')
		expect(livePostgres(zerops).autoscalingProfileId).toBe('oltp-production')
		const row = await storedRow(harness)
		expect(storedPostgres(JSON.parse(row.provider_target_json))).toEqual({ type: 'postgresql:single@18', profile: 'oltp-production' })
		expect(harness.audits.at(-1)).toEqual(expect.objectContaining({
			action: 'namespace.update',
			metadata: expect.objectContaining({ from: 'oltp-hobby', to: 'oltp-production' }),
		}))
		expect(JSON.stringify(harness.audits.at(-1))).not.toContain('projectId')

		// The stored target and the live service now agree, so the operator's repair verb still passes.
		await rpcResult(rpcRequest('namespaces.reconcile', { namespaceId: 'apps-prod' }), harness.deps)
		expect(await harness.drain()).toEqual([{ namespaceId: 'apps-prod', status: 'ready' }])
	})

	test('refuses a PostgreSQL type change and names the supported path, touching nothing', async () => {
		const zerops = fakeZerops()
		const harness = makeHarness(zeropsProvider(zerops))
		await createDefaultNamespace(harness)
		const before = await storedRow(harness)

		const refused = await rpcResult(updateRequest({ postgres: { type: 'postgresql:ha@18', profile: 'oltp-production' } }), harness.deps)

		expect(refused.status).toBe(409)
		const message = await errorOf(refused)
		expect(message).toContain('from postgresql:single@18 to postgresql:ha@18')
		expect(message).toContain('namespaces.remove, then namespaces.create')
		expect(zerops.calls.some((call) => call.startsWith('configureAutoscaling'))).toBe(false)
		expect(await storedRow(harness)).toEqual(before)
	})

	test('refuses a namespace that is not ready', async () => {
		const zerops = fakeZerops()
		const harness = makeHarness(zeropsProvider(zerops))
		const planned = await rpcResult(rpcRequest('namespaces.plan', { id: 'apps-prod', env: 'prod', preset: 'cheap' }), harness.deps)
		const plan: { namespace: { id: string; env: string; target: ProviderEnvelope } } = await planned.json()
		await rpcResult(rpcRequest('namespaces.create', plan.namespace), harness.deps)

		const refused = await rpcResult(updateRequest(), harness.deps)

		expect(refused.status).toBe(409)
		expect(await errorOf(refused)).toContain('only a ready namespace, or one whose last update is unconfirmed, can be updated')
	})

	test('while an update is in flight, reconcile, remove and a second update are refused', async () => {
		const zerops = fakeZerops()
		const harness = makeHarness(zeropsProvider(zerops))
		await createDefaultNamespace(harness)
		let releaseHold = (): void => {}
		zerops.faults.hold = new Promise<void>((resolve) => {
			releaseHold = resolve
		})

		const inFlight = rpcResult(updateRequest(), harness.deps)
		while (!zerops.calls.some((call) => call.startsWith('configureAutoscaling'))) await Bun.sleep(1)

		const reconcile = await rpcResult(rpcRequest('namespaces.reconcile', { namespaceId: 'apps-prod' }), harness.deps)
		expect(reconcile.status).toBe(409)
		expect(await errorOf(reconcile)).toContain('retry namespaces.update with the same target')
		const second = await rpcResult(updateRequest(), harness.deps)
		expect(second.status).toBe(409)
		expect(await errorOf(second)).toContain('being changed by another operation')
		const removal = await rpcResult(rpcRequest('namespaces.remove', { namespaceId: 'apps-prod' }), harness.deps)
		expect(removal.status).toBe(409)
		expect(await errorOf(removal)).toContain('has an update in flight or unconfirmed')
		// A reconcile or removal that read the row BEFORE the claim reaches these statements anyway; the SQL
		// guards refuse the marked row on their own.
		const marker = (await storedRow(harness)).last_error
		expect(await harness.deps.repositories.registry.requeueDeploymentNamespace('apps-prod')).toBeNull()
		expect(await harness.deps.repositories.registry.deleteDeploymentNamespaceWithResourceClaims('apps-prod')).toBeNull()
		expect((await storedRow(harness)).last_error).toBe(marker)
		expect(marker).toContain('namespaceUpdateUnconfirmed')

		releaseHold()
		const finished = await inFlight
		expect(finished.status).toBe(200)
		expect((await readNamespace(finished)).state).toBe('ready')
		expect(harness.audits.map((event) => event.action)).not.toContain('namespace.reconcile')
	})

	test('an unconfirmed outcome after the PUT applied is marked, blocks reconcile, and a retry converges', async () => {
		const zerops = fakeZerops()
		const harness = makeHarness(zeropsProvider(zerops))
		const ready = await createDefaultNamespace(harness)
		zerops.faults.processLost = true

		const failed = await rpcResult(updateRequest(), harness.deps)

		expect(failed.status).toBe(502)
		expect(await errorOf(failed)).toContain('retry namespaces.update with the same target')
		expect(livePostgres(zerops).autoscalingProfileId).toBe('oltp-production')
		const marked: NamespaceFailureBody = await (await rpcResult(rpcRequest('namespaces.get', { namespaceId: 'apps-prod' }), harness.deps)).json()
		expect(marked.state).toBe('failed')
		expect(marked.lastErrorCode).toBe('namespaceUpdateUnconfirmed')
		// The stored target is NOT moved on an unconfirmed outcome.
		expect(marked.target).toEqual(ready.target)
		expect((await rpcResult(rpcRequest('namespaces.reconcile', { namespaceId: 'apps-prod' }), harness.deps)).status).toBe(409)
		// No rollback path: removal is refused too, so the retry is the only way out.
		expect((await rpcResult(rpcRequest('namespaces.remove', { namespaceId: 'apps-prod' }), harness.deps)).status).toBe(409)
		const putsBefore = zerops.calls.filter((call) => call.startsWith('configureAutoscaling')).length

		const retried = await rpcResult(updateRequest(), harness.deps)

		expect(retried.status).toBe(200)
		const body: NamespaceFailureBody = await retried.json()
		expect(body.state).toBe('ready')
		expect(body.lastError).toBeNull()
		expect(storedPostgres(body.target)).toEqual({ type: 'postgresql:single@18', profile: 'oltp-production' })
		// The live service was already the change in progress, so the retry only confirmed it.
		expect(zerops.calls.filter((call) => call.startsWith('configureAutoscaling')).length).toBe(putsBefore)
	})

	test('an unconfirmed outcome where nothing applied converges on retry by applying it', async () => {
		const zerops = fakeZerops()
		const harness = makeHarness(zeropsProvider(zerops))
		await createDefaultNamespace(harness)
		zerops.faults.putLost = true

		expect((await rpcResult(updateRequest(), harness.deps)).status).toBe(502)
		expect(livePostgres(zerops).autoscalingProfileId).toBe('oltp-hobby')
		expect((await storedRow(harness)).state).toBe('failed')

		const retried = await rpcResult(updateRequest(), harness.deps)

		expect(retried.status).toBe(200)
		expect(livePostgres(zerops).autoscalingProfileId).toBe('oltp-production')
		expect(storedPostgres((await readNamespace(retried)).target)).toEqual({ type: 'postgresql:single@18', profile: 'oltp-production' })
	})

	test('a definite refusal restores the namespace exactly as it was', async () => {
		const zerops = fakeZerops()
		const harness = makeHarness(zeropsProvider(zerops))
		await createDefaultNamespace(harness)
		const before = await storedRow(harness)
		zerops.faults.refused = true

		const failed = await rpcResult(updateRequest(), harness.deps)

		expect(failed.status).toBe(502)
		expect(await errorOf(failed)).toContain('invalidUserInput')
		expect(await storedRow(harness)).toEqual(before)
	})
})

describe('namespaces.update core guards', () => {
	const harborTarget = (phase: string): ProviderEnvelope => ({ provider: 'harbor', version: 1, payload: { phase } })

	function harbor(apply?: ProviderNamespaceUpdates['apply']): ControlProvider {
		return {
			id: 'harbor',
			normalizeRegistration: (input) => input,
			deploy: () => Promise.resolve({ state: 'succeeded' }),
			namespaces: {
				normalize: (namespace) => namespace,
				namespaceResourceClaims: () => [],
				registrationResourceClaims: () => [],
				provision: (input) => Promise.resolve(input.namespace),
				reconcile: (input) => Promise.resolve(input.namespace),
				...(apply === undefined ? {} : {
					updates: {
						plan: (namespace, requested) => ({ namespace: { ...namespace, target: requested }, change: { field: 'phase', from: 'small', to: 'large' } }),
						apply,
					},
				}),
			},
		}
	}

	async function seedReady(harness: Harness): Promise<void> {
		await harness.deps.repositories.registry.createDeploymentNamespace({
			id: 'apps-prod',
			env: 'prod',
			provider: 'harbor',
			exclusiveAppId: null,
			providerTargetJson: JSON.stringify(harborTarget('small')),
			state: 'ready',
		})
	}

	const request = () => rpcRequest('namespaces.update', { namespaceId: 'apps-prod', namespace: { target: harborTarget('large') } })

	test('requires namespace.manage', async () => {
		const denied = makeHarness(harbor(), ['app.manage'])
		await seedReady(denied)

		expect((await rpcResult(request(), denied.deps)).status).toBe(403)
	})

	test('a provider without updates is refused by name', async () => {
		const harness = makeHarness(harbor())
		await seedReady(harness)

		const refused = await rpcResult(request(), harness.deps)

		expect(refused.status).toBe(409)
		expect(await errorOf(refused)).toBe('provider harbor does not support namespace updates')
	})

	test('does not overwrite a row that moved while the provider was working', async () => {
		let harness: Harness | undefined
		harness = makeHarness(harbor(async (input) => {
			await harness?.deps.repositories.registry.updateDeploymentNamespace({
				id: 'apps-prod',
				providerTargetJson: JSON.stringify(harborTarget('checkpointed')),
				state: 'ready',
				lastError: null,
			})
			return input.next
		}))
		await seedReady(harness)

		const refused = await rpcResult(request(), harness.deps)

		expect(refused.status).toBe(409)
		expect(await errorOf(refused)).toContain('changed while it was being updated')
		expect(JSON.parse((await storedRow(harness)).provider_target_json)).toEqual(harborTarget('checkpointed'))
	})

	test('a definite provider failure is a redacted 502 and restores the row', async () => {
		const harness = makeHarness(harbor(() => Promise.reject(new Error('upstream exploded with token ghp_secretvalue'))))
		await seedReady(harness)

		const failed = await rpcResult(request(), harness.deps)

		expect(failed.status).toBe(502)
		expect(await errorOf(failed)).not.toContain('ghp_secretvalue')
		const row = await storedRow(harness)
		expect(row.state).toBe('ready')
		expect(row.last_error).toBeNull()
		expect(JSON.parse(row.provider_target_json)).toEqual(harborTarget('small'))
	})
})

describe('a namespace marked by an update stays usable for deploys', () => {
	const harborEnvelope = (payload: JsonValue): string => JSON.stringify({ provider: 'harbor', version: 1, payload })

	async function seedMarked(lastError: string): Promise<{ harness: Harness; env: AppEnvRow }> {
		const harness = makeHarness(zeropsProvider(fakeZerops()))
		const registry = harness.deps.repositories.registry
		await registry.createApp({ id: 'notes', repoUrl: 'github.com/acme/notes' })
		await registry.createDeploymentNamespace({
			id: 'apps-prod',
			env: 'prod',
			provider: 'harbor',
			exclusiveAppId: null,
			providerTargetJson: harborEnvelope({ phase: 'ready' }),
			state: 'ready',
		})
		const env = await registry.upsertAppEnv({
			appId: 'notes',
			env: 'prod',
			namespaceId: 'apps-prod',
			provider: 'harbor',
			providerTargetJson: harborEnvelope({ service: 'notes' }),
			providerArtifactJson: harborEnvelope({ image: 'notes:1' }),
		})
		await registry.updateDeploymentNamespace({ id: 'apps-prod', providerTargetJson: harborEnvelope({ phase: 'ready' }), state: 'failed', lastError })
		return { harness, env }
	}

	test('a deploy hydrates a namespace whose update is in flight or unconfirmed', async () => {
		const { harness, env } = await seedMarked('namespaceUpdateUnconfirmed: retry namespaces.update with the same target')

		const hydrated = await providerEnvironment(harness.deps.repositories.registry, env, { requireReadyNamespace: true })

		expect(hydrated.namespace?.id).toBe('apps-prod')
	})

	test('a deploy still refuses a namespace that failed for any other reason', async () => {
		const { harness, env } = await seedMarked('insufficientPermissions: denied')

		await expect(providerEnvironment(harness.deps.repositories.registry, env, { requireReadyNamespace: true })).rejects.toThrow('is not ready')
	})
})
