import type { AppSchema } from '@fabrika/auth-core'
import type {
	JsonValue,
	ProviderApp,
	ProviderDeployInput,
	ProviderDeploymentNamespace,
	ProviderEnvironment,
	ProviderReconcileOutcome,
	ProviderRegistrationInput,
	ProviderRunReference,
	RuntimeProviderRun,
} from '@fabrika/provider-contract'
import { ProviderInvocationAbort } from '@fabrika/provider-contract'
import { beforeEach, describe, expect, test } from 'bun:test'
import {
	type ZeropsApi,
	ZeropsApiError,
	type ZeropsAppVersion,
	type ZeropsAppVersionStatus,
	type ZeropsProcess,
	type ZeropsService,
	type ZeropsServiceEnv,
} from '../api'
import { useSharedPostgres } from '../authoring'
import { zeropsTargetCodec } from '../codec'
import { createZeropsControlProvider, type ZeropsControlProviderOptions, type ZeropsProviderExecutor, zeropsStoredTargetCodec } from '../control'
import {
	encodeManagedCheckpoint,
	type ManagedCheckpoint,
	type ManagedOwner,
	managedReferenceNames,
	mapManagedKeys,
	serializeManagedMarker,
	verifyManagedCheckpoint,
} from '../managed-environment/protocol'
import {
	compileFabrikaManifest,
	createZeropsArtifactSourceDescriptor,
	hashFabrikaManifest,
	renderFabrikaImportYaml,
	zeropsArtifactCodec,
} from '../manifest'
import { ZEROPS_SHARED_POSTGRES_CONNECTION_STRING, zeropsNamespacePreset, zeropsNamespaceTargetCodec } from '../namespace'
import type { ZeropsSourceTransportBinding } from '../provider'
import { zeropsSharedServiceHostname } from '../service-names'
import type { ZeropsSourceClient, ZeropsSourceClientV2 } from '../source'
import type { ZeropsAppConfig, ZeropsRuntimeTarget } from '../types'
import { CANONICAL_DESCRIPTOR, SOURCE_DESCRIPTOR } from './fixtures/descriptor'
import { rejectedDescriptorCorpus } from './fixtures/descriptor-corpus'

const managedOwner: ManagedOwner = {
	protocol: 1,
	appId: 'notes',
	environment: 'prod',
	namespaceId: 'apps-prod',
	projectId: 'project-1',
	serviceId: 'service-1',
	hostname: 'notes',
}

interface Recorded {
	calls: string[]
	externalIds: string[]
	logs: string[]
	triggers: Array<{ serviceId: string; buildFromGit?: string; zeropsSetup?: string }>
	envWrites: Array<{ serviceId: string; key: string; value: string }>
	envDeletes: string[]
	beforeDeploy: string[]
	imports: Array<{ projectId: string; yaml: string }>
}

const fresh = (): Recorded => ({
	calls: [],
	externalIds: [],
	logs: [],
	triggers: [],
	envWrites: [],
	envDeletes: [],
	beforeDeploy: [],
	imports: [],
})

const config: ZeropsAppConfig = {
	id: 'notes',
	target: {
		platform: 'zerops',
		services: () => [{ hostname: 'notes', type: 'alpine/bun@1.3' }],
	},
}

const SCHEMA: AppSchema = { scopes: [], actions: [], roles: {} }
const COMMIT_SHA = '0123456789abcdef0123456789abcdef01234567'
const checkpointFor = async (phase: ManagedCheckpoint['phase'], candidate = config, processId?: string): Promise<JsonValue> =>
	encodeManagedCheckpoint({
		...managedOwner,
		runId: 'run-1',
		appVersionId: 'version-1',
		markerRecordId: 'marker-1',
		originalArtifactSha256: await hashFabrikaManifest(compileFabrikaManifest(candidate, 'prod', SOURCE_DESCRIPTOR)),
		descriptorSha256: SOURCE_DESCRIPTOR.sha256,
		setup: 'api',
		sourceCommitSha: COMMIT_SHA,
		binding: mapManagedKeys(() => ({ state: 'absent' })),
		phase,
		...(processId === undefined ? {} : { processId }),
	})
const PROXY_SOURCE = {
	repository: { owner: 'example', name: 'platform' },
	commitSha: COMMIT_SHA,
	descriptor: await createZeropsArtifactSourceDescriptor('zerops:\n  - setup: proxy\n'),
}

const app: ProviderApp = {
	id: 'notes',
	source: {
		repoUrl: 'https://github.com/acme/notes',
		ref: COMMIT_SHA,
		workerDir: 'apps/notes',
	},
}

const readyNamespace = (): ProviderDeploymentNamespace => ({
	id: 'apps-prod',
	env: 'prod',
	target: {
		provider: 'zerops',
		version: zeropsNamespaceTargetCodec.version,
		payload: zeropsNamespaceTargetCodec.encode({
			proxySource: PROXY_SOURCE,
			projectId: 'project-1',
			proxyServiceId: 'proxy-service-1',
			proxyBuildFromGit: 'https://github.com/contember/fabrika-platform',
			ready: true,
		}),
	},
})

const environment = (overrides: Partial<ProviderEnvironment> = {}): ProviderEnvironment => ({
	appId: 'notes',
	env: 'prod',
	domain: 'notes.example.test',
	publicOrigin: 'https://public.notes.example.test',
	namespace: readyNamespace(),
	target: {
		provider: 'zerops',
		version: zeropsStoredTargetCodec.version,
		payload: zeropsStoredTargetCodec.encode({ serviceId: 'service-1' }),
	},
	artifact: {
		provider: 'zerops',
		version: zeropsArtifactCodec.version,
		payload: zeropsArtifactCodec.encode(compileFabrikaManifest(config, 'prod', SOURCE_DESCRIPTOR)),
	},
	...overrides,
})

const deployInput = (recorded: Recorded): ProviderDeployInput => ({
	runId: 'run-1',
	app,
	environment: environment(),
	secrets: {},
	vars: {},
	managedEnvironment: mapManagedKeys(() => null),
	dryRun: false,
	signal: new AbortController().signal,
	events: {
		log: (line) => {
			recorded.logs.push(line)
		},
		externalId: async (id) => {
			recorded.externalIds.push(id)
		},
		checkpoint: async () => {},
	},
})

const makeApi = (
	recorded: Recorded,
	status: () => ZeropsAppVersionStatus | undefined = () => 'ACTIVE',
	freshService = false,
	owner = managedOwner,
): ZeropsApi => {
	const records: ZeropsServiceEnv[] = [{ id: 'env-1', key: 'TOKEN', content: 'blurred' }]
	if (!freshService) {
		records.push({
			id: 'marker-1',
			key: 'FABRIKA_MENV_PROTOCOL',
			content: serializeManagedMarker({ ...owner, creationProcessId: 'creation-1', initialCodelessAppVersionId: 'bootstrap-1' }),
			sensitive: true,
		})
	}
	const deleted = new Set<string>()
	return {
		importServices: async ({ projectId, yaml }) => {
			recorded.calls.push('importServices')
			recorded.imports.push({ projectId, yaml })
			return {
				projectId,
				services: [{
					id: 'service-1',
					name: 'notes',
					processes: freshService
						? [
							{ id: 'creation-1', actionName: 'stack.create', serviceStackId: 'service-1' },
							{ id: 'deployment-1', actionName: 'stack.deploy', serviceStackId: 'service-1', appVersionId: 'bootstrap-1' },
						]
						: [],
				}],
			}
		},
		importProject: async ({ clientId }) => ({ projectId: clientId, services: [] }),
		triggerPipeline: async ({ serviceId, buildFromGit, zeropsSetup }) => {
			recorded.calls.push('triggerPipeline')
			recorded.triggers.push({ serviceId, buildFromGit, zeropsSetup })
			return { id: 'process-1', appVersionId: 'version-1' }
		},
		createAppVersion: async ({ serviceId }) => {
			recorded.calls.push(`createAppVersion:${serviceId}`)
			return { id: 'version-1', uploadUrl: 'https://upload.test/archive?signature=test' }
		},
		buildAndDeployAppVersion: async ({ appVersionId }) => {
			recorded.calls.push(`buildAndDeployAppVersion:${appVersionId}`)
			return { id: 'process-1', appVersionId }
		},
		deleteAppVersion: async ({ appVersionId }) => {
			recorded.calls.push(`deleteAppVersion:${appVersionId}`)
			deleted.add(appVersionId)
		},
		getAppVersion: async ({ appVersionId }) => {
			recorded.calls.push(`getAppVersion:${appVersionId}`)
			if (deleted.has(appVersionId)) throw new ZeropsApiError('absent', 400, 'appVersionNotFound')
			return { id: appVersionId, status: status() }
		},
		latestAppVersion: async () => ({ id: 'version-1', status: status(), sequence: 1 }),
		cancelBuild: async ({ appVersionId }) => {
			recorded.calls.push(`cancelBuild:${appVersionId}`)
		},
		getProcess: async ({ processId }) => ({
			id: processId,
			status: 'FINISHED',
			serviceStackId: 'service-1',
			actionName: processId === 'creation-1' ? 'stack.create' : 'stack.deploy',
			...(processId === 'deployment-1' ? { appVersionId: 'bootstrap-1' } : {}),
		}),
		createIntegrationToken: async () => {
			throw new Error('the control provider must not mint a Zerops token')
		},
		enableSubdomainAccess: async ({ serviceId }) => {
			recorded.calls.push(`enableSubdomainAccess:${serviceId}`)
		},
		getService: async ({ serviceId }) => ({
			id: serviceId,
			name: owner.hostname,
			projectId: owner.projectId,
			activeAppVersionId: 'bootstrap-1',
			status: 'ACTIVE',
		}),
		findService: async ({ hostname, projectId }) => ({ id: 'service-1', name: hostname, projectId, status: 'ACTIVE' }),
		getProject: async ({ projectId }) => ({ id: projectId, name: 'project' }),
		listProjects: async () => [],
		findProjects: async () => [],
		listProjectServices: async () => [],
		listServiceEnv: async () => records.map((record) => ({ ...record })),
		createServiceEnv: async ({ serviceId, key, value }) => {
			if (records.some((record) => record.key === key)) throw new ZeropsApiError('duplicate', 400, 'userDataDuplicateKey')
			records.push({ id: `created-${records.length}`, key, content: value, sensitive: true, type: 'USER' })
			recorded.envWrites.push({ serviceId, key, value })
		},
		putServiceEnv: async ({ serviceId, key, value }) => {
			recorded.envWrites.push({ serviceId, key, value })
		},
		deleteServiceEnv: async ({ envId }) => {
			recorded.envDeletes.push(envId)
		},
		getProjectEnv: async ({ projectEnvId }) => ({ id: projectEnvId, key: 'KEY', content: 'value' }),
		getLogAccess: async () => {
			throw new Error('logs unavailable')
		},
		readBuildLog: async () => [],
	}
}

const executeProvider: ZeropsProviderExecutor = async (provider, run) => {
	const session = await provider.open(run)
	try {
		for (const step of session.plan.steps) {
			await session.execute(step.id)
		}
		return { state: 'succeeded' }
	} catch {
		return { state: 'failed' }
	}
}

const makeSource = (calls: string[] = []): ZeropsSourceClient => ({
	resolve: async (input) => {
		calls.push(`resolve:${input.repository.owner}/${input.repository.name}:${input.requestedRef}`)
		return {
			runId: input.runId,
			commitSha: input.expectedCommitSha ?? COMMIT_SHA,
			descriptorSha256: input.descriptorSha256,
		}
	},
	upload: async (input) => {
		calls.push(`upload:${input.runId}:${input.appVersionId}:${input.commitSha}`)
		return {
			runId: input.runId,
			appVersionId: input.appVersionId,
			commitSha: input.commitSha,
			descriptorSha256: input.descriptor.sha256,
		}
	},
	cancel: async (input) => {
		calls.push(`sourceCancel:${input.runId}:${input.appVersionId}`)
	},
})

type TestControlProviderOptions = Omit<ZeropsControlProviderOptions, 'execute' | 'source'> & {
	readonly execute?: ZeropsProviderExecutor
	readonly source?: ZeropsSourceClient & Partial<ZeropsSourceClientV2>
}

const createTestControlProvider = (options: TestControlProviderOptions) =>
	createZeropsControlProvider({ ...options, source: options.source ?? makeSource(), execute: options.execute ?? executeProvider })

let recorded: Recorded
beforeEach(() => {
	recorded = fresh()
})

describe('Zerops read-only external run observation', () => {
	const service: ZeropsService = { id: 'service-1', name: 'notes', projectId: 'project-1', status: 'ACTIVE' }
	const process: ZeropsProcess = { id: 'process-1', serviceStackId: 'service-1', appVersionId: 'version-1', status: 'FINISHED' }
	const version: ZeropsAppVersion = { id: 'version-1', serviceStackId: 'service-1', projectId: 'project-1', status: 'ACTIVE' }
	const observe = async (overrides: {
		service?: ZeropsService
		process?: ZeropsProcess
		version?: ZeropsAppVersion
		run?: Partial<ProviderRunReference>
		transportFailure?: boolean
	} = {}) => {
		const control = createTestControlProvider({
			accessToken: 'unused',
			propustkaUrl: 'https://iam.test',
			reconcileSchema: async () => {
				throw new Error('observation must not reconcile schema')
			},
			source: {
				...makeSource(),
				upload: async () => {
					throw new Error('observation must not upload source')
				},
			},
			api: {
				...makeApi(recorded),
				getService: async () => {
					if (overrides.transportFailure) throw new Error('remote observation unavailable')
					return overrides.service ?? service
				},
				getProcess: async () => overrides.process ?? process,
				getAppVersion: async () => overrides.version ?? version,
			},
		})
		if (control.observeRun === undefined) throw new Error('expected external run observation')
		const withSchema = environment({
			artifact: {
				provider: 'zerops',
				version: zeropsArtifactCodec.version,
				payload: zeropsArtifactCodec.encode(compileFabrikaManifest({ ...config, schema: SCHEMA }, 'prod', SOURCE_DESCRIPTOR)),
			},
		})
		const result = await control.observeRun({
			runId: 'expired-authority-run',
			externalId: 'version-1',
			environment: withSchema,
			providerState: { phase: 'build_triggered', appVersionId: 'version-1', processId: 'process-1' },
			...overrides.run,
		})
		expect(recorded).toEqual(fresh())
		return result
	}

	test('observes completed and failed native terminal effects without finishing deployment work', async () => {
		expect(await observe()).toEqual({ state: 'terminal' })
		expect(await observe({ process: { ...process, status: 'FAILED' }, version: { ...version, status: 'BUILD_FAILED' } })).toEqual({ state: 'terminal' })
		expect(await observe({ process: { ...process, status: 'CANCELED' }, version: { ...version, status: 'CANCELLED' } })).toEqual({ state: 'terminal' })
	})

	test('an active version never makes a running process terminal', async () => {
		for (const status of ['RUNNING', 'PENDING']) {
			expect(await observe({ process: { ...process, status } })).toEqual({ state: 'running' })
		}
	})

	test('missing receipts and uncertain evidence remain unknown', async () => {
		const states: Array<JsonValue | undefined> = [
			undefined,
			{ phase: 'build_triggered', appVersionId: 'version-1' },
			{ phase: 'source_uploaded', appVersionId: 'version-1' },
			{ phase: 'build_triggered', appVersionId: 'different-version', processId: 'process-1' },
		]
		for (const providerState of states) expect(await observe({ run: { providerState } })).toEqual({ state: 'unknown' })
		expect(await observe({ process: { ...process, status: undefined } })).toEqual({ state: 'unknown' })
		expect(await observe({ process: { ...process, appVersionId: undefined } })).toEqual({ state: 'unknown' })
		expect(await observe({ version: { ...version, serviceStackId: undefined } })).toEqual({ state: 'unknown' })
		expect(await observe({ version: { ...version, status: undefined } })).toEqual({ state: 'unknown' })
		expect(await observe({ version: { ...version, status: 'DEPLOYING' } })).toEqual({ state: 'unknown' })
	})

	test('mismatched remote identities cannot release a run fence', async () => {
		for (const changed of [{ ...service, id: 'foreign' }, { ...service, projectId: 'foreign' }, { ...service, name: 'foreign' }]) {
			expect(await observe({ service: changed })).toEqual({ state: 'unknown' })
		}
		for (const changed of [{ ...process, id: 'foreign' }, { ...process, serviceStackId: 'foreign' }, { ...process, appVersionId: 'foreign' }]) {
			expect(await observe({ process: changed })).toEqual({ state: 'unknown' })
		}
		for (const changed of [{ ...version, id: 'foreign' }, { ...version, serviceStackId: 'foreign' }, { ...version, projectId: 'foreign' }]) {
			expect(await observe({ version: changed })).toEqual({ state: 'unknown' })
		}
	})

	test('unsupported runtime roles stay unknown and transport failures propagate', async () => {
		expect(await observe({ run: { providerState: { kind: 'two-project-runtime' } } })).toEqual({ state: 'unknown' })
		await expect(observe({ transportFailure: true })).rejects.toThrow('remote observation unavailable')
		expect(recorded).toEqual(fresh())
	})
})

describe('Zerops live deployment observation', () => {
	const activeService: ZeropsService = {
		id: 'service-1',
		name: 'notes',
		projectId: 'project-1',
		status: 'ACTIVE',
		activeAppVersionId: 'version-1',
	}
	const activeVersion: ZeropsAppVersion = {
		id: 'version-1',
		serviceStackId: 'service-1',
		projectId: 'project-1',
		status: 'ACTIVE',
	}
	const observe = async (service: ZeropsService, version: ZeropsAppVersion, current = service) => {
		let reads = 0
		const control = createTestControlProvider({
			accessToken: 'unused',
			api: {
				...makeApi(recorded),
				getService: async ({ serviceId }) => {
					expect(serviceId).toBe('service-1')
					return reads++ === 0 ? service : current
				},
				getAppVersion: async ({ appVersionId }) => {
					expect(service.activeAppVersionId).toBe(appVersionId)
					return version
				},
			},
		})
		if (control.observeDeployment === undefined) throw new Error('expected deployment observation')
		const result = await control.observeDeployment({ app, environment: environment(), signal: new AbortController().signal })
		expect(recorded).toEqual(fresh())
		return result
	}

	test('returns only the remotely verified active version id', async () => {
		expect(await observe(activeService, activeVersion)).toEqual({ externalId: 'version-1' })
		expect(await observe(activeService, { id: 'version-1', status: 'ACTIVE' })).toEqual({ externalId: 'version-1' })
	})

	test('returns no evidence for absent or uncertain active versions', async () => {
		for (
			const service of [
				{ ...activeService, activeAppVersionId: undefined },
				{ ...activeService, activeAppVersionId: '' },
				{ ...activeService, status: undefined },
			]
		) expect(await observe(service, activeVersion)).toEqual({ externalId: null })
		expect(await observe(activeService, { ...activeVersion, status: 'BACKUP' })).toEqual({ externalId: null })
		expect(await observe(activeService, { ...activeVersion, status: undefined })).toEqual({ externalId: null })
	})

	test('refuses foreign service and version identities', async () => {
		for (
			const service of [
				{ ...activeService, id: 'foreign' },
				{ ...activeService, name: 'foreign' },
				{ ...activeService, projectId: 'foreign' },
				{ ...activeService, projectId: undefined },
			]
		) expect(await observe(service, activeVersion)).toEqual({ externalId: null })
		for (
			const version of [
				{ ...activeVersion, id: 'foreign' },
				{ ...activeVersion, serviceStackId: 'foreign' },
				{ ...activeVersion, projectId: 'foreign' },
			]
		) expect(await observe(activeService, version)).toEqual({ externalId: null })
	})

	test('observes changes between calls and rejects a change during observation', async () => {
		const nextService = { ...activeService, activeAppVersionId: 'version-2' }
		const nextVersion = { ...activeVersion, id: 'version-2' }
		expect(await observe(activeService, activeVersion)).toEqual({ externalId: 'version-1' })
		expect(await observe(nextService, nextVersion)).toEqual({ externalId: 'version-2' })
		expect(await observe(activeService, activeVersion, nextService)).toEqual({ externalId: null })
	})

	test('leaves transport failures visible to Control', async () => {
		const control = createTestControlProvider({
			accessToken: 'unused',
			api: {
				...makeApi(recorded),
				getService: async () => {
					throw new Error('observation unavailable')
				},
			},
		})
		if (control.observeDeployment === undefined) throw new Error('expected deployment observation')
		await expect(control.observeDeployment({ app, environment: environment(), signal: new AbortController().signal })).rejects.toThrow(
			'observation unavailable',
		)
		expect(recorded).toEqual(fresh())
	})

	test('does not guess active evidence for runtime-role placements or an unready namespace', async () => {
		const control = createTestControlProvider({
			accessToken: 'unused',
			api: {
				...makeApi(recorded),
				getService: async () => {
					throw new Error('must not inspect this placement')
				},
			},
		})
		if (control.observeDeployment === undefined) throw new Error('expected deployment observation')
		const unready = readyNamespace()
		const candidates = [
			environment({ target: { provider: 'zerops', version: zeropsStoredTargetCodec.version, payload: { serviceId: 'service-1', runtimeRoles: {} } } }),
			environment({
				namespace: {
					...unready,
					target: {
						...unready.target,
						payload: zeropsNamespaceTargetCodec.encode({
							...zeropsNamespaceTargetCodec.decode(unready.target.payload),
							ready: false,
						}),
					},
				},
			}),
		]
		for (const candidate of candidates) {
			expect(await control.observeDeployment({ app, environment: candidate, signal: new AbortController().signal })).toEqual({ externalId: null })
		}
		expect(recorded).toEqual(fresh())
	})
})

describe('Zerops ControlProvider registration', () => {
	for (const coordinates of [{ id: 'other', env: 'prod' }, { id: 'notes', env: 'stage' }]) {
		test(`rejects decoded artifact coordinate drift ${coordinates.id}/${coordinates.env} before effects`, async () => {
			const control = createTestControlProvider({
				accessToken: 'zt-secret',
				api: makeApi(recorded),
				namespaces: { clientId: 'client-1', iamUrl: 'https://iam.example.test', iamKey: 'proxy-key' },
			})
			const invalidEnvironment = environment({
				artifact: {
					provider: 'zerops',
					version: zeropsArtifactCodec.version,
					payload: zeropsArtifactCodec.encode(compileFabrikaManifest({ ...config, id: coordinates.id }, coordinates.env, SOURCE_DESCRIPTOR)),
				},
			})
			const registration = { app, environment: invalidEnvironment }
			const error = coordinates.id === 'notes'
				? 'manifest environment drift: expected `prod`, got `stage`'
				: 'manifest app drift: expected `notes`, got `other`'
			expect(() => control.normalizeRegistration(registration)).toThrow(error)
			await expect(control.deploy({ ...deployInput(recorded), environment: invalidEnvironment })).rejects.toThrow(error)
			const capabilities = control.namespaces
			if (capabilities?.prepareRegistration === undefined) throw new Error('expected registration capabilities')
			const secrets = control.secrets
			if (secrets === undefined) throw new Error('expected secret capabilities')
			expect(() => capabilities.registrationResourceClaims(registration)).toThrow(error)
			await expect(capabilities.prepareRegistration({ registration, signal: new AbortController().signal })).rejects.toThrow(error)
			await expect(secrets.put({ environment: invalidEnvironment, name: 'TOKEN', value: '${notes_PORT}' })).rejects.toThrow(error)
			expect(recorded.calls).toEqual([])
			expect(recorded.envWrites).toEqual([])
		})
	}

	test('returns declared variables from a fresh decode and retains undefined for invalid artifacts', () => {
		const control = createTestControlProvider({ accessToken: 'zt-secret', api: makeApi(recorded) })
		const manifest = compileFabrikaManifest({ ...config, pipeline: { vars: ['IMAGE_TAG'] } }, 'prod', SOURCE_DESCRIPTOR)
		const artifact = { provider: 'zerops', version: zeropsArtifactCodec.version, payload: zeropsArtifactCodec.encode(manifest) }
		expect(control.declaredVariables?.({ artifact })).toEqual(['IMAGE_TAG'])
		expect(control.declaredVariables?.({ artifact: { ...artifact, payload: {} } })).toBeUndefined()
		expect(control.declaredVariables?.({ artifact: { ...artifact, version: 0 } })).toBeUndefined()
	})

	for (const [name, contents] of rejectedDescriptorCorpus) {
		test(`rejects ${name} before registration, hooks, or provider effects`, async () => {
			const manifest = compileFabrikaManifest(config, 'prod', SOURCE_DESCRIPTOR)
			const sourceDescriptor = await createZeropsArtifactSourceDescriptor(contents)
			const invalidEnvironment = environment({
				artifact: {
					provider: 'zerops',
					version: zeropsArtifactCodec.version,
					payload: zeropsArtifactCodec.encode({ ...manifest, target: { ...manifest.target, sourceDescriptor } }),
				},
			})
			const control = createTestControlProvider({
				accessToken: 'zt-secret',
				api: makeApi(recorded),
				beforeDeploy: async () => {
					recorded.beforeDeploy.push('called')
				},
			})
			expect(() => control.normalizeRegistration({ app, environment: invalidEnvironment })).toThrow('zerops.yaml')
			await expect(control.deploy({ ...deployInput(recorded), environment: invalidEnvironment })).rejects.toThrow('zerops.yaml')
			expect(recorded.calls).toEqual([])
			expect(recorded.envWrites).toEqual([])
			expect(recorded.beforeDeploy).toEqual([])
		})
	}
	test('normalizes a stored target and static artifact without persisting credentials', () => {
		const control = createTestControlProvider({ accessToken: 'zt-secret', api: makeApi(recorded) })
		const normalized = control.normalizeRegistration({ app, environment: environment() })
		expect(normalized.environment.target.payload).toEqual({ serviceId: 'service-1' })
		expect(JSON.stringify(normalized.environment.target)).not.toContain('buildFromGit')
		expect(JSON.stringify(normalized.environment.target)).not.toContain(app.source.repoUrl)
		expect(normalized.environment.publicOrigin).toBe('https://public.notes.example.test')
		expect(JSON.stringify(normalized.environment)).not.toContain('zt-secret')
	})

	test('rejects foreign, unsupported, and identity-drifted envelopes before source, hooks, or API effects', async () => {
		const sourceCalls: string[] = []
		const control = createTestControlProvider({
			accessToken: 'zt-secret',
			api: makeApi(recorded),
			source: makeSource(sourceCalls),
			beforeDeploy: async () => {
				recorded.beforeDeploy.push('called')
			},
		})
		const failures: Array<{ input: ProviderRegistrationInput; message: string }> = [
			{ input: { app: { ...app, id: 'other' }, environment: environment() }, message: 'Zerops environment belongs to app `notes`, expected `other`' },
			{ input: { app, environment: environment({ env: 'stage' }) }, message: 'Zerops deployment namespace has different environment coordinates' },
			{ input: { app, environment: environment({ namespace: undefined }) }, message: 'Zerops environment requires a deployment namespace' },
			{
				input: { app, environment: environment({ namespace: { ...readyNamespace(), exclusiveAppId: 'other' } }) },
				message: 'Zerops deployment namespace is exclusive to app `other`',
			},
		]
		for (const kind of ['target', 'artifact', 'namespace target']) {
			for (const provider of ['other', 'zerops']) {
				const invalid = { provider, version: 0, payload: {} }
				failures.push({
					input: {
						app,
						environment: environment(
							kind === 'namespace target'
								? { namespace: { ...readyNamespace(), target: invalid } }
								: kind === 'target'
								? { target: invalid }
								: { artifact: invalid },
						),
					},
					message: provider === 'other'
						? `${kind} belongs to provider "other", expected "zerops"`
						: `${kind} schema version 0 is not supported by provider "zerops"`,
				})
			}
		}
		const resolve = control.resolveSource
		if (resolve === undefined) throw new Error('expected source resolution')
		for (const { input, message } of failures) {
			expect(() => control.normalizeRegistration(input)).toThrow(new Error(message))
			await expect(control.deploy({ ...deployInput(recorded), ...input })).rejects.toThrow(new Error(message))
			await expect(resolve({ ...input, runId: 'run-1', signal: new AbortController().signal })).rejects.toThrow(new Error(message))
		}
		expect(sourceCalls).toEqual([])
		expect(recorded.calls).toEqual([])
		expect(recorded.envWrites).toEqual([])
		expect(recorded.beforeDeploy).toEqual([])
	})

	test('exposes namespace lifecycle only when its installation configuration is composed', () => {
		const withoutNamespaces = createTestControlProvider({ accessToken: 'zt-secret', api: makeApi(recorded) })
		const withNamespaces = createTestControlProvider({
			accessToken: 'zt-secret',
			api: makeApi(recorded),
			namespaces: {
				clientId: 'client-1',
				proxyBuildFromGit: 'https://github.com/contember/fabrika-platform',
				iamUrl: 'https://iam.example.test',
				iamKey: 'proxy-key',
			},
		})
		const value: ProviderDeploymentNamespace = {
			id: 'apps-prod',
			env: 'prod',
			target: {
				provider: 'zerops',
				version: zeropsNamespaceTargetCodec.version,
				payload: {},
			},
		}
		if (withNamespaces.namespaces === undefined) {
			throw new Error('expected namespace capabilities')
		}

		expect(withoutNamespaces.namespaces).toBeUndefined()
		expect(zeropsNamespaceTargetCodec.decode(withNamespaces.namespaces.normalize(value).target.payload)).toMatchObject({
			projectName: 'apps-prod',
			corePackage: 'LIGHT',
			managed: true,
			ready: false,
		})
	})

	test('prepares codeless services and discovers the deploy-service id', async () => {
		const api = makeApi(recorded, () => 'ACTIVE', true)
		const timeline: string[] = []
		let imported = false
		let polls = 0
		const control = createTestControlProvider({
			accessToken: 'zt-secret',
			api: {
				...api,
				findService: async (input) => imported ? api.findService(input) : null,
				importServices: async (input) => {
					imported = true
					return api.importServices(input)
				},
				getProcess: async ({ processId, signal }) => {
					timeline.push(`process:${processId}`)
					polls++
					return { ...await api.getProcess({ processId, signal }), status: polls === 1 ? 'RUNNING' : 'FINISHED' }
				},
				getService: async (input) => {
					timeline.push('read-service')
					return api.getService(input)
				},
			},
			sleep: async () => {},
			namespaces: {
				clientId: 'client-1',
				proxyBuildFromGit: 'https://github.com/contember/fabrika-platform',
				iamUrl: 'https://iam.example.test',
				iamKey: 'proxy-key',
			},
		})
		const prepare = control.namespaces?.prepareRegistration
		if (prepare === undefined) {
			throw new Error('expected registration preparation')
		}
		const prepared = await prepare({
			registration: {
				app,
				environment: environment({
					target: { provider: 'zerops', version: zeropsStoredTargetCodec.version, payload: {} },
				}),
			},
			signal: new AbortController().signal,
		})

		expect(prepared.environment.target.payload).toEqual({ serviceId: 'service-1' })
		expect(recorded.imports).toHaveLength(1)
		expect(recorded.imports[0]?.projectId).toBe('project-1')
		expect(recorded.imports[0]?.yaml).toContain('startWithoutCode: true')
		expect(recorded.imports[0]?.yaml).toContain('override: false')
		const marker = recorded.envWrites.find((entry) => entry.key === 'FABRIKA_MENV_PROTOCOL')
		if (marker === undefined) throw new Error('missing ownership marker')
		expect(marker.value).toContain('bootstrap-1')
		expect(await control.deploy({ ...deployInput(recorded), environment: prepared.environment })).toEqual({ state: 'succeeded' })
		expect(recorded.envWrites.filter((entry) => entry.key === 'FABRIKA_MENV_PROTOCOL')).toEqual([marker])
	})

	test('refuses an import collision after an absent lookup without retrying or adopting the raced service', async () => {
		let racedServiceExists = false
		const collision = new ZeropsApiError('zerops: service name unavailable', 400, 'serviceStackNameUnavailable')
		const control = createTestControlProvider({
			accessToken: 'zt-secret',
			api: {
				...makeApi(recorded),
				findService: async ({ hostname }) => {
					recorded.calls.push('findService')
					return racedServiceExists ? { id: 'foreign-service', name: hostname } : null
				},
				importServices: async ({ projectId, yaml }) => {
					recorded.calls.push('importServices')
					recorded.imports.push({ projectId, yaml })
					racedServiceExists = true
					throw collision
				},
			},
			namespaces: {
				clientId: 'client-1',
				proxyBuildFromGit: 'https://github.com/contember/fabrika-platform',
				iamUrl: 'https://iam.example.test',
				iamKey: 'proxy-key',
			},
		})
		const prepare = control.namespaces?.prepareRegistration
		if (prepare === undefined) throw new Error('expected registration preparation')
		await expect(prepare({ registration: { app, environment: environment() }, signal: new AbortController().signal })).rejects.toBe(collision)
		expect(recorded.calls).toEqual(['findService', 'importServices'])
		expect(recorded.imports).toHaveLength(1)
		expect(recorded.imports[0]?.yaml).toContain('override: false')
	})

	for (const reportedDeployService of [true, false]) {
		test(`awaits every import process before ${reportedDeployService ? 'returning the reported service' : 'refusing missing creation evidence'}`, async () => {
			const sleeping = Promise.withResolvers<void>()
			const release = Promise.withResolvers<void>()
			let settled = false
			let completed = false
			let imported = false
			const base = makeApi(recorded, () => 'ACTIVE', true)
			const control = createTestControlProvider({
				accessToken: 'zt-secret',
				api: {
					...base,
					getService: async (input) => ({
						...await base.getService(input),
						name: input.serviceId === 'service-2' ? 'notesworker' : reportedDeployService ? 'notes' : 'notesdb',
					}),
					findService: async () => {
						recorded.calls.push('findService')
						return imported ? { id: 'service-1', name: 'notes' } : null
					},
					importServices: async ({ projectId }) => {
						imported = true
						return {
							projectId,
							services: [
								{
									id: 'service-1',
									name: reportedDeployService ? 'notes' : 'notesdb',
									processes: [{ id: 'create', actionName: 'stack.create', serviceStackId: 'service-1' }, {
										id: 'deploy',
										actionName: 'stack.deploy',
										serviceStackId: 'service-1',
										appVersionId: 'bootstrap-1',
									}],
								},
								{ id: 'service-2', name: 'notesworker', processes: [{ id: 'worker-create', actionName: 'stack.create', serviceStackId: 'service-2' }] },
							],
						}
					},
					getProcess: async ({ processId }) => {
						recorded.calls.push(processId)
						return {
							id: processId,
							status: processId === 'worker-create' && !settled ? 'RUNNING' : 'FINISHED',
							serviceStackId: processId === 'worker-create' ? 'service-2' : 'service-1',
							actionName: processId === 'deploy' ? 'stack.deploy' : 'stack.create',
							...(processId === 'deploy' ? { appVersionId: 'bootstrap-1' } : {}),
						}
					},
				},
				sleep: async () => {
					sleeping.resolve()
					await release.promise
				},
				namespaces: {
					clientId: 'client-1',
					proxyBuildFromGit: 'https://github.com/contember/fabrika-platform',
					iamUrl: 'https://iam.example.test',
					iamKey: 'proxy-key',
				},
			})
			const prepare = control.namespaces?.prepareRegistration
			if (prepare === undefined) throw new Error('expected registration preparation')
			const workerConfig: ZeropsAppConfig = {
				...config,
				target: {
					...config.target,
					deployService: 'notes',
					services: () => [{ hostname: 'notes', type: 'alpine/bun@1.3' }, { hostname: 'notesworker', type: 'alpine/bun@1.3' }],
				},
			}
			const preparation = prepare({
				registration: {
					app,
					environment: environment({
						artifact: {
							provider: 'zerops',
							version: zeropsArtifactCodec.version,
							payload: zeropsArtifactCodec.encode(compileFabrikaManifest(workerConfig, 'prod', SOURCE_DESCRIPTOR)),
						},
					}),
				},
				signal: new AbortController().signal,
			}).then((result) => {
				completed = true
				return result
			})
			await sleeping.promise
			try {
				expect(completed).toBe(false)
				expect(recorded.calls).toEqual(['findService', 'findService', 'create', 'deploy', 'worker-create'])
			} finally {
				settled = true
				release.resolve()
			}
			if (reportedDeployService) {
				const prepared = await preparation
				expect(prepared.environment.target.payload).toEqual({ serviceId: 'service-1' })
			} else {
				await expect(preparation).rejects.toThrow('incomplete service receipts')
				expect(recorded.envWrites).toEqual([])
			}
			expect(recorded.calls).toEqual([
				'findService',
				'findService',
				'create',
				'deploy',
				'worker-create',
				'worker-create',
			])
		})
	}

	test('fails registration when an import process fails without discovering a service', async () => {
		const control = createTestControlProvider({
			accessToken: 'zt-secret',
			api: {
				...makeApi(recorded),
				findService: async () => {
					recorded.calls.push('findService')
					return null
				},
				importServices: async ({ projectId }) => ({
					projectId,
					services: [{ id: 'service-1', name: 'notes', processes: [{ id: 'create' }, { id: 'deploy' }] }],
				}),
				getProcess: async ({ processId }) => {
					recorded.calls.push(processId)
					return { id: processId, status: processId === 'create' ? 'FINISHED' : 'FAILED' }
				},
			},
			namespaces: {
				clientId: 'client-1',
				proxyBuildFromGit: 'https://github.com/contember/fabrika-platform',
				iamUrl: 'https://iam.example.test',
				iamKey: 'proxy-key',
			},
		})
		const prepare = control.namespaces?.prepareRegistration
		if (prepare === undefined) throw new Error('expected registration preparation')
		await expect(prepare({ registration: { app, environment: environment() }, signal: new AbortController().signal })).rejects.toThrow(
			'the notes import finished as FAILED',
		)
		expect(recorded.calls).toEqual(['findService', 'create', 'deploy'])
	})

	test('refuses to adopt existing services without a registration receipt', async () => {
		const control = createTestControlProvider({
			accessToken: 'zt-secret',
			api: makeApi(recorded),
			namespaces: {
				clientId: 'client-1',
				proxyBuildFromGit: 'https://github.com/contember/fabrika-platform',
				iamUrl: 'https://iam.example.test',
				iamKey: 'proxy-key',
			},
		})
		const prepare = control.namespaces?.prepareRegistration
		if (prepare === undefined) throw new Error('expected registration preparation')

		await expect(prepare({
			registration: {
				app,
				environment: environment({ target: { provider: 'zerops', version: zeropsStoredTargetCodec.version, payload: {} } }),
			},
			signal: new AbortController().signal,
		})).rejects.toThrow('refusing adoption')
		expect(recorded.imports).toEqual([])
	})

	test('updates a trusted existing registration without importing its services', async () => {
		const api = makeApi(recorded)
		const control = createTestControlProvider({
			accessToken: 'zt-secret',
			api: {
				...api,
				findService: async (input) => ({ ...await api.getService({ serviceId: 'service-1', signal: input.signal }), base: 'alpine/bun@1.3' }),
			},
			namespaces: {
				clientId: 'client-1',
				proxyBuildFromGit: 'https://github.com/contember/fabrika-platform',
				iamUrl: 'https://iam.example.test',
				iamKey: 'key',
			},
		})
		const prepare = control.namespaces?.prepareRegistration
		if (prepare === undefined) throw new Error('expected registration preparation')
		const existingRegistration = { app, environment: environment() }
		const registration = {
			app,
			environment: environment({
				domain: 'updated.example.test',
				target: { provider: 'zerops', version: zeropsStoredTargetCodec.version, payload: {} },
			}),
		}
		const updated = await prepare({ registration, existingRegistration, signal: new AbortController().signal })
		expect(updated.environment.domain).toBe('updated.example.test')
		expect(updated.environment.target).toEqual(existingRegistration.environment.target)
		expect(recorded.imports).toEqual([])
		await expect(prepare({ registration: existingRegistration, signal: new AbortController().signal })).rejects.toThrow('refusing adoption')
	})

	test('refuses mismatched trusted ownership, topology, requested ids, and remote identities', async () => {
		const api = makeApi(recorded)
		let remoteId = 'service-1'
		const control = createTestControlProvider({
			accessToken: 'zt-secret',
			api: { ...api, findService: async ({ signal }) => ({ ...await api.getService({ serviceId: remoteId, signal }), base: 'alpine/bun@1.3' }) },
			namespaces: {
				clientId: 'client-1',
				proxyBuildFromGit: 'https://github.com/contember/fabrika-platform',
				iamUrl: 'https://iam.example.test',
				iamKey: 'key',
			},
		})
		const prepare = control.namespaces?.prepareRegistration
		if (prepare === undefined) throw new Error('expected registration preparation')
		const existingRegistration = { app, environment: environment() }
		const changedTopology = compileFabrikaManifest(
			{
				...config,
				target: {
					...config.target,
					services: () => [{ hostname: 'notes', type: 'alpine/bun@1.3', minContainers: 2 }],
				},
			},
			'prod',
			SOURCE_DESCRIPTOR,
		)
		for (
			const changed of [
				environment({ namespace: { ...readyNamespace(), id: 'other-namespace' } }),
				environment({ target: { provider: 'zerops', version: zeropsStoredTargetCodec.version, payload: { serviceId: 'invented' } } }),
				environment({ artifact: { provider: 'zerops', version: zeropsArtifactCodec.version, payload: zeropsArtifactCodec.encode(changedTopology) } }),
			]
		) {
			await expect(prepare({ registration: { app, environment: changed }, existingRegistration, signal: new AbortController().signal })).rejects.toThrow(
				'changed',
			)
		}
		remoteId = 'replacement-service'
		await expect(prepare({ registration: existingRegistration, existingRegistration, signal: new AbortController().signal })).rejects.toThrow(
			'different remote deploy service id',
		)
		expect(recorded.imports).toEqual([])
	})

	test('refuses a partial declared-service set without importing anything', async () => {
		const partialConfig: ZeropsAppConfig = {
			id: 'notes',
			target: {
				platform: 'zerops',
				services: () => [
					{ hostname: 'notes', type: 'alpine/bun@1.3' },
					{ hostname: 'notesdb', type: 'postgresql:single@18' },
				],
				deployService: 'notes',
			},
		}
		const partialManifest = compileFabrikaManifest(partialConfig, 'prod', SOURCE_DESCRIPTOR)
		const api = makeApi(recorded)
		const control = createTestControlProvider({
			accessToken: 'zt-secret',
			api: { ...api, findService: async ({ hostname }) => hostname === 'notes' ? { id: 'service-1', name: hostname } : null },
			namespaces: {
				clientId: 'client-1',
				proxyBuildFromGit: 'https://github.com/contember/fabrika-platform',
				iamUrl: 'https://iam.example.test',
				iamKey: 'proxy-key',
			},
		})
		const prepare = control.namespaces?.prepareRegistration
		if (prepare === undefined) throw new Error('expected registration preparation')

		await expect(prepare({
			registration: {
				app,
				environment: environment({
					target: { provider: 'zerops', version: zeropsStoredTargetCodec.version, payload: {} },
					artifact: {
						provider: 'zerops',
						version: zeropsArtifactCodec.version,
						payload: zeropsArtifactCodec.encode(partialManifest),
					},
				}),
			},
			signal: new AbortController().signal,
		})).rejects.toThrow('only 1 of 2 declared services')
		expect(recorded.imports).toEqual([])
	})

	test('derives reserved and app-owned claims from the canonical structured import', () => {
		const control = createTestControlProvider({
			accessToken: 'zt-secret',
			api: makeApi(recorded),
			namespaces: {
				clientId: 'client-1',
				proxyBuildFromGit: 'https://github.com/contember/fabrika-platform',
				iamUrl: 'https://iam.example.test',
				iamKey: 'proxy-key',
			},
		})
		if (control.namespaces === undefined) throw new Error('expected namespace capabilities')
		const namespace = control.namespaces.normalize({
			id: 'apps-prod',
			env: 'prod',
			target: {
				provider: 'zerops',
				version: zeropsNamespaceTargetCodec.version,
				payload: zeropsNamespaceTargetCodec.encode(zeropsNamespacePreset({
					preset: 'cheap',
					env: 'prod',
					projectName: 'apps-prod',
					proxyBuildFromGit: 'https://github.com/contember/fabrika-platform',
				})),
			},
		})
		const namespacedConfig: ZeropsAppConfig = {
			id: 'notes',
			target: {
				platform: 'zerops',
				services: () => [
					{ hostname: zeropsSharedServiceHostname('notes', 'api'), type: 'alpine/bun@1.3' },
					{ hostname: zeropsSharedServiceHostname('notes', 'db'), type: 'postgresql:single@18' },
				],
				deployService: 'notesapi',
				proxy: { upstream: 'notesapi:3000', gates: { rules: [] } },
			},
		}
		const registration = control.normalizeRegistration({
			app,
			environment: environment({
				namespace,
				artifact: {
					provider: 'zerops',
					version: zeropsArtifactCodec.version,
					payload: zeropsArtifactCodec.encode(compileFabrikaManifest(namespacedConfig, 'prod', SOURCE_DESCRIPTOR)),
				},
			}),
		})

		expect(control.namespaces.namespaceResourceClaims(namespace)).toEqual(['service:proxy', 'service:postgres'])
		expect(control.namespaces.registrationResourceClaims(registration)).toEqual(['service:notesapi', 'service:notesdb'])
	})

	test('rejects shared prefix, reserved service, and missing namespace resource requirements', () => {
		const control = createTestControlProvider({
			accessToken: 'zt-secret',
			api: makeApi(recorded),
			namespaces: {
				clientId: 'client-1',
				proxyBuildFromGit: 'https://github.com/contember/fabrika-platform',
				iamUrl: 'https://iam.example.test',
				iamKey: 'proxy-key',
			},
		})
		if (control.namespaces === undefined) throw new Error('expected namespace capabilities')
		const namespace = control.namespaces.normalize({
			id: 'apps-prod',
			env: 'prod',
			target: {
				provider: 'zerops',
				version: zeropsNamespaceTargetCodec.version,
				payload: zeropsNamespaceTargetCodec.encode(zeropsNamespacePreset({
					preset: 'mid',
					env: 'prod',
					projectName: 'apps-prod',
					proxyBuildFromGit: 'https://github.com/contember/fabrika-platform',
				})),
			},
		})
		const claimsFor = (candidate: ZeropsAppConfig, selectedNamespace = namespace): readonly string[] => {
			const registration = control.normalizeRegistration({
				app,
				environment: environment({
					namespace: selectedNamespace,
					artifact: {
						provider: 'zerops',
						version: zeropsArtifactCodec.version,
						payload: zeropsArtifactCodec.encode(compileFabrikaManifest(candidate, 'prod', SOURCE_DESCRIPTOR)),
					},
				}),
			})
			return control.namespaces?.registrationResourceClaims(registration) ?? []
		}
		const target = (hostname: string): ZeropsAppConfig => ({
			id: 'notes',
			target: { platform: 'zerops', services: () => [{ hostname, type: 'alpine/bun@1.3' }] },
		})

		expect(() => claimsFor(target('otherapi'))).toThrow('app prefix')
		const exclusive = { ...namespace, exclusiveAppId: 'notes' }
		expect(() => claimsFor(target('proxy'), exclusive)).toThrow('reserved')
		expect(() =>
			claimsFor({
				...target('notesapi'),
				target: {
					...target('notesapi').target,
					namespaceResources: [{
						resourceKey: 'service:postgres',
						hostname: 'postgres',
						connectionString: ZEROPS_SHARED_POSTGRES_CONNECTION_STRING,
					}],
				},
			})
		).toThrow('does not provide')
		expect(claimsFor(target('api'), exclusive)).toEqual(['service:api'])
	})
})

describe('Zerops ControlProvider lifecycle', () => {
	test('preserves baseline hook aliasing: detached import edits and shared pipeline edits in runtime artifact identity', async () => {
		const manifest = compileFabrikaManifest(
			{
				...config,
				pipeline: { secrets: ['TOKEN'], vars: ['IMAGE_TAG'] },
				target: { ...config.target, services: () => [{ hostname: 'notes', type: 'alpine/bun@1.3', verticalAutoscaling: { minRam: 0.25 } }] },
			},
			'prod',
			SOURCE_DESCRIPTOR,
		)
		const input = {
			...deployInput(recorded),
			environment: environment({
				artifact: { provider: 'zerops', version: zeropsArtifactCodec.version, payload: zeropsArtifactCodec.encode(manifest) },
			}),
		}
		const originalPayload = structuredClone(input.environment.artifact.payload)
		const originalHash = await hashFabrikaManifest(manifest)
		let runtimeHash: string | undefined
		let checkpoint: JsonValue | undefined
		let hookCalls = 0
		const control = createTestControlProvider({
			accessToken: 'token',
			api: makeApi(recorded),
			beforeDeploy: async ({ artifact }) => {
				hookCalls++
				expect(artifact).toEqual(manifest)
				expect(await hashFabrikaManifest(artifact)).toBe(originalHash)
				artifact.app.pipeline.secrets.push('HOOK_SECRET')
				artifact.app.pipeline.vars.push('HOOK_VAR')
				const sizing: unknown = Reflect.get(artifact.target.importDocument.services[0] ?? {}, 'verticalAutoscaling')
				if (typeof sizing !== 'object' || sizing === null || Array.isArray(sizing)) throw new Error('expected service sizing')
				Reflect.set(sizing, 'minRam', 1)
			},
			execute: async (provider, run) => {
				const artifact = zeropsArtifactCodec.decode(run.artifact.payload)
				expect(artifact.app.pipeline).toEqual({ secrets: ['TOKEN', 'HOOK_SECRET'], vars: ['IMAGE_TAG', 'HOOK_VAR'] })
				expect(artifact.target).toEqual(manifest.target)
				runtimeHash = await hashFabrikaManifest(artifact)
				expect(runtimeHash).not.toBe(originalHash)
				return executeProvider(provider, run)
			},
		})
		const separatelyNormalizedArtifact = control.normalizeRegistration(input).environment.artifact
		expect(
			await control.deploy({
				...input,
				events: {
					...input.events,
					checkpoint: async (value) => {
						checkpoint = value
					},
				},
			}),
		).toEqual({ state: 'succeeded' })
		expect(hookCalls).toBe(1)
		expect(input.environment.artifact.payload).toEqual(originalPayload)
		expect(separatelyNormalizedArtifact.payload).toEqual(originalPayload)
		expect(recorded.imports).toEqual([])
		const state = await verifyManagedCheckpoint(checkpoint)
		if (runtimeHash === undefined) throw new Error('expected runtime artifact hash')
		expect(state.originalArtifactSha256).toBe(runtimeHash)
		expect(state.descriptorSha256).toBe(SOURCE_DESCRIPTOR.sha256)
	})
	for (const active of ['older-version', 'all-absent-version']) {
		test(`admits exact retained ${active} after rollback without selecting the latest run`, async () => {
			const base = makeApi(recorded)
			const checkpoint = await verifyManagedCheckpoint(await checkpointFor('build_triggered'))
			const lookups: string[] = []
			const control = createTestControlProvider({
				accessToken: 'token',
				api: {
					...base,
					getService: async (input) => ({ ...await base.getService(input), activeAppVersionId: active }),
				},
			})
			expect(
				await control.deploy({
					...deployInput(recorded),
					readRetainedCheckpoint: async (id) => {
						lookups.push(id)
						return encodeManagedCheckpoint({ ...checkpoint, appVersionId: active, runId: 'historical-run' })
					},
				}),
			).toEqual({ state: 'succeeded' })
			expect(lookups).toEqual([active])
			expect(recorded.envWrites).toEqual([])
		})
	}

	for (const fault of ['missing-marker', 'literal-canonical', 'missing-history', 'wrong-history']) {
		test(`refuses ${fault} before hooks, import, reservation, or managed writes`, async () => {
			const base = makeApi(recorded)
			const control = createTestControlProvider({
				accessToken: 'token',
				api: {
					...base,
					getService: async (input) => ({
						...await base.getService(input),
						activeAppVersionId: fault.includes('history') ? 'old-version' : 'bootstrap-1',
					}),
					listServiceEnv: async (input) =>
						fault === 'missing-marker'
							? []
							: [
								...await base.listServiceEnv(input),
								...(fault === 'literal-canonical' ? [{ id: 'literal', key: 'FABRIKA_RELEASE', content: 'unsafe-literal' }] : []),
							],
				},
				beforeDeploy: async () => {
					recorded.beforeDeploy.push('called')
				},
			})
			await expect(
				control.deploy({
					...deployInput(recorded),
					...(fault === 'wrong-history'
						? { readRetainedCheckpoint: async () => checkpointFor('build_triggered') }
						: {}),
				}),
			).rejects.toThrow()
			expect(recorded.calls).toEqual([])
			expect(recorded.envWrites).toEqual([])
			expect(recorded.beforeDeploy).toEqual([])
		})
	}

	test('observes frozen submitted coordinates after artifact drift without reconciling the replacement schema', async () => {
		let status: ZeropsAppVersionStatus = 'BUILDING'
		const control = createTestControlProvider({
			accessToken: 'token',
			propustkaUrl: 'https://iam.test',
			api: makeApi(recorded, () => status),
			reconcileSchema: async () => {
				recorded.calls.push('schema')
			},
		})
		if (control.reconcile === undefined) throw new Error('missing reconcile')
		const changed = compileFabrikaManifest({ ...config, schema: SCHEMA }, 'prod', SOURCE_DESCRIPTOR)
		const input = {
			runId: 'run-1',
			externalId: 'version-1',
			providerState: await checkpointFor('build_trigger_requested'),
			signal: new AbortController().signal,
			checkpoint: async () => {},
			environment: environment({ artifact: { provider: 'zerops', version: zeropsArtifactCodec.version, payload: zeropsArtifactCodec.encode(changed) } }),
		}
		expect(await control.reconcile(input)).toEqual({ state: 'running' })
		status = 'ACTIVE'
		expect(await control.reconcile(input)).toEqual({ state: 'failed' })
		expect(recorded.calls).toEqual(['getAppVersion:version-1', 'getAppVersion:version-1'])
	})

	test('recovery refuses pending staging without reading any current secret catalog or submitting', async () => {
		const checkpoint = await verifyManagedCheckpoint(await checkpointFor('managed_env_staging'))
		const names = await managedReferenceNames(checkpoint)
		const control = createTestControlProvider({ accessToken: 'token', api: makeApi(recorded) })
		if (control.reconcile === undefined) throw new Error('missing reconcile')
		expect(
			await control.reconcile({
				runId: 'run-1',
				externalId: 'version-1',
				environment: environment(),
				signal: new AbortController().signal,
				checkpoint: async () => {
					throw new Error('must not advance')
				},
				providerState: encodeManagedCheckpoint({
					...checkpoint,
					phase: 'managed_env_staging',
					binding: { ...checkpoint.binding, FABRIKA_RELEASE: { state: 'pending', referenceName: names.FABRIKA_RELEASE } },
				}),
			}),
		).toEqual({ state: 'failed' })
		expect(recorded.calls).toEqual(['deleteAppVersion:version-1', 'getAppVersion:version-1'])
		expect(recorded.envWrites).toEqual([])
	})

	for (const name of ['FABRIKA_MENV_PROTOCOL', 'FABRIKA_MENV_CUSTOM', 'FABRIKA_RELEASE']) {
		test(`refuses reserved secret ${name} on put and delete before mutation`, async () => {
			const control = createTestControlProvider({ accessToken: 'token', api: makeApi(recorded) })
			if (control.secrets === undefined) throw new Error('missing secrets')
			await expect(control.secrets.put({ environment: environment(), name, value: 'secret' })).rejects.toThrow('managed-environment')
			await expect(control.secrets.delete({ environment: environment(), name })).rejects.toThrow('managed-environment')
			expect(recorded.envWrites).toEqual([])
			expect(recorded.envDeletes).toEqual([])
		})
	}

	for (const failure of ['upload', 'rejected-trigger', 'ambiguous-trigger']) {
		test(`stateful cleanup settles ${failure} only when the external version is confirmed absent`, async () => {
			let exists = true
			let deletes = 0
			let submissions = 0
			const absent = () => new ZeropsApiError('version absent', 400, 'appVersionNotFound')
			const api: ZeropsApi = {
				...makeApi(recorded),
				deleteAppVersion: async () => {
					if (!exists) throw absent()
					exists = false
					deletes++
				},
				getAppVersion: async ({ appVersionId }) => {
					if (!exists) throw absent()
					return { id: appVersionId, status: 'UPLOADING' }
				},
				buildAndDeployAppVersion: async () => {
					submissions++
					if (failure === 'rejected-trigger') throw new ZeropsApiError('rejected', 400, 'invalidDescriptor')
					throw new Error('lost response')
				},
			}
			const source = makeSource()
			const control = createTestControlProvider({
				accessToken: 'token',
				api,
				source: {
					...source,
					upload: async (input) => {
						if (failure === 'upload') throw new Error('upload failed')
						return source.upload(input)
					},
				},
				sleep: async () => {
					if (failure !== 'upload') throw new Error('poll budget exhausted')
				},
			})
			expect(await control.deploy(deployInput(recorded))).toEqual({ state: failure === 'upload' ? 'failed' : 'running' })
			expect(deletes).toBe(failure === 'upload' ? 1 : 0)
			expect(submissions).toBe(failure === 'upload' ? 0 : 1)
		})
	}

	for (const { status, code } of [{ status: 400, code: 'otherError' }, { status: 404, code: 'appVersionNotFound' }]) {
		test(`absence recovery refuses an unverified ${status}/${code} error`, async () => {
			const control = createTestControlProvider({
				accessToken: 'token',
				sleep: async () => {},
				api: {
					...makeApi(recorded),
					getAppVersion: async () => {
						throw new ZeropsApiError('unverified absence', status, code)
					},
				},
			})
			if (control.reconcile === undefined) throw new Error('missing recovery')
			expect(
				await control.reconcile({
					runId: 'run-1',
					externalId: 'version-1',
					environment: environment(),
					signal: new AbortController().signal,
					providerState: await checkpointFor('build_trigger_requested'),
					checkpoint: async () => {},
				}),
			).toEqual({ state: 'running' })
		})
	}
	test('lease loss during upload never cancels source, deletes a version, or submits a build', async () => {
		const controller = new AbortController()
		const sourceCalls: string[] = []
		const reason = new ProviderInvocationAbort('lease_lost')
		const control = createTestControlProvider({
			accessToken: 'token',
			api: makeApi(recorded),
			source: {
				...makeSource(sourceCalls),
				upload: async () => {
					controller.abort(reason)
					throw reason
				},
			},
		})
		await expect(control.deploy({ ...deployInput(recorded), signal: controller.signal })).rejects.toBe(reason)
		expect(recorded.calls).toEqual(['createAppVersion:service-1'])
		expect(sourceCalls).toEqual([])
	})
	test('a cancel acknowledgement stays pending until the version itself settles, including activation winning the race', async () => {
		let status: ZeropsAppVersionStatus = 'BUILDING'
		const control = createTestControlProvider({ accessToken: 'token', api: makeApi(recorded, () => status) })
		if (control.cancel === undefined) throw new Error('missing cancellation')
		const input = {
			runId: 'run-1',
			externalId: 'version-1',
			environment: environment(),
			signal: new AbortController().signal,
			providerState: await checkpointFor('build_triggered'),
		}
		expect(await control.cancel(input)).toEqual({ state: 'pending' })
		expect(recorded.calls).toEqual(['getAppVersion:version-1', 'cancelBuild:version-1', 'getAppVersion:version-1'])
		status = 'ACTIVE'
		expect(await control.cancel(input)).toEqual({ state: 'settled' })
		expect(recorded.calls.filter((call) => call.startsWith('cancelBuild'))).toHaveLength(1)
	})

	test('a failed engine wait with durable submission intent remains unresolved while UPLOADING', async () => {
		const control = createTestControlProvider({
			accessToken: 'token',
			api: makeApi(recorded, () => 'UPLOADING'),
			sleep: async () => {},
			execute: async (_provider, run) => {
				await run.events.externalId('version-1', await checkpointFor('build_trigger_requested'))
				return { state: 'failed' }
			},
		})
		expect(await control.deploy(deployInput(recorded))).toEqual({ state: 'running' })
		expect(recorded.calls).toEqual(['getAppVersion:version-1'])
		if (control.cancel === undefined) throw new Error('missing cancellation')
		expect(
			await control.cancel({
				runId: 'run-1',
				externalId: 'version-1',
				environment: environment(),
				signal: new AbortController().signal,
				providerState: await checkpointFor('build_trigger_requested'),
			}),
		).toEqual({ state: 'pending' })
		expect(recorded.calls).toEqual(['getAppVersion:version-1', 'getAppVersion:version-1'])
	})
	test('refuses a descriptor that drifted after registration before it resolves the source', async () => {
		const resolutions: unknown[] = []
		const source: ZeropsSourceClient = {
			...makeSource([]),
			resolve: async (input) => {
				resolutions.push(input)
				return { runId: input.runId, commitSha: COMMIT_SHA, descriptorSha256: input.descriptorSha256 }
			},
		}
		const control = createTestControlProvider({ accessToken: 'zt-secret', api: makeApi(recorded), source })
		const signal = new AbortController().signal
		const drifted = compileFabrikaManifest(config, 'prod', {
			...SOURCE_DESCRIPTOR,
			contents: `${SOURCE_DESCRIPTOR.contents}# changed after registration\n`,
		})
		const resolveSource = control.resolveSource
		if (resolveSource === undefined) throw new Error('expected source resolution')
		await expect(resolveSource({
			runId: 'run-2',
			app,
			environment: environment({
				artifact: {
					provider: 'zerops',
					version: zeropsArtifactCodec.version,
					payload: zeropsArtifactCodec.encode(drifted),
				},
			}),
			signal,
		})).rejects.toThrow('source descriptor digest')
		expect(resolutions).toHaveLength(0)
		expect(recorded.calls).toEqual([])
	})

	test('routes two keyed connections through exact v2 resolve and upload bindings', async () => {
		const calls: string[] = []
		const source: ZeropsSourceClient & ZeropsSourceClientV2 = {
			...makeSource(calls),
			resolveV2: async (input) => {
				const binding = input.privateBinding
				if (binding === undefined) throw new Error('missing private binding')
				calls.push(`resolve-v2:${input.runId}:${binding.connectionId}:${binding.installationId}`)
				return { runId: input.runId, commitSha: input.expectedCommitSha ?? COMMIT_SHA, descriptorSha256: input.descriptorSha256 }
			},
			uploadV2: async (input) => {
				const binding = input.privateBinding
				if (binding === undefined) throw new Error('missing private binding')
				calls.push(`upload-v2:${input.runId}:${binding.connectionId}:${binding.installationId}`)
				return {
					runId: input.runId,
					appVersionId: input.appVersionId,
					commitSha: input.commitSha,
					descriptorSha256: input.descriptor.sha256,
				}
			},
		}
		const control = createTestControlProvider({ accessToken: 'zt-secret', api: makeApi(recorded), source })
		const binding1: ZeropsSourceTransportBinding = { connectionId: 'connection-1', installationId: 41, transportKind: 'keyed-v2' }
		const binding2: ZeropsSourceTransportBinding = { connectionId: 'connection-2', installationId: 42, transportKind: 'keyed-v2' }
		const app1 = { ...app, source: { ...app.source, githubConnectionId: binding1.connectionId, githubInstallationId: binding1.installationId } }
		const app2 = { ...app, source: { ...app.source, githubConnectionId: binding2.connectionId, githubInstallationId: binding2.installationId } }
		const signal = new AbortController().signal

		await Promise.all([
			control.resolveSourceWithBinding({ runId: 'run-1', app: app1, environment: environment(), signal, sourceBinding: binding1 }),
			control.resolveSourceWithBinding({ runId: 'run-2', app: app2, environment: environment(), signal, sourceBinding: binding2 }),
		])
		await Promise.all([
			control.deployWithBinding({ ...deployInput(recorded), runId: 'run-1', app: app1, sourceBinding: binding1 }),
			control.deployWithBinding({ ...deployInput(recorded), runId: 'run-2', app: app2, sourceBinding: binding2 }),
		])

		expect(calls).toContain('resolve-v2:run-1:connection-1:41')
		expect(calls).toContain('resolve-v2:run-2:connection-2:42')
		expect(calls).toContain('upload-v2:run-1:connection-1:41')
		expect(calls).toContain('upload-v2:run-2:connection-2:42')
		expect(calls.some((call) => call.startsWith('resolve:') || call.startsWith('upload:'))).toBe(false)
	})

	test('rejects partial, unbound, and swapped private source coordinates before source calls', async () => {
		const calls: string[] = []
		const control = createTestControlProvider({ accessToken: 'zt-secret', api: makeApi(recorded), source: makeSource(calls) })
		const signal = new AbortController().signal
		const partial = { ...app, source: { ...app.source, githubInstallationId: 42 } }
		expect(() => control.normalizeRegistration({ app: partial, environment: environment() })).toThrow('both connection and installation')
		const privateApp = { ...app, source: { ...app.source, githubConnectionId: 'connection-1', githubInstallationId: 42 } }
		if (control.resolveSource === undefined) throw new Error('expected source resolution')
		await expect(control.resolveSource({ runId: 'run-1', app: privateApp, environment: environment(), signal })).rejects.toThrow(
			'explicit transport binding',
		)
		await expect(control.resolveSourceWithBinding({
			runId: 'run-1',
			app: privateApp,
			environment: environment(),
			signal,
			sourceBinding: { connectionId: 'connection-2', installationId: 42, transportKind: 'keyed-v2' },
		})).rejects.toThrow('different application coordinates')
		expect(calls).toEqual([])
	})

	test('rejects structured manifest drift before beforeDeploy or the Zerops API', async () => {
		const manifest = compileFabrikaManifest(config, 'prod', SOURCE_DESCRIPTOR)
		const service = manifest.target.importDocument.services[0]
		if (service === undefined) throw new Error('expected a service')
		const drifted = {
			...manifest,
			target: {
				...manifest.target,
				importDocument: { services: [{ ...service, override: false }] },
			},
		}
		const control = createTestControlProvider({
			accessToken: 'zt-secret',
			api: makeApi(recorded),
			beforeDeploy: async () => {
				recorded.beforeDeploy.push('called')
			},
		})

		await expect(control.deploy({
			...deployInput(recorded),
			environment: environment({
				artifact: {
					provider: 'zerops',
					version: zeropsArtifactCodec.version,
					payload: zeropsArtifactCodec.encode(drifted),
				},
			}),
		})).rejects.toThrow('invariants')
		expect(recorded.beforeDeploy).toEqual([])
		expect(recorded.calls).toEqual([])
	})

	test('composes ephemeral credentials, runs beforeDeploy, and routes run events', async () => {
		let observedRun: RuntimeProviderRun | undefined
		const control = createTestControlProvider({
			accessToken: 'zt-secret',
			apiBaseUrl: 'https://api.test',
			propustkaUrl: 'https://iam.test',
			adminKey: 'px-secret',
			api: makeApi(recorded),
			beforeDeploy: async ({ appId, namespaceId, target }) => {
				recorded.beforeDeploy.push(`${appId}:${namespaceId}:${target.projectId}:${target.proxyServiceId}`)
				recorded.calls.push('beforeDeploy')
			},
			execute: async (provider, run) => {
				observedRun = run
				const session = await provider.open(run)
				for (const step of session.plan.steps) {
					await session.execute(step.id)
				}
				return { state: 'succeeded' }
			},
		})
		const outcome = await control.deploy(deployInput(recorded))
		if (observedRun === undefined) {
			throw new Error('expected execute to observe a runtime run')
		}
		const runtimeTarget = zeropsTargetCodec.decode(observedRun.target.payload)
		expect(runtimeTarget).toEqual({
			managedAdmission: { owner: managedOwner, markerRecordId: 'marker-1' },
			projectId: 'project-1',
			serviceId: 'service-1',
			accessToken: 'zt-secret',
			source: {
				runId: 'run-1',
				repository: { owner: 'acme', name: 'notes' },
				commitSha: COMMIT_SHA,
			},
			apiBaseUrl: 'https://api.test',
			propustkaUrl: 'https://iam.test',
			adminKey: 'px-secret',
		})
		expect(outcome).toEqual({ state: 'succeeded' })
		expect(recorded.beforeDeploy).toEqual(['notes:apps-prod:project-1:proxy-service-1'])
		expect(recorded.externalIds).toEqual(['version-1'])
		expect(recorded.triggers).toEqual([])
		expect(recorded.calls).toContain('createAppVersion:service-1')
		expect(recorded.calls).toContain('buildAndDeployAppVersion:version-1')
		expect(recorded.calls.indexOf('beforeDeploy')).toBeLessThan(recorded.calls.indexOf('createAppVersion:service-1'))
		expect(observedRun.cwd).toBe('apps/notes')
		expect(recorded.logs.join('\n')).not.toContain('zt-secret')
		expect(JSON.stringify(deployInput(recorded).environment)).not.toContain('zt-secret')
	})

	test('uses the same credential-free runtime coordinates for public and explicitly bound private repositories', async () => {
		const observed: Array<ZeropsRuntimeTarget['source']> = []
		const control = createTestControlProvider({
			accessToken: 'zt-secret',
			api: makeApi(recorded),
			execute: async (_provider, run) => {
				const target = zeropsTargetCodec.decode(run.target.payload)
				observed.push(target.source)
				return { state: 'succeeded' }
			},
		})

		await control.deploy({
			...deployInput(recorded),
			app: { ...app, source: { ...app.source, repoUrl: 'github.com/acme/notes', ref: COMMIT_SHA } },
		})
		await control.deployWithBinding({
			...deployInput(recorded),
			app: {
				...app,
				source: {
					...app.source,
					repoUrl: 'https://github.com/acme/notes',
					ref: COMMIT_SHA,
					githubConnectionId: 'connection-1',
					githubInstallationId: 42,
				},
			},
			sourceBinding: { connectionId: 'connection-1', installationId: 42, transportKind: 'keyed-v2' },
		})

		expect(observed).toEqual([
			{ runId: 'run-1', repository: { owner: 'acme', name: 'notes' }, commitSha: COMMIT_SHA },
			{ runId: 'run-1', repository: { owner: 'acme', name: 'notes' }, commitSha: COMMIT_SHA, githubInstallationId: 42 },
		])
		expect(environment().target.payload).toEqual({ serviceId: 'service-1' })
	})

	test('rejects credential-bearing and stateful repository URLs before platform mutation', async () => {
		const unsafe = [
			'https://git@github.com/acme/notes',
			'https://x-access-token:credential-must-not-leak@github.com/acme/notes',
			'https://github.com/acme/notes?token=credential-must-not-leak',
			'https://github.com/acme/notes#credential-must-not-leak',
			'file:/tmp/repo',
			'https:\\\\x-access-token:credential-must-not-leak@github.com/acme/notes',
			'https:////x-access-token:credential-must-not-leak@github.com/acme/notes',
			'http://github.com/acme/notes',
			' github.com/acme/notes',
			'github.com/acme/not es',
			'github.com/acme/notes\n',
			'github.com/acme/\u0000notes',
		]
		const control = createTestControlProvider({
			accessToken: 'zt-secret',
			api: makeApi(recorded),
			beforeDeploy: async () => {
				recorded.beforeDeploy.push('called')
			},
		})

		for (const repoUrl of unsafe) {
			await expect(control.deploy({
				...deployInput(recorded),
				app: { ...app, source: { ...app.source, repoUrl } },
			})).rejects.toThrow('source repository URL')
		}

		expect(recorded.beforeDeploy).toEqual([])
		expect(recorded.calls).toEqual([])
		expect(recorded.envWrites).toEqual([])
		expect(recorded.logs.join('\n')).not.toContain('credential-must-not-leak')
	})

	test('writes managed environment only to the app service and never to YAML or logs', async () => {
		const dsn = 'https://operations-public-key@errors.test/1'
		const control = createTestControlProvider({ accessToken: 'zt-secret', api: makeApi(recorded) })
		expect(
			await control.deploy({
				...deployInput(recorded),
				managedEnvironment: {
					...mapManagedKeys(() => null),
					FABRIKA_OPERATIONS_DSN: dsn,
					FABRIKA_RELEASE: 'fabrika/notes/prod/default/commit',
				},
			}),
		).toEqual({ state: 'succeeded' })
		const names = await managedReferenceNames({ projectId: 'project-1', serviceId: 'service-1', appVersionId: 'version-1' })
		expect(recorded.envWrites).toEqual([
			{ serviceId: 'service-1', key: names.FABRIKA_RELEASE, value: 'fabrika/notes/prod/default/commit' },
			{ serviceId: 'service-1', key: names.FABRIKA_OPERATIONS_DSN, value: dsn },
		])
		expect(recorded.imports).toEqual([])
		expect(recorded.logs.join('\n')).not.toContain(dsn)
	})

	test('records explicit absences without deleting the previous version backing records', async () => {
		const dsn = 'https://operations-public-key@errors.test/1'
		const release = 'fabrika/notes/prod/default/commit'
		const managed = {
			...mapManagedKeys(() => null),
			FABRIKA_OPERATIONS_DSN: dsn,
			FABRIKA_APP_ID: 'notes',
			FABRIKA_ENVIRONMENT: 'prod',
			FABRIKA_SERVICE_KEY: 'default',
			FABRIKA_RELEASE: release,
		}
		const api = makeApi(recorded)
		const control = createTestControlProvider({ accessToken: 'zt-secret', api })
		const input = deployInput(recorded)
		let retained: JsonValue | undefined
		expect(
			await control.deploy({
				...input,
				managedEnvironment: managed,
				events: {
					...input.events,
					checkpoint: async (value) => {
						retained = value
					},
				},
			}),
		).toEqual({ state: 'succeeded' })
		const prior = await verifyManagedCheckpoint(retained)
		const canonical = Object.entries(prior.binding).flatMap(([key, entry]) =>
			entry.state === 'confirmed' ? [{ id: `canonical-${key}`, key, content: `\${${entry.referenceName}}`, sensitive: false, type: 'USER' }] : []
		)
		const next = createTestControlProvider({
			accessToken: 'zt-secret',
			api: {
				...api,
				getService: async () => ({ id: 'service-1', name: 'notes', projectId: 'project-1', activeAppVersionId: 'version-1' }),
				listServiceEnv: async (request) => [...await api.listServiceEnv(request), ...canonical],
				createAppVersion: async () => ({ id: 'version-2', uploadUrl: 'https://upload.test/archive?signature=test' }),
			},
		})
		let final: JsonValue | undefined
		expect(
			await next.deploy({
				...deployInput(recorded),
				runId: 'run-2',
				managedEnvironment: mapManagedKeys(() => null),
				readRetainedCheckpoint: async (id) => {
					expect(id).toBe('version-1')
					return retained ?? null
				},
				events: {
					...input.events,
					checkpoint: async (value) => {
						final = value
					},
				},
			}),
		).toEqual({ state: 'succeeded' })

		expect(recorded.envWrites).toHaveLength(5)
		expect(recorded.envDeletes).toEqual([])
		expect((await verifyManagedCheckpoint(final)).binding).toEqual(mapManagedKeys(() => ({ state: 'absent' })))
		expect(recorded.logs.join('\n')).not.toContain(dsn)
		expect(recorded.logs.join('\n')).not.toContain(release)
	})

	test('dry-run names managed service values without mutating Zerops or exposing values', async () => {
		const dsn = 'https://operations-public-key@errors.test/1'
		const sourceCalls: string[] = []
		const control = createTestControlProvider({
			accessToken: 'zt-secret',
			api: makeApi(recorded),
			source: makeSource(sourceCalls),
			beforeDeploy: async () => {
				recorded.beforeDeploy.push('called')
			},
		})
		await control.deploy({
			...deployInput(recorded),
			dryRun: true,
			managedEnvironment: { ...mapManagedKeys(() => null), FABRIKA_OPERATIONS_DSN: dsn },
		})
		expect(recorded.envWrites).toEqual([])
		expect(recorded.calls).toEqual([])
		expect(recorded.beforeDeploy).toEqual([])
		expect(sourceCalls).toEqual([])
		expect(recorded.logs.join('\n')).toContain('[dry-run]')
		expect(recorded.logs.join('\n')).not.toContain(dsn)
	})

	test('places an app that consumes shared PostgreSQL into its namespace project', async () => {
		const sharedConfig: ZeropsAppConfig = {
			id: 'notes',
			target: {
				platform: 'zerops',
				services: () => [{ hostname: 'notesapi', type: 'alpine/bun@1.3' }],
				deployService: 'notesapi',
				namespaceResources: [useSharedPostgres()],
			},
		}
		const control = createTestControlProvider({
			accessToken: 'zt-secret',
			api: makeApi(recorded, () => 'ACTIVE', false, { ...managedOwner, hostname: 'notesapi' }),
			sleep: () => Promise.resolve(),
		})
		const manifest = compileFabrikaManifest(sharedConfig, 'prod', SOURCE_DESCRIPTOR)
		const input = deployInput(recorded)
		await control.deploy({
			...input,
			environment: environment({
				namespace: {
					...readyNamespace(),
					target: {
						provider: 'zerops',
						version: zeropsNamespaceTargetCodec.version,
						payload: zeropsNamespaceTargetCodec.encode({
							projectId: 'project-1',
							proxySource: PROXY_SOURCE,
							proxyServiceId: 'proxy-service-1',
							proxyBuildFromGit: 'https://github.com/contember/fabrika-platform',
							postgres: { type: 'postgresql:ha@18' },
							postgresServiceId: 'postgres-service-1',
							ready: true,
						}),
					},
				},
				artifact: {
					provider: 'zerops',
					version: zeropsArtifactCodec.version,
					payload: zeropsArtifactCodec.encode(manifest),
				},
			}),
		})

		expect(recorded.imports).toEqual([])
		expect(recorded.calls).toContain('createAppVersion:service-1')
		expect(manifest.target.namespaceResources).toEqual([{
			resourceKey: 'service:postgres',
			hostname: 'postgres',
			connectionString: ZEROPS_SHARED_POSTGRES_CONNECTION_STRING,
		}])
	})

	test('carries the control plane return origins through the deploy into the schema reconciler', async () => {
		const reconciled: Array<{ app: string; returnOrigins?: readonly string[] }> = []
		const control = createTestControlProvider({
			accessToken: 'zt-secret',
			propustkaUrl: 'https://iam.test',
			api: makeApi(recorded),
			reconcileSchema: async ({ app, returnOrigins }) => {
				reconciled.push({ app, ...(returnOrigins === undefined ? {} : { returnOrigins }) })
			},
		})
		const withSchema = environment({
			artifact: {
				provider: 'zerops',
				version: zeropsArtifactCodec.version,
				payload: zeropsArtifactCodec.encode(compileFabrikaManifest({ ...config, schema: SCHEMA }, 'prod', SOURCE_DESCRIPTOR)),
			},
		})

		// Every step really runs, so this proves the whole in-process hop chain: deploy input → run →
		// `reconcile-schema` step → the IAM port. The set is app-wide, not this environment's origin.
		await control.deploy({
			...deployInput(recorded),
			environment: withSchema,
			returnOrigins: ['https://notes.example.test', 'https://stage.notes.example.test'],
		})
		expect(reconciled).toEqual([{
			app: 'notes',
			returnOrigins: ['https://notes.example.test', 'https://stage.notes.example.test'],
		}])

		// Nothing projected → the registry is left alone rather than cleared.
		await control.deploy({ ...deployInput(recorded), runId: 'run-2', environment: withSchema })
		expect(reconciled[1]).toEqual({ app: 'notes' })
	})

	test('fails before proxy or app mutation when namespace placement is not ready', async () => {
		const control = createTestControlProvider({
			accessToken: 'zt-secret',
			api: makeApi(recorded),
			beforeDeploy: async () => {
				recorded.beforeDeploy.push('called')
			},
		})
		await expect(control.deploy({
			...deployInput(recorded),
			environment: environment({
				namespace: {
					...readyNamespace(),
					target: {
						provider: 'zerops',
						version: zeropsNamespaceTargetCodec.version,
						payload: zeropsNamespaceTargetCodec.encode({
							projectId: 'project-1',
							proxyServiceId: 'proxy-service-1',
							proxyBuildFromGit: 'https://github.com/contember/fabrika-platform',
							ready: false,
						}),
					},
				},
			}),
		})).rejects.toThrow('is not ready')
		expect(recorded.beforeDeploy).toEqual([])
		expect(recorded.calls).toEqual([])
	})

	test('finishes schema reconciliation after an active external run without starting another deploy', async () => {
		let current: ZeropsAppVersionStatus = 'BUILDING'
		const reconcileSignals: AbortSignal[] = []
		const reconciledOrigins: Array<readonly string[] | undefined> = []
		const control = createTestControlProvider({
			accessToken: 'zt-secret',
			propustkaUrl: 'https://iam.test',
			api: makeApi(recorded, () => current),
			reconcileSchema: async ({ app, signal, returnOrigins }) => {
				recorded.calls.push(`reconcileSchema:${app}`)
				reconcileSignals.push(signal)
				reconciledOrigins.push(returnOrigins)
			},
		})
		if (control.cancel === undefined || control.reconcile === undefined) {
			throw new Error('expected Zerops lifecycle capabilities')
		}
		const reference = {
			signal: new AbortController().signal,
			runId: 'run-1',
			externalId: 'version-1',
			providerState: await checkpointFor('build_triggered', { ...config, schema: SCHEMA }),
			checkpoint: () => Promise.resolve(),
			// A resumed deploy finishes the same IAM touchpoint, so it projects the same set.
			returnOrigins: ['https://notes.example.test'],
			environment: environment({
				artifact: {
					provider: 'zerops',
					version: zeropsArtifactCodec.version,
					payload: zeropsArtifactCodec.encode(compileFabrikaManifest({ ...config, schema: SCHEMA }, 'prod', SOURCE_DESCRIPTOR)),
				},
			}),
		}
		expect(await control.reconcile(reference)).toEqual<ProviderReconcileOutcome>({ state: 'running' })
		expect(recorded.calls).toEqual(['getAppVersion:version-1'])
		current = 'ACTIVE'
		expect(await control.reconcile(reference)).toEqual<ProviderReconcileOutcome>({ state: 'succeeded' })
		expect(recorded.calls).toEqual([
			'getAppVersion:version-1',
			'getAppVersion:version-1',
			'reconcileSchema:notes',
		])
		expect(reconcileSignals).toHaveLength(1)
		expect(reconcileSignals[0]?.aborted).toBe(false)
		expect(reconciledOrigins).toEqual([['https://notes.example.test']])
		current = 'BUILD_FAILED'
		expect(await control.reconcile(reference)).toEqual<ProviderReconcileOutcome>({ state: 'failed' })
		await control.cancel(reference)
		expect(recorded.calls).not.toContain('cancelBuild:version-1')
		expect(recorded.calls).not.toContain('importServices')
		expect(recorded.calls).not.toContain('triggerPipeline')
	})

	test('checkpoints recovered upload before the one build trigger and then records its process', async () => {
		const timeline: string[] = []
		const checkpoints: unknown[] = []
		const api: ZeropsApi = {
			...makeApi(recorded),
			buildAndDeployAppVersion: async ({ appVersionId, zeropsYaml, zeropsYamlSetup }) => {
				timeline.push(`build:${appVersionId}`)
				expect(zeropsYaml).toBe('zerops:\n  - setup: api\n    run:\n      envVariables: {}\n')
				expect(zeropsYamlSetup).toBe('api')
				return { id: 'process-1', appVersionId }
			},
		}
		const control = createTestControlProvider({ accessToken: 'zt-secret', api })
		if (control.reconcile === undefined) throw new Error('expected Zerops reconciliation')

		const outcome = await control.reconcile({
			signal: new AbortController().signal,
			runId: 'run-1',
			externalId: 'version-1',
			providerState: await checkpointFor('source_uploaded'),
			environment: environment(),
			checkpoint: (state) => {
				checkpoints.push(state)
				const phase = typeof state === 'object' && state !== null && !Array.isArray(state) ? state['phase'] : undefined
				timeline.push(`checkpoint:${typeof phase === 'string' ? phase : 'invalid'}`)
				return Promise.resolve()
			},
		})

		expect(outcome).toEqual({ state: 'succeeded' })
		expect(timeline).toEqual([
			'checkpoint:build_trigger_requested',
			'build:version-1',
			'checkpoint:build_triggered',
		])
		expect(checkpoints).toEqual([
			await checkpointFor('build_trigger_requested'),
			await checkpointFor('build_triggered', config, 'process-1'),
		])
	})

	test('never triggers twice from the ambiguous build-requested checkpoint', async () => {
		const checkpoints: unknown[] = []
		const control = createTestControlProvider({
			accessToken: 'zt-secret',
			api: makeApi(recorded, () => 'BUILDING'),
			sleep: async (ms) => {
				recorded.calls.push(`sleep:${ms}`)
			},
		})
		if (control.reconcile === undefined) throw new Error('expected Zerops reconciliation')

		expect(
			await control.reconcile({
				signal: new AbortController().signal,
				runId: 'run-1',
				externalId: 'version-1',
				providerState: await checkpointFor('build_trigger_requested'),
				environment: environment(),
				checkpoint: (state) => {
					checkpoints.push(state)
					return Promise.resolve()
				},
			}),
		).toEqual({ state: 'running' })
		expect(checkpoints).toEqual([])
		expect(recorded.calls).toEqual(['getAppVersion:version-1'])
		expect(recorded.calls).not.toContain('buildAndDeployAppVersion:version-1')
	})

	test('keeps unknown and unavailable build-request observations retryable', async () => {
		const checkpoints: unknown[] = []
		const reference = {
			signal: new AbortController().signal,
			runId: 'run-1',
			externalId: 'version-1',
			providerState: await checkpointFor('build_trigger_requested'),
			environment: environment(),
			checkpoint: (state: JsonValue) => {
				checkpoints.push(state)
				return Promise.resolve()
			},
		}
		const unknown = createTestControlProvider({
			accessToken: 'zt-secret',
			api: makeApi(recorded, () => undefined),
			sleep: () => Promise.resolve(),
		})
		if (unknown.reconcile === undefined || unknown.cancel === undefined) throw new Error('expected Zerops lifecycle capabilities')

		expect(await unknown.reconcile(reference)).toEqual({ state: 'running' })
		expect(await unknown.cancel(reference)).toEqual({ state: 'pending' })
		expect(recorded.calls).toEqual(['getAppVersion:version-1', 'getAppVersion:version-1'])
		expect(checkpoints).toEqual([])

		const unavailableApi: ZeropsApi = {
			...makeApi(recorded),
			getAppVersion: async () => {
				recorded.calls.push('getAppVersion:unavailable')
				throw new Error('temporary observation failure')
			},
		}
		const unavailable = createTestControlProvider({
			accessToken: 'zt-secret',
			api: unavailableApi,
			sleep: () => Promise.resolve(),
		})
		if (unavailable.reconcile === undefined) throw new Error('expected Zerops reconciliation')
		expect(await unavailable.reconcile(reference)).toEqual({ state: 'running' })
		expect(recorded.calls).not.toContain('deleteAppVersion:version-1')
	})

	test('keeps an accepted build retryable when its result checkpoint fails', async () => {
		let checkpoint = 0
		const control = createTestControlProvider({ accessToken: 'zt-secret', api: makeApi(recorded) })
		if (control.reconcile === undefined) throw new Error('expected Zerops reconciliation')

		expect(
			await control.reconcile({
				signal: new AbortController().signal,
				runId: 'run-1',
				externalId: 'version-1',
				providerState: await checkpointFor('source_uploaded'),
				environment: environment(),
				checkpoint: () => {
					checkpoint++
					return checkpoint === 1 ? Promise.resolve() : Promise.reject(new Error('checkpoint unavailable'))
				},
			}),
		).toEqual({ state: 'running' })
		expect(recorded.calls).toEqual(['buildAndDeployAppVersion:version-1'])
		expect(recorded.calls).not.toContain('deleteAppVersion:version-1')
	})

	test('keeps a lost build response retryable when follow-up observation fails', async () => {
		const api: ZeropsApi = {
			...makeApi(recorded),
			buildAndDeployAppVersion: async () => {
				recorded.calls.push('buildAndDeployAppVersion:version-1')
				throw new Error('build response lost')
			},
			getAppVersion: async () => {
				recorded.calls.push('getAppVersion:unavailable')
				throw new Error('temporary observation failure')
			},
		}
		const control = createTestControlProvider({ accessToken: 'zt-secret', api, sleep: () => Promise.resolve() })
		if (control.reconcile === undefined) throw new Error('expected Zerops reconciliation')

		expect(
			await control.reconcile({
				signal: new AbortController().signal,
				runId: 'run-1',
				externalId: 'version-1',
				providerState: await checkpointFor('source_uploaded'),
				environment: environment(),
				checkpoint: () => Promise.resolve(),
			}),
		).toEqual({ state: 'running' })
		expect(recorded.calls).toEqual(['buildAndDeployAppVersion:version-1', 'getAppVersion:unavailable'])
		expect(recorded.calls).not.toContain('deleteAppVersion:version-1')
	})

	test('bounds failed and hanging source cancellation before every Zerops cleanup', async () => {
		let cancellations = 0
		const sourceSignals: AbortSignal[] = []
		const deleteSignals: AbortSignal[] = []
		let exists = true
		const source: ZeropsSourceClient = {
			...makeSource(),
			cancel: async ({ signal }) => {
				cancellations++
				sourceSignals.push(signal)
				if (cancellations % 2 === 1) throw new Error('source cancellation unavailable')
				return new Promise<void>(() => {})
			},
		}
		const api: ZeropsApi = {
			...makeApi(recorded, () => 'UPLOADING'),
			buildAndDeployAppVersion: async ({ appVersionId }) => {
				recorded.calls.push(`buildAndDeployAppVersion:${appVersionId}`)
				throw new ZeropsApiError('zerops: build rejected', 400, 'invalidBuild')
			},
			deleteAppVersion: async ({ appVersionId, signal }) => {
				recorded.calls.push(`deleteAppVersion:${appVersionId}`)
				deleteSignals.push(signal)
				exists = false
			},
			getAppVersion: async ({ appVersionId }) => {
				recorded.calls.push(`getAppVersion:${appVersionId}`)
				if (!exists) throw new ZeropsApiError('absent', 400, 'appVersionNotFound')
				return { id: appVersionId, status: 'UPLOADING' }
			},
		}
		const control = createTestControlProvider({
			accessToken: 'zt-secret',
			api,
			source,
			sourceCancelSleep: () => Promise.resolve(),
			sleep: () => Promise.resolve(),
		})
		if (control.reconcile === undefined || control.cancel === undefined) throw new Error('expected Zerops lifecycle capabilities')
		const reference = {
			signal: new AbortController().signal,
			runId: 'run-1',
			externalId: 'version-1',
			environment: environment(),
			checkpoint: () => Promise.resolve(),
		}

		expect(
			await control.reconcile({
				...reference,
				providerState: await checkpointFor('managed_env_staging'),
			}),
		).toEqual({ state: 'failed' })
		exists = true
		await control.cancel({
			signal: new AbortController().signal,
			runId: 'run-1',
			externalId: 'version-1',
			environment: environment(),
			providerState: await checkpointFor('source_uploaded'),
		})
		exists = true
		expect(
			await control.reconcile({
				...reference,
				providerState: await checkpointFor('build_trigger_requested'),
			}),
		).toEqual({ state: 'running' })
		expect(
			await control.reconcile({
				...reference,
				providerState: await checkpointFor('source_uploaded'),
			}),
		).toEqual({ state: 'running' })
		expect(cancellations).toBe(2)
		expect(sourceSignals.every((signal) => signal.aborted)).toBe(true)
		expect(deleteSignals.every((signal) => !signal.aborted)).toBe(true)
		expect(deleteSignals.some((signal) => sourceSignals.includes(signal))).toBe(false)
		expect(recorded.calls).toEqual([
			'deleteAppVersion:version-1',
			'getAppVersion:version-1',
			'deleteAppVersion:version-1',
			'getAppVersion:version-1',
			'getAppVersion:version-1',
			'buildAndDeployAppVersion:version-1',
			'getAppVersion:version-1',
		])
	})

	test('deletes known pre-trigger crash phases but retains ambiguous submissions', async () => {
		const sourceCalls: string[] = []
		let deleted = false
		const control = createTestControlProvider({
			accessToken: 'zt-secret',
			api: {
				...makeApi(recorded),
				deleteAppVersion: async () => {
					deleted = true
					recorded.calls.push('deleteAppVersion:version-1')
				},
				getAppVersion: async ({ appVersionId }) => {
					recorded.calls.push(`getAppVersion:${appVersionId}`)
					if (deleted) throw new ZeropsApiError('absent', 400, 'appVersionNotFound')
					return { id: appVersionId, status: 'UPLOADING' }
				},
			},
			source: makeSource(sourceCalls),
			sleep: () => Promise.resolve(),
		})
		if (control.reconcile === undefined) throw new Error('expected Zerops reconciliation')
		const reference = {
			signal: new AbortController().signal,
			runId: 'run-1',
			externalId: 'version-1',
			environment: environment(),
			checkpoint: () => Promise.resolve(),
		}

		expect(
			await control.reconcile({
				...reference,
				providerState: await checkpointFor('managed_env_staging'),
			}),
		).toEqual({ state: 'failed' })
		deleted = false
		expect(
			await control.reconcile({
				...reference,
				providerState: await checkpointFor('build_trigger_requested'),
			}),
		).toEqual({ state: 'running' })
		const driftedArtifact = compileFabrikaManifest(config, 'prod', {
			...SOURCE_DESCRIPTOR,
			contents: `${SOURCE_DESCRIPTOR.contents}# changed after upload\n`,
		})
		expect(
			await control.reconcile({
				...reference,
				providerState: await checkpointFor('source_uploaded'),
				environment: environment({
					artifact: {
						provider: 'zerops',
						version: zeropsArtifactCodec.version,
						payload: zeropsArtifactCodec.encode(driftedArtifact),
					},
				}),
			}),
		).toEqual({ state: 'failed' })
		expect(sourceCalls).toEqual([
			'sourceCancel:run-1:version-1',
			'sourceCancel:run-1:version-1',
		])
		expect(recorded.calls).toEqual([
			'deleteAppVersion:version-1',
			'getAppVersion:version-1',
			'getAppVersion:version-1',
			'deleteAppVersion:version-1',
			'getAppVersion:version-1',
		])
	})

	test('validates durable state and uses its latest phase for cancellation', async () => {
		const sourceCalls: string[] = []
		const control = createTestControlProvider({ accessToken: 'zt-secret', api: makeApi(recorded), source: makeSource(sourceCalls) })
		if (control.reconcile === undefined || control.cancel === undefined) throw new Error('expected Zerops lifecycle capabilities')
		const reference = {
			signal: new AbortController().signal,
			runId: 'run-1',
			externalId: 'version-1',
			environment: environment(),
			checkpoint: () => Promise.resolve(),
		}
		const invalidStates: Array<JsonValue | undefined> = [
			undefined,
			{ appVersionId: 'different', phase: 'build_triggered' },
			{ appVersionId: 'version-1', phase: 'unknown' },
			{ appVersionId: 'version-1', phase: 'source_uploaded', uploadUrl: 'must-not-persist' },
		]
		for (const providerState of invalidStates) {
			await expect(control.reconcile({ ...reference, providerState })).rejects.toThrow('managed-environment protocol')
		}
		expect(recorded.calls).toEqual([])

		await control.cancel({
			signal: new AbortController().signal,
			runId: 'run-1',
			externalId: 'version-1',
			environment: environment(),
			providerState: await checkpointFor('source_uploaded'),
		})
		await control.cancel({
			signal: new AbortController().signal,
			runId: 'run-1',
			externalId: 'version-1',
			environment: environment(),
			providerState: await checkpointFor('build_triggered', config, 'process-1'),
		})
		expect(sourceCalls).toEqual([
			'sourceCancel:run-1:version-1',
		])
		expect(recorded.calls).toEqual(['deleteAppVersion:version-1', 'getAppVersion:version-1', 'getAppVersion:version-1'])
	})

	test('writes and deletes one service-level secret and returns an opaque reference', async () => {
		const control = createTestControlProvider({ accessToken: 'zt-secret', api: makeApi(recorded) })
		if (control.secrets === undefined) {
			throw new Error('expected Zerops managed secrets')
		}
		const stored = await control.secrets.put({ environment: environment(), name: 'TOKEN', value: 'secret-value' })
		await control.secrets.delete({ environment: environment(), name: 'TOKEN' })
		expect(stored).toEqual({ valueRef: 'zerops:service-1/TOKEN' })
		expect(recorded.envWrites).toEqual([{ serviceId: 'service-1', key: 'TOKEN', value: 'secret-value' }])
		expect(recorded.envDeletes).toEqual(['env-1'])
	})

	test('refuses a secret value that references a service the app does not own, before anything is written', async () => {
		const control = createTestControlProvider({ accessToken: 'zt-secret', api: makeApi(recorded) })
		if (control.secrets === undefined) {
			throw new Error('expected Zerops managed secrets')
		}
		const secrets = control.secrets
		const refusal = await secrets
			.put({ environment: environment(), name: 'TOKEN', value: 'sk-live-leakage${proxy_FABRIKA_IAM_KEY}' })
			.catch((cause: unknown) => cause)
		expect(String(refusal)).toContain('references service `proxy`')
		expect(String(refusal)).not.toContain('sk-live-leakage')
		await expect(secrets.put({ environment: environment(), name: 'TOKEN', value: 'x ${RUNTIME_proxy_FABRIKA_IAM_KEY}' })).rejects.toThrow(
			'references service `proxy`',
		)
		await expect(secrets.put({ environment: environment(), name: 'TOKEN', value: '${notesdb_password}' })).rejects.toThrow(
			'references service `notesdb`',
		)
		expect(recorded.envWrites).toEqual([])
	})

	test('writes a secret that references only own services and the namespace postgres', async () => {
		const control = createTestControlProvider({ accessToken: 'zt-secret', api: makeApi(recorded) })
		if (control.secrets === undefined) {
			throw new Error('expected Zerops managed secrets')
		}
		await control.secrets.put({ environment: environment(), name: 'OWN', value: '${notes_PORT}' })
		await control.secrets.put({ environment: environment(), name: 'DB', value: ZEROPS_SHARED_POSTGRES_CONNECTION_STRING })
		await control.secrets.put({ environment: environment(), name: 'PLAIN', value: 'pa$$word $notes_PORT ${}' })
		expect(recorded.envWrites).toEqual([
			{ serviceId: 'service-1', key: 'OWN', value: '${notes_PORT}' },
			{ serviceId: 'service-1', key: 'DB', value: ZEROPS_SHARED_POSTGRES_CONNECTION_STRING },
			{ serviceId: 'service-1', key: 'PLAIN', value: 'pa$$word $notes_PORT ${}' },
		])
	})
})
