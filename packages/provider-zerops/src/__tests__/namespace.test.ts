import {
	PROVIDER_NAMESPACE_IMMUTABLE,
	PROVIDER_NAMESPACE_UPDATE_UNCONFIRMED,
	type ProviderDeploymentNamespace,
	ProviderNamespaceError,
	type ProviderNamespaceOperator,
	type ProviderRegistration,
} from '@fabrika/provider-contract'
import { FABRIKA_PROXY_MANIFEST_JSON } from '@fabrika/proxy-contract'
import { describe, expect, test } from 'bun:test'
import {
	ZEROPS_SERVICE_NOT_HTTP,
	type ZeropsApi,
	ZeropsApiError,
	type ZeropsAppVersion,
	type ZeropsImportResult,
	type ZeropsProject,
	type ZeropsService,
	type ZeropsServiceEnv,
} from '../api'
import { useSharedPostgres } from '../authoring'
import { compileFabrikaManifest, manifestServiceHostnames, zeropsArtifactCodec, type ZeropsArtifactSourceDescriptor } from '../manifest'
import {
	compileZeropsNamespaceTopology,
	createZeropsNamespaceCapabilities,
	createZeropsNamespaceOperator,
	ZEROPS_NAMESPACE_IAM_ISSUER_VARIABLE,
	ZEROPS_NAMESPACE_IAM_KEY_VARIABLE,
	ZEROPS_NAMESPACE_LIFECYCLE,
	ZEROPS_NAMESPACE_SUBDOMAIN_VARIABLE,
	ZEROPS_SHARED_POSTGRES_CONNECTION_STRING,
	ZEROPS_SUBDOMAIN_NOT_PUBLISHED,
	type ZeropsNamespaceOptions,
	zeropsNamespacePreset,
	type ZeropsNamespaceTarget,
	zeropsNamespaceTargetCodec,
} from '../namespace'
import type { ZeropsAppConfig } from '../types'

interface FakeState {
	projects: Map<string, ZeropsProject>
	services: Map<string, ZeropsService[]>
	env: Map<string, Map<string, ZeropsServiceEnv>>
	versions: Map<string, ZeropsAppVersion[]>
	calls: string[]
	importProjectCount: number
	triggerCount: number
	failImportAfterMutation: boolean
	failTriggerAfterMutation: boolean
	/** The platform's answer before a service has deployed an HTTP port. */
	subdomainNotHttp: boolean
	/** The 2xx-then-nothing case: the call is accepted and the flag never moves. */
	subdomainStaysDisabled: boolean
	/** A platform refusal of the project import, e.g. a token that may not create projects. */
	importProjectError: ZeropsApiError | null
	/** A platform refusal of a service-variable write, e.g. a value the platform rejects. */
	serviceEnvError: ZeropsApiError | null
	/** A platform refusal of the variable LISTING, armed only once the proxy subdomain is published. */
	failServiceEnvListAfterPublish: boolean
	/** The autoscaling PUT is accepted and the live profile never moves. */
	autoscalingIgnored: boolean
	/** The autoscaling PUT is refused outright, before anything is accepted. */
	autoscalingRefused: boolean
	/** The PUT applies, then the connection drops while its process is polled — the ambiguous case. */
	autoscalingProcessLost: boolean
}

const freshState = (): FakeState => ({
	projects: new Map(),
	services: new Map(),
	env: new Map(),
	versions: new Map(),
	calls: [],
	importProjectCount: 0,
	triggerCount: 0,
	failImportAfterMutation: false,
	failTriggerAfterMutation: false,
	subdomainNotHttp: false,
	subdomainStaysDisabled: false,
	importProjectError: null,
	serviceEnvError: null,
	failServiceEnvListAfterPublish: false,
	autoscalingIgnored: false,
	autoscalingRefused: false,
	autoscalingProcessLost: false,
})

const projectId = 'project-1'
const proxyId = 'proxy-service'
const postgresId = 'postgres-service'
const SOURCE_DESCRIPTOR: ZeropsArtifactSourceDescriptor = {
	path: 'zerops.yaml',
	contents: 'zerops:\n  - setup: test\n',
	sha256: '560802d669a116e27e5ce76af3312048e3e9e7743a4fb7d6e73f14d800dc46d1',
}

const project = (
	id: string,
	name: string,
	description: string,
	mode: 'LIGHT' | 'SERIOUS' = 'SERIOUS',
): ZeropsProject => ({
	id,
	name,
	description,
	mode,
	status: 'ACTIVE',
	tagList: ['fabrika', 'namespace'],
})

const proxy = (id: string = proxyId, base = 'alpine@3.21'): ZeropsService => ({
	id,
	name: 'proxy',
	projectId,
	base,
	status: 'ACTIVE',
	subdomainAccess: false,
})

// `autoscalingProfileId` is reported for real: a live `postgresql:ha@18` created with no `profile` at
// all reads back `oltp-production`, so the double reports what the platform does.
const postgres = (
	type: 'postgresql:ha@18' | 'postgresql:single@18' = 'postgresql:ha@18',
	profile = type === 'postgresql:ha@18' ? 'oltp-production' : 'oltp-hobby',
): ZeropsService => ({
	id: postgresId,
	name: 'postgres',
	projectId,
	base: type,
	status: 'ACTIVE',
	autoscalingProfileId: profile,
})

const ensureServiceEnv = (state: FakeState, serviceId: string): Map<string, ZeropsServiceEnv> => {
	const found = state.env.get(serviceId)
	if (found !== undefined) return found
	const created = new Map<string, ZeropsServiceEnv>()
	state.env.set(serviceId, created)
	return created
}

const importedServices = (state: FakeState, id: string): ZeropsImportResult => ({
	projectId: id,
	services: (state.services.get(id) ?? []).map((service) => ({
		id: service.id,
		name: service.name,
		processes: [],
	})),
})

const makeApi = (state: FakeState): ZeropsApi => ({
	importServices: async ({ projectId: id, yaml }) => {
		state.calls.push(`importServices:${id}`)
		const services = state.services.get(id) ?? []
		if (!services.some((service) => service.name === 'proxy')) {
			services.push(proxy())
		}
		if (yaml.includes('hostname: postgres') && !services.some((service) => service.name === 'postgres')) {
			services.push(postgres(yaml.includes('postgresql:single@18') ? 'postgresql:single@18' : 'postgresql:ha@18'))
		}
		state.services.set(id, services)
		return importedServices(state, id)
	},
	importProject: async ({ yaml }) => {
		state.importProjectCount++
		state.calls.push('importProject')
		if (state.importProjectError !== null) throw state.importProjectError
		const name = yaml.includes('name: cheap-prod') ? 'cheap-prod' : 'apps-prod'
		const namespaceId = name
		const description = `Managed by Fabrika namespace ${namespaceId} (prod).`
		// The double creates what the DOCUMENT asked for, the way the platform does — reading both the
		// core package and the PostgreSQL flavour back out of the yaml rather than assuming either.
		state.projects.set(projectId, project(projectId, name, description, yaml.includes('corePackage: SERIOUS') ? 'SERIOUS' : 'LIGHT'))
		state.services.set(projectId, [
			...(yaml.includes('hostname: postgres') ? [postgres(yaml.includes('postgresql:single@18') ? 'postgresql:single@18' : 'postgresql:ha@18')] : []),
			proxy(),
		])
		if (state.failImportAfterMutation) {
			state.failImportAfterMutation = false
			throw new Error('project import response lost')
		}
		return importedServices(state, projectId)
	},
	triggerPipeline: async ({ serviceId }) => {
		state.triggerCount++
		state.calls.push(`trigger:${serviceId}`)
		const versions = state.versions.get(serviceId) ?? []
		const version: ZeropsAppVersion = {
			id: `proxy-version-${versions.length + 1}`,
			status: 'ACTIVE',
			sequence: versions.length + 1,
			serviceStackId: serviceId,
		}
		versions.push(version)
		state.versions.set(serviceId, versions)
		if (state.failTriggerAfterMutation) {
			state.failTriggerAfterMutation = false
			throw new Error('pipeline response lost')
		}
		return { id: `process-${state.triggerCount}`, appVersionId: version.id }
	},
	createAppVersion: async ({ serviceId }) => {
		const versions = state.versions.get(serviceId) ?? []
		const version: ZeropsAppVersion = {
			id: `uploaded-version-${versions.length + 1}`,
			status: 'UPLOADING',
			sequence: versions.length + 1,
			serviceStackId: serviceId,
		}
		versions.push(version)
		state.versions.set(serviceId, versions)
		state.calls.push(`createAppVersion:${serviceId}`)
		return { id: version.id, uploadUrl: 'https://upload.test/archive?signature=test' }
	},
	buildAndDeployAppVersion: async ({ appVersionId }) => {
		for (const versions of state.versions.values()) {
			const version = versions.find((candidate) => candidate.id === appVersionId)
			if (version !== undefined) {
				version.status = 'ACTIVE'
				state.calls.push(`buildAndDeployAppVersion:${appVersionId}`)
				return { id: `process-${appVersionId}`, appVersionId }
			}
		}
		throw new Error(`missing version ${appVersionId}`)
	},
	deleteAppVersion: async ({ appVersionId }) => {
		for (const [serviceId, versions] of state.versions) {
			state.versions.set(serviceId, versions.filter((candidate) => candidate.id !== appVersionId))
		}
		state.calls.push(`deleteAppVersion:${appVersionId}`)
	},
	getAppVersion: async ({ appVersionId }) => {
		for (const versions of state.versions.values()) {
			const version = versions.find((candidate) => candidate.id === appVersionId)
			if (version !== undefined) return version
		}
		throw new Error(`missing version ${appVersionId}`)
	},
	latestAppVersion: async ({ serviceId }) => {
		const versions = state.versions.get(serviceId) ?? []
		return versions[versions.length - 1] ?? null
	},
	cancelBuild: async () => {},
	getProcess: async ({ processId }) => {
		if (state.autoscalingProcessLost && processId.startsWith('autoscaling-')) {
			state.autoscalingProcessLost = false
			throw new Error('socket hang up')
		}
		return { id: processId, status: 'FINISHED' }
	},
	createIntegrationToken: async () => {
		throw new Error('the namespace operator must not mint a Zerops token')
	},
	enableSubdomainAccess: async ({ serviceId }) => {
		state.calls.push(`enableSubdomain:${serviceId}`)
		if (state.subdomainNotHttp) {
			throw new ZeropsApiError('zerops: enable subdomain access failed (400)', 400, ZEROPS_SERVICE_NOT_HTTP)
		}
		if (state.subdomainStaysDisabled) return
		for (const services of state.services.values()) {
			const service = services.find((candidate) => candidate.id === serviceId)
			if (service !== undefined) service.subdomainAccess = true
		}
	},
	configureAutoscaling: async ({ serviceId, autoscalingProfileId }) => {
		state.calls.push(`autoscaling:${serviceId}:${autoscalingProfileId}`)
		if (state.autoscalingRefused) {
			throw new ZeropsApiError('zerops: configure autoscaling failed (400) — invalidUserInput: bad profile', 400, 'invalidUserInput')
		}
		if (!state.autoscalingIgnored) {
			for (const services of state.services.values()) {
				const service = services.find((candidate) => candidate.id === serviceId)
				if (service !== undefined) service.autoscalingProfileId = autoscalingProfileId
			}
		}
		return { id: `autoscaling-${serviceId}`, status: 'PENDING', actionName: 'stack.autoscaling' }
	},
	getService: async ({ serviceId }) => {
		for (const services of state.services.values()) {
			const service = services.find((candidate) => candidate.id === serviceId)
			if (service !== undefined) return service
		}
		throw new Error(`missing service ${serviceId}`)
	},
	findService: async ({ projectId: id, hostname }) => (state.services.get(id) ?? []).find((service) => service.name === hostname) ?? null,
	getProject: async ({ projectId: id }) => {
		const found = state.projects.get(id)
		if (found === undefined) throw new Error(`missing project ${id}`)
		return found
	},
	listProjects: async () => [...state.projects.values()],
	findProjects: async ({ name }) => [...state.projects.values()].filter((candidate) => candidate.name === name),
	listProjectServices: async ({ projectId: id }) => [...(state.services.get(id) ?? [])],
	listServiceEnv: async ({ serviceId }) => {
		const published = [...state.services.values()].flat().find((service) => service.id === serviceId)?.subdomainAccess === true
		if (state.failServiceEnvListAfterPublish && published) {
			throw new ZeropsApiError('zerops: list service env failed (403)', 403, 'insufficientPermissions')
		}
		return [...ensureServiceEnv(state, serviceId).values()]
	},
	createServiceEnv: async ({ serviceId, key, value }) => {
		state.calls.push(`create:${serviceId}:${key}`)
		const environment = ensureServiceEnv(state, serviceId)
		if (environment.has(key)) throw new Error('duplicate service environment key')
		environment.set(key, {
			id: `${serviceId}:${key}`,
			key,
			content: value,
			serviceStackId: serviceId,
			type: key === ZEROPS_NAMESPACE_IAM_KEY_VARIABLE ? 'SECRET' : 'EDITABLE',
		})
	},
	putServiceEnv: async ({ serviceId, key, value }) => {
		state.calls.push(`put:${serviceId}:${key}`)
		if (state.serviceEnvError !== null) throw state.serviceEnvError
		ensureServiceEnv(state, serviceId).set(key, {
			id: `${serviceId}:${key}`,
			key,
			content: value,
			serviceStackId: serviceId,
			type: key === ZEROPS_NAMESPACE_IAM_KEY_VARIABLE ? 'SECRET' : 'EDITABLE',
		})
	},
	deleteServiceEnv: async () => {},
	getProjectEnv: async ({ projectEnvId }) => ({ id: projectEnvId, key: 'KEY', content: 'value' }),
	getLogAccess: async () => {
		throw new Error('not used')
	},
	readBuildLog: async () => [],
})

const options = (state: FakeState): ZeropsNamespaceOptions => ({
	clientId: 'client-1',
	proxyBuildFromGit: 'https://github.com/contember/fabrika-platform',
	iamUrl: 'https://iam.example.test',
	iamKey: 'proxy-key-that-must-never-be-persisted',
	api: makeApi(state),
	sleep: async () => {},
})

const namespace = (
	target: ZeropsNamespaceTarget,
	overrides: Partial<ProviderDeploymentNamespace> = {},
): ProviderDeploymentNamespace => ({
	id: 'apps-prod',
	env: 'prod',
	target: {
		provider: 'zerops',
		version: zeropsNamespaceTargetCodec.version,
		payload: zeropsNamespaceTargetCodec.encode(target),
	},
	...overrides,
})

const run = async (
	capabilities: ReturnType<typeof createZeropsNamespaceCapabilities>,
	value: ProviderDeploymentNamespace,
	checkpoints: ProviderDeploymentNamespace[],
	operation: 'provision' | 'reconcile' = 'provision',
): Promise<ProviderDeploymentNamespace> =>
	capabilities[operation]({
		namespace: value,
		signal: new AbortController().signal,
		events: {
			checkpoint: async (checkpoint) => {
				checkpoints.push(checkpoint)
			},
		},
	})

describe('Zerops namespace policy and topology', () => {
	test('exposes provider-owned cheap, mid, and full operator plans', () => {
		const operator = createZeropsNamespaceOperator({
			proxyBuildFromGit: 'https://github.com/contember/fabrika-platform',
		})
		expect(operator.presets.map((preset) => [preset.id, preset.requiresExclusiveApp])).toEqual([
			['cheap', false],
			['mid', false],
			['full', true],
		])

		const cheap = operator.plan({ id: 'apps-prod', env: 'prod', preset: 'cheap' })
		const mid = operator.plan({ id: 'apps-stage', env: 'stage', preset: 'mid' })
		const full = operator.plan({ id: 'billing-prod', env: 'prod', preset: 'full', exclusiveAppId: 'billing' })
		expect(zeropsNamespaceTargetCodec.decode(cheap.namespace.target.payload)).toMatchObject({
			projectName: 'apps-prod',
			corePackage: 'LIGHT',
			postgres: { type: 'postgresql:single@18' },
		})
		expect(zeropsNamespaceTargetCodec.decode(mid.namespace.target.payload).postgres).toBeUndefined()
		expect(full.namespace.exclusiveAppId).toBe('billing')
		expect(full.presentation.facts).toContainEqual({ label: 'Placement', value: 'Exclusive to billing' })
		expect(cheap.presentation.instructions.join(' ')).toContain('shares its physical service')
		expect(() => operator.plan({ id: 'billing-prod', env: 'prod', preset: 'full' })).toThrow('requires exclusiveAppId')
	})

	test('resolves cheap, mid, and full presets without putting the presets in the neutral contract', () => {
		const cheap = zeropsNamespacePreset({
			preset: 'cheap',
			env: 'prod',
			projectName: 'cheap-prod',
			proxyBuildFromGit: 'https://github.com/contember/fabrika-platform',
		})
		const mid = zeropsNamespacePreset({
			preset: 'mid',
			env: 'stage',
			projectName: 'apps-stage',
			proxyBuildFromGit: 'https://github.com/contember/fabrika-platform',
		})
		const full = zeropsNamespacePreset({
			preset: 'full',
			env: 'prod',
			projectName: 'billing-prod',
			proxyBuildFromGit: 'https://github.com/contember/fabrika-platform',
		})

		// Sized, never defaulted: a service with no `profile` silently gets its type's default —
		// `oltp-staging` for single, `oltp-production` for HA — so the cheapest preset is written out.
		expect(cheap.postgres).toEqual({ type: 'postgresql:single@18', profile: 'oltp-hobby' })
		expect(mid.postgres).toBeUndefined()
		expect(full.postgres).toBeUndefined()
		// `prod` buys no bigger default than any other environment: the name is not a size, and HA is a
		// deliberate act through the namespace command's explicit provider fields.
		expect(cheap.corePackage).toBe('LIGHT')
		expect(mid.corePackage).toBe('LIGHT')
		expect(full.corePackage).toBe('LIGHT')
	})

	test('compiles proxy plus one namespace-owned PostgreSQL service for cheap', () => {
		const target = zeropsNamespacePreset({
			preset: 'cheap',
			env: 'prod',
			projectName: 'cheap-prod',
			proxyBuildFromGit: 'https://github.com/contember/fabrika-platform',
		})
		const topology = compileZeropsNamespaceTopology(namespace(target, { id: 'cheap-prod' }), target)

		expect(topology.source.services({ env: 'prod' }).map((service) => [service.hostname, service.type])).toEqual([
			['postgres', 'postgresql:single@18'],
			['proxy', 'alpine@3.21'],
		])
		expect(topology.createYaml).toContain('envIsolation: service')
		expect(topology.createYaml).not.toContain('connectionString')
		expect(topology.servicesProvisionYaml).not.toContain('project:')

		const stageTarget = zeropsNamespacePreset({
			preset: 'cheap',
			env: 'stage',
			projectName: 'cheap-stage',
			proxyBuildFromGit: 'https://github.com/contember/fabrika-platform',
		})
		expect(stageTarget.postgres).toEqual({ type: 'postgresql:single@18', profile: 'oltp-hobby' })
	})

	test('rejects unsupported PostgreSQL type/profile combinations at the codec boundary', () => {
		expect(() =>
			zeropsNamespaceTargetCodec.decode({
				postgres: { type: 'postgresql:single@18', profile: 'oltp-enterprise' },
			})
		).toThrow('profile is not supported')
		expect(() =>
			zeropsNamespaceTargetCodec.decode({
				postgres: { type: 'postgresql:ha@17' },
			})
		).toThrow('type must be')
	})

	test('lets two cheap apps consume one shared PostgreSQL reference without declaring its service', () => {
		const config = (id: string): ZeropsAppConfig => ({
			id,
			target: {
				platform: 'zerops',
				namespaceResources: [useSharedPostgres()],
				services: () => [{ hostname: `${id}api`, type: 'alpine/bun@1.3' }],
			},
		})
		const manifests = [
			compileFabrikaManifest(config('notes'), 'prod', SOURCE_DESCRIPTOR),
			compileFabrikaManifest(config('billing'), 'prod', SOURCE_DESCRIPTOR),
		]

		for (const manifest of manifests) {
			expect(manifest.target.namespaceResources).toEqual([{
				resourceKey: 'service:postgres',
				hostname: 'postgres',
				connectionString: ZEROPS_SHARED_POSTGRES_CONNECTION_STRING,
			}])
			expect(manifestServiceHostnames(manifest)).not.toContain('postgres')
			expect(JSON.stringify(manifest)).not.toContain('postgres://')
		}
	})

	test('rejects an app that consumes and redeclares namespace PostgreSQL', () => {
		const config: ZeropsAppConfig = {
			id: 'notes',
			target: {
				platform: 'zerops',
				namespaceResources: [useSharedPostgres()],
				services: () => [
					{ hostname: 'postgres', type: 'postgresql:ha@18' },
					{ hostname: 'notesapi', type: 'alpine/bun@1.3' },
				],
				deployService: 'notesapi',
			},
		}

		expect(() => compileFabrikaManifest(config, 'prod', SOURCE_DESCRIPTOR)).toThrow('cannot declare a namespace-owned service')
	})
})

describe('Zerops namespace lifecycle', () => {
	test('creates, configures, deploys, and checkpoints a cheap namespace', async () => {
		const state = freshState()
		const capabilities = createZeropsNamespaceCapabilities(options(state))
		const checkpoints: ProviderDeploymentNamespace[] = []
		const target = zeropsNamespacePreset({
			preset: 'cheap',
			env: 'prod',
			projectName: 'cheap-prod',
			proxyBuildFromGit: 'https://github.com/contember/fabrika-platform',
		})

		const result = await run(capabilities, namespace(target, { id: 'cheap-prod' }), checkpoints)
		const stored = zeropsNamespaceTargetCodec.decode(result.target.payload)

		expect(stored).toMatchObject({
			projectId,
			proxyServiceId: proxyId,
			postgresServiceId: postgresId,
			proxyConfigured: true,
			ready: true,
		})
		expect(state.importProjectCount).toBe(1)
		expect(state.triggerCount).toBe(1)
		expect(state.env.get(proxyId)?.get(FABRIKA_PROXY_MANIFEST_JSON)?.content).toBe('{"apps":[]}')
		expect(state.env.get(proxyId)?.get(ZEROPS_NAMESPACE_IAM_ISSUER_VARIABLE)?.content).toBe('https://iam.example.test')
		expect(JSON.stringify(checkpoints)).not.toContain('proxy-key-that-must-never-be-persisted')
	})

	test('recovers an imported project after its response is lost without creating a duplicate', async () => {
		const state = freshState()
		state.failImportAfterMutation = true
		const capabilities = createZeropsNamespaceCapabilities(options(state))
		const firstCheckpoints: ProviderDeploymentNamespace[] = []
		const initial = namespace(zeropsNamespacePreset({
			preset: 'mid',
			env: 'prod',
			projectName: 'apps-prod',
			proxyBuildFromGit: 'https://github.com/contember/fabrika-platform',
		}))

		await expect(run(capabilities, initial, firstCheckpoints)).rejects.toThrow('response lost')
		const result = await run(capabilities, initial, [])

		expect(zeropsNamespaceTargetCodec.decode(result.target.payload).ready).toBe(true)
		expect(state.importProjectCount).toBe(1)
		expect(state.projects.size).toBe(1)
	})

	test('recovers a triggered proxy version after its response is lost', async () => {
		const state = freshState()
		state.failTriggerAfterMutation = true
		const capabilities = createZeropsNamespaceCapabilities(options(state))
		const checkpoints: ProviderDeploymentNamespace[] = []
		const initial = namespace(zeropsNamespacePreset({
			preset: 'mid',
			env: 'prod',
			projectName: 'apps-prod',
			proxyBuildFromGit: 'https://github.com/contember/fabrika-platform',
		}))

		await expect(run(capabilities, initial, checkpoints)).rejects.toThrow('response lost')
		const last = checkpoints[checkpoints.length - 1]
		if (last === undefined) throw new Error('expected a durable checkpoint before triggering')
		const result = await run(capabilities, last, [])

		expect(zeropsNamespaceTargetCodec.decode(result.target.payload).ready).toBe(true)
		expect(state.triggerCount).toBe(1)
	})

	test('refuses a managed checkpoint when the project ownership marker is absent', async () => {
		const state = freshState()
		state.projects.set(projectId, project(projectId, 'apps-prod', 'operator project'))
		state.services.set(projectId, [proxy()])
		const capabilities = createZeropsNamespaceCapabilities(options(state))
		const checkpoint = namespace({
			projectId,
			projectName: 'apps-prod',
			corePackage: 'SERIOUS',
			publicAccess: 'custom-domain',
			proxyBuildFromGit: 'https://github.com/contember/fabrika-platform',
			managed: true,
		})

		await expect(run(capabilities, checkpoint, [])).rejects.toThrow('different Fabrika ownership marker')
		expect(state.calls).not.toContain(`importServices:${projectId}`)
	})

	test('adopts only a compatible project and rejects a wrong proxy', async () => {
		const state = freshState()
		state.projects.set(projectId, project(projectId, 'external-prod', 'operator project'))
		state.services.set(projectId, [proxy(proxyId, 'alpine/bun@1.3')])
		const capabilities = createZeropsNamespaceCapabilities(options(state))
		const adopted = namespace({
			projectId,
			projectName: 'external-prod',
			corePackage: 'SERIOUS',
			publicAccess: 'custom-domain',
			proxyBuildFromGit: 'https://github.com/contember/fabrika-platform',
			managed: false,
		})

		await expect(run(capabilities, adopted, [])).rejects.toThrow('uses alpine/bun@1.3')
		expect(state.triggerCount).toBe(0)
	})

	test('adopts by observable invariants and reapplies service isolation without creating another project', async () => {
		const state = freshState()
		state.projects.set(projectId, project(projectId, 'external-prod', 'operator project'))
		state.services.set(projectId, [proxy()])
		const capabilities = createZeropsNamespaceCapabilities(options(state))
		const adopted = namespace({
			projectId,
			projectName: 'external-prod',
			corePackage: 'SERIOUS',
			publicAccess: 'custom-domain',
			proxyBuildFromGit: 'https://github.com/contember/fabrika-platform',
			managed: false,
		})

		const result = await run(capabilities, adopted, [])

		expect(zeropsNamespaceTargetCodec.decode(result.target.payload)).toMatchObject({
			projectId,
			proxyServiceId: proxyId,
			managed: false,
			ready: true,
		})
		expect(state.importProjectCount).toBe(0)
		expect(state.calls).toContain(`importServices:${projectId}`)
		expect(state.triggerCount).toBe(1)
	})

	test('rejects cheap adoption with missing or incompatible namespace PostgreSQL', async () => {
		const target: ZeropsNamespaceTarget = {
			projectId,
			projectName: 'cheap-prod',
			corePackage: 'SERIOUS',
			publicAccess: 'custom-domain',
			proxyBuildFromGit: 'https://github.com/contember/fabrika-platform',
			managed: false,
			postgres: { type: 'postgresql:ha@18' },
		}

		const missing = freshState()
		missing.projects.set(projectId, project(projectId, 'cheap-prod', 'operator project'))
		missing.services.set(projectId, [proxy()])
		await expect(run(createZeropsNamespaceCapabilities(options(missing)), namespace(target, { id: 'cheap-prod' }), [])).rejects.toThrow(
			'has no shared PostgreSQL service',
		)

		const wrong = freshState()
		wrong.projects.set(projectId, project(projectId, 'cheap-prod', 'operator project'))
		wrong.services.set(projectId, [proxy(), postgres('postgresql:single@18')])
		await expect(run(createZeropsNamespaceCapabilities(options(wrong)), namespace(target, { id: 'cheap-prod' }), [])).rejects.toThrow(
			'uses postgresql:single@18',
		)
	})

	test('rejects unmanaged services while adopting an exclusive namespace', async () => {
		const state = freshState()
		state.projects.set(projectId, project(projectId, 'billing-prod', 'operator project'))
		state.services.set(projectId, [
			proxy(),
			{
				id: 'foreign',
				name: 'foreign',
				projectId,
				base: 'alpine/bun@1.3',
			},
		])
		const capabilities = createZeropsNamespaceCapabilities(options(state))
		const adopted = namespace({
			projectId,
			projectName: 'billing-prod',
			corePackage: 'SERIOUS',
			publicAccess: 'custom-domain',
			proxyBuildFromGit: 'https://github.com/contember/fabrika-platform',
			managed: false,
		}, { id: 'billing-prod', exclusiveAppId: 'billing' })

		await expect(run(capabilities, adopted, [])).rejects.toThrow('contains unmanaged service')
	})

	test('reconciles namespace-owned services without replacing an existing app proxy manifest', async () => {
		const state = freshState()
		state.projects.set(projectId, project(projectId, 'apps-prod', 'Managed by Fabrika namespace apps-prod (prod).'))
		state.services.set(projectId, [proxy()])
		ensureServiceEnv(state, proxyId).set(FABRIKA_PROXY_MANIFEST_JSON, {
			id: 'manifest',
			key: FABRIKA_PROXY_MANIFEST_JSON,
			content: '{"apps":[{"id":"notes"}]}',
		})
		ensureServiceEnv(state, proxyId).set(ZEROPS_NAMESPACE_IAM_ISSUER_VARIABLE, {
			id: 'iam-url',
			key: ZEROPS_NAMESPACE_IAM_ISSUER_VARIABLE,
			content: 'https://iam.example.test',
		})
		const capabilities = createZeropsNamespaceCapabilities(options(state))
		const ready = namespace({
			projectId,
			projectName: 'apps-prod',
			corePackage: 'SERIOUS',
			publicAccess: 'custom-domain',
			proxyBuildFromGit: 'https://github.com/contember/fabrika-platform',
			managed: true,
			proxyServiceId: proxyId,
			proxyConfigured: true,
			ready: true,
		})

		const result = await run(capabilities, ready, [], 'reconcile')

		expect(zeropsNamespaceTargetCodec.decode(result.target.payload).ready).toBe(true)
		expect(state.env.get(proxyId)?.get(FABRIKA_PROXY_MANIFEST_JSON)?.content).toBe('{"apps":[{"id":"notes"}]}')
		expect(state.triggerCount).toBe(0)
		expect(state.calls).toContain(`importServices:${projectId}`)
	})

	// The import cannot establish a `.zerops.app` subdomain — the platform accepts `enableSubdomainAccess`
	// and drops it — so the lifecycle makes the call itself, and it is the only public entry these
	// namespaces have. Every branch below is about that: it happens, it happens AFTER the deploy, and it
	// is never reported as done on the strength of a 2xx.
	const subdomainNamespace = (): ProviderDeploymentNamespace =>
		namespace(
			zeropsNamespacePreset({
				preset: 'mid',
				env: 'prod',
				projectName: 'apps-prod',
				publicAccess: 'zerops-subdomain',
				proxyBuildFromGit: 'https://github.com/contember/fabrika-platform',
			}),
		)

	test('publishes the proxy subdomain after the deploy, because the import never could', async () => {
		const state = freshState()
		const capabilities = createZeropsNamespaceCapabilities(options(state))

		const result = await run(capabilities, subdomainNamespace(), [])

		expect(zeropsNamespaceTargetCodec.decode(result.target.payload).ready).toBe(true)
		expect(state.calls.indexOf(`trigger:${proxyId}`)).toBeLessThan(state.calls.indexOf(`enableSubdomain:${proxyId}`))
		expect((state.services.get(projectId) ?? []).find((service) => service.name === 'proxy')?.subdomainAccess).toBe(true)
	})

	test('refuses when the enable is accepted but the proxy still reads subdomainAccess: false', async () => {
		const state = freshState()
		state.subdomainStaysDisabled = true
		const capabilities = createZeropsNamespaceCapabilities(options(state))

		await expect(run(capabilities, subdomainNamespace(), [])).rejects.toThrow('no public entry point')
	})

	test('names the missing HTTP port when the platform refuses to publish an undeployed proxy', async () => {
		const state = freshState()
		state.subdomainNotHttp = true
		const capabilities = createZeropsNamespaceCapabilities(options(state))

		await expect(run(capabilities, subdomainNamespace(), [])).rejects.toThrow('no deployed HTTP port')
	})

	test('re-publishes a subdomain that was turned off, and leaves a custom-domain namespace alone', async () => {
		const disabled = freshState()
		disabled.projects.set(projectId, project(projectId, 'apps-prod', 'Managed by Fabrika namespace apps-prod (prod).'))
		disabled.services.set(projectId, [proxy()])
		const ready = (publicAccess: 'zerops-subdomain' | 'custom-domain'): ProviderDeploymentNamespace =>
			namespace({
				projectId,
				projectName: 'apps-prod',
				corePackage: 'SERIOUS',
				publicAccess,
				proxyBuildFromGit: 'https://github.com/contember/fabrika-platform',
				managed: true,
				proxyServiceId: proxyId,
				proxyConfigured: true,
				ready: true,
			})

		await run(createZeropsNamespaceCapabilities(options(disabled)), ready('zerops-subdomain'), [], 'reconcile')
		expect(disabled.calls).toContain(`enableSubdomain:${proxyId}`)

		const custom = freshState()
		custom.projects.set(projectId, project(projectId, 'apps-prod', 'Managed by Fabrika namespace apps-prod (prod).'))
		custom.services.set(projectId, [proxy()])
		await run(createZeropsNamespaceCapabilities(options(custom)), ready('custom-domain'), [], 'reconcile')
		expect(custom.calls).not.toContain(`enableSubdomain:${proxyId}`)
	})
})

// The three live failures that were indistinguishable before backlog 72: a denied project import, a
// refused service-variable write, and a subdomain the platform will not publish. Each now leaves the
// provider with its own code, and the platform's own words survive in `detail` — where the control
// plane redacts them — instead of being thrown away.
describe('Zerops namespace presentation', () => {
	test('marks the project as a live resource and names its id once it exists', () => {
		const operator = createZeropsNamespaceOperator({ proxyBuildFromGit: 'https://github.com/contember/fabrika-platform' })
		const target: ZeropsNamespaceTarget = {
			projectId,
			projectName: 'apps-prod',
			corePackage: 'SERIOUS',
			publicAccess: 'custom-domain',
			proxyBuildFromGit: 'https://github.com/contember/fabrika-platform',
			managed: true,
		}

		const facts = operator.present(namespace(target)).facts

		expect(facts.filter((fact) => fact.resource === true)).toEqual([{ label: 'Project', value: `apps-prod (${projectId})`, resource: true }])
	})

	test('marks nothing while the project is still a plan', () => {
		const operator = createZeropsNamespaceOperator({ proxyBuildFromGit: 'https://github.com/contember/fabrika-platform' })

		const planned = operator.plan({ id: 'apps-prod', env: 'prod', preset: 'mid' })

		expect(planned.presentation.facts.some((fact) => fact.resource === true)).toBe(false)
		expect(planned.presentation.facts[0]).toEqual({ label: 'Project', value: 'apps-prod' })
	})

	// The hosts an operator has to name as `--domain`. Before this they were read by hand off the proxy
	// service's `zeropsSubdomain` variable, which is exactly what provisioning now records for them.
	const operator = (): ProviderNamespaceOperator =>
		createZeropsNamespaceOperator({ proxyBuildFromGit: 'https://github.com/contember/fabrika-platform' })

	const subdomainPlacement = (): ProviderDeploymentNamespace =>
		namespace(zeropsNamespacePreset({
			preset: 'mid',
			env: 'prod',
			projectName: 'apps-prod',
			publicAccess: 'zerops-subdomain',
			proxyBuildFromGit: 'https://github.com/contember/fabrika-platform',
		}))

	const publishSubdomains = (state: FakeState, content: string): void => {
		ensureServiceEnv(state, proxyId).set(ZEROPS_NAMESPACE_SUBDOMAIN_VARIABLE, {
			id: `${proxyId}:${ZEROPS_NAMESPACE_SUBDOMAIN_VARIABLE}`,
			key: ZEROPS_NAMESPACE_SUBDOMAIN_VARIABLE,
			content,
			serviceStackId: proxyId,
			type: 'SYSTEM',
		})
	}

	test('lists one host per published proxy port, ordered by port and lowercased', async () => {
		const state = freshState()
		// One URL per listening port, newline-separated, exactly as the platform writes it.
		publishSubdomains(
			state,
			'https://proxy-2ec8-8082.prg1.zerops.app\nhttps://PROXY-2EC8-8080.PRG1.zerops.app\n',
		)

		const provisioned = await run(createZeropsNamespaceCapabilities(options(state)), subdomainPlacement(), [])

		// A host is what a Host header is matched against, so it is recorded the way the proxy compares it.
		expect(operator().present(provisioned).hosts).toEqual([
			{ host: 'proxy-2ec8-8080.prg1.zerops.app', port: 8080 },
			{ host: 'proxy-2ec8-8082.prg1.zerops.app', port: 8082 },
		])
	})

	test('lists no host when the variable is absent, portless, or unreadable', async () => {
		const absent = freshState()
		// A proxy that has never deployed still HAS the variable: one line, no port segment
		// (`docs/reference/zerops-platform.md`). It names no listener, so it names no host.
		const portless = freshState()
		publishSubdomains(portless, 'https://proxy-2ec8.prg1.zerops.app\nnot a url at all\n')

		const provisioned = await run(createZeropsNamespaceCapabilities(options(absent)), subdomainPlacement(), [])
		const undeployed = await run(createZeropsNamespaceCapabilities(options(portless)), subdomainPlacement(), [])

		expect(operator().present(provisioned).hosts).toBeUndefined()
		expect(operator().present(undeployed).hosts).toBeUndefined()
	})

	test('stays ready when the host listing fails, because the proxy is already published', async () => {
		const state = freshState()
		publishSubdomains(state, 'https://proxy-2ec8-8080.prg1.zerops.app\n')
		// Only the listing that follows the publish fails: everything the namespace exists for succeeded.
		state.failServiceEnvListAfterPublish = true

		const provisioned = await run(createZeropsNamespaceCapabilities(options(state)), subdomainPlacement(), [])

		expect(zeropsNamespaceTargetCodec.decode(provisioned.target.payload).ready).toBe(true)
		expect(operator().present(provisioned).hosts).toBeUndefined()
		expect(state.calls).toContain(`enableSubdomain:${proxyId}`)
	})

	test('lists no host before the placement is ready, and none at all on a custom-domain placement', () => {
		const recorded: ZeropsNamespaceTarget = {
			projectId,
			projectName: 'apps-prod',
			corePackage: 'LIGHT',
			proxyBuildFromGit: 'https://github.com/contember/fabrika-platform',
			managed: true,
			proxyServiceId: proxyId,
			proxyHosts: [{ host: 'proxy-2ec8-8080.prg1.zerops.app', port: 8080 }],
		}

		expect(operator().present(namespace({ ...recorded, publicAccess: 'zerops-subdomain', ready: false })).hosts).toBeUndefined()
		expect(operator().present(namespace({ ...recorded, publicAccess: 'custom-domain', ready: true })).hosts).toBeUndefined()
	})

	test('carries the recorded hosts through the target codec', () => {
		const encoded = zeropsNamespaceTargetCodec.encode({ proxyHosts: [{ host: 'proxy-2ec8-8080.prg1.zerops.app', port: 8080 }] })

		expect(zeropsNamespaceTargetCodec.decode(encoded).proxyHosts).toEqual([{ host: 'proxy-2ec8-8080.prg1.zerops.app', port: 8080 }])
		expect(() => zeropsNamespaceTargetCodec.decode({ proxyHosts: [{ host: 'proxy-2ec8-8080.prg1.zerops.app', port: '8080' }] })).toThrow(
			'port must be a positive integer',
		)
	})
})

// A `target.proxy` app is routed by Host: with no domain the namespace proxy has nothing to serve, and
// before this the registration was accepted and the first deploy failed a second later.
describe('Zerops proxy-target registration', () => {
	const proxyRegistration = (domain?: string): ProviderRegistration => {
		const config: ZeropsAppConfig = {
			id: 'notes',
			target: {
				platform: 'zerops',
				services: () => [{ hostname: 'notesapi', type: 'alpine/bun@1.3' }],
				deployService: 'notesapi',
				proxy: { upstream: 'notesapi:3000', gates: { rules: [] } },
			},
		}
		return {
			app: { id: 'notes', source: { repoUrl: 'https://github.com/example/notes', ref: 'main' } },
			environment: {
				appId: 'notes',
				env: 'prod',
				...(domain === undefined ? {} : { domain }),
				namespace: namespace(
					zeropsNamespacePreset({
						preset: 'full',
						env: 'prod',
						projectName: 'apps-prod',
						publicAccess: 'zerops-subdomain',
						proxyBuildFromGit: 'https://github.com/contember/fabrika-platform',
					}),
					{ exclusiveAppId: 'notes' },
				),
				target: { provider: 'zerops', version: 2, payload: { serviceId: 'notesapi-service' } },
				artifact: {
					provider: 'zerops',
					version: zeropsArtifactCodec.version,
					payload: zeropsArtifactCodec.encode(compileFabrikaManifest(config, 'prod', SOURCE_DESCRIPTOR)),
				},
			},
		}
	}

	test('refuses a proxy target with no domain, naming the flag that supplies one', () => {
		const capabilities = createZeropsNamespaceCapabilities(options(freshState()))

		expect(() => capabilities.registrationResourceClaims(proxyRegistration())).toThrow('--domain')
		expect(() => capabilities.registrationResourceClaims(proxyRegistration('   '))).toThrow('requires a public domain')
	})

	// One Caddy fronts every app in the namespace and its host matcher reads `*` as a wildcard label, so
	// a pattern registered under one app id would answer for its siblings' hostnames.
	test('refuses a domain that is a pattern rather than a literal hostname, naming the domain', () => {
		const capabilities = createZeropsNamespaceCapabilities(options(freshState()))

		expect(() => capabilities.registrationResourceClaims(proxyRegistration('*.apps.example.com'))).toThrow('*.apps.example.com')
		expect(() => capabilities.registrationResourceClaims(proxyRegistration('*.apps.example.com'))).toThrow('is not a literal hostname')
		expect(() => capabilities.registrationResourceClaims(proxyRegistration('notes.example.com:8080'))).toThrow('is not a literal hostname')
	})

	test('claims the app services once a domain is given', () => {
		const capabilities = createZeropsNamespaceCapabilities(options(freshState()))

		expect(capabilities.registrationResourceClaims(proxyRegistration('proxy-2ec8-8080.prg1.zerops.app'))).toEqual(['service:notesapi'])
	})
})

describe('Zerops namespace failure classes', () => {
	const failure = async (promise: Promise<unknown>): Promise<ProviderNamespaceError> => {
		try {
			await promise
		} catch (cause) {
			if (cause instanceof ProviderNamespaceError) return cause
			throw cause
		}
		throw new Error('expected the namespace mutation to fail')
	}

	const provisionNamespace = (publicAccess: 'custom-domain' | 'zerops-subdomain' = 'custom-domain'): ProviderDeploymentNamespace =>
		namespace(zeropsNamespacePreset({
			preset: 'mid',
			env: 'prod',
			projectName: 'apps-prod',
			publicAccess,
			proxyBuildFromGit: 'https://github.com/contember/fabrika-platform',
		}))

	test('keeps the platform code and the platform message apart on a denied project import', async () => {
		const state = freshState()
		// The real shape `apiError` composes: our label and status, then the platform's code AGAIN, then its message.
		state.importProjectError = new ZeropsApiError(
			'zerops: project import failed (403) — insufficientPermissions: client client-1 may not create projects with token px_denied_integration_token',
			403,
			'insufficientPermissions',
		)
		const capabilities = createZeropsNamespaceCapabilities(options(state))

		const error = await failure(run(capabilities, provisionNamespace(), []))

		expect(error.code).toBe('insufficientPermissions')
		expect(error.retryable).toBe(false)
		expect(error.message).toBe('zerops: project import failed (403)')
		expect(error.message).not.toContain('px_denied_integration_token')
		// The code travels in `code`; repeating it in the detail would say the same thing twice.
		expect(error.detail).toBe('client client-1 may not create projects with token px_denied_integration_token')
	})

	test('reports a refused service-variable write as a validation failure, not as the import above', async () => {
		const state = freshState()
		state.serviceEnvError = new ZeropsApiError(
			'zerops: update service env failed (400) — invalidUserInput: content is not a valid value',
			400,
			'invalidUserInput',
		)
		const capabilities = createZeropsNamespaceCapabilities(options(state))

		const error = await failure(run(capabilities, provisionNamespace(), []))

		expect(error.code).toBe('invalidUserInput')
		expect(error.retryable).toBe(false)
		expect(error.message).toBe('zerops: update service env failed (400)')
		expect(error.detail).toBe('content is not a valid value')
	})

	test('yields no detail when the call redacted the platform message and sent only its code', async () => {
		const state = freshState()
		// What `redactDetail: true` produces: the code, and nothing of the server's message.
		state.serviceEnvError = new ZeropsApiError('zerops: update service env failed (400) — invalidUserInput', 400, 'invalidUserInput')
		const capabilities = createZeropsNamespaceCapabilities(options(state))

		const error = await failure(run(capabilities, provisionNamespace(), []))

		expect(error.code).toBe('invalidUserInput')
		expect(error.message).toBe('zerops: update service env failed (400)')
		expect(error.detail).toBeUndefined()
	})

	test('names the missing HTTP port with the platform code the subdomain call answered', async () => {
		const state = freshState()
		state.subdomainNotHttp = true
		const capabilities = createZeropsNamespaceCapabilities(options(state))

		const error = await failure(run(capabilities, provisionNamespace('zerops-subdomain'), []))

		expect(error.code).toBe(ZEROPS_SERVICE_NOT_HTTP)
		expect(error.message).toContain('no deployed HTTP port')
		expect(error.detail).toBeUndefined()
	})

	test('distinguishes a subdomain that never publishes from one the platform refused outright', async () => {
		const state = freshState()
		state.subdomainStaysDisabled = true
		const capabilities = createZeropsNamespaceCapabilities(options(state))

		const error = await failure(run(capabilities, provisionNamespace('zerops-subdomain'), []))

		expect(error.code).toBe(ZEROPS_SUBDOMAIN_NOT_PUBLISHED)
		expect(error.retryable).toBe(true)
		expect(error.message).toContain('no public entry point')
	})

	test('passes a typed error raised by the CALLER through untouched', async () => {
		// Core's own checkpoint invariants are raised inside `events.checkpoint`, which runs in the middle of
		// this lifecycle. They already carry core's code, and re-coding them as a Zerops failure would report
		// core's bug under the platform's vocabulary.
		const state = freshState()
		const capabilities = createZeropsNamespaceCapabilities(options(state))
		const raised = new ProviderNamespaceError('deployment namespace disappeared during checkpoint', 'checkpointInvariant', false)

		const error = await failure(capabilities.provision({
			namespace: provisionNamespace(),
			signal: new AbortController().signal,
			events: {
				checkpoint: () => Promise.reject(raised),
			},
		}))

		expect(error).toBe(raised)
		expect(error.code).toBe('checkpointInvariant')
	})

	test('codes an unclassified lifecycle invariant without losing what it said', async () => {
		const state = freshState()
		state.projects.set(projectId, project(projectId, 'apps-prod', 'operator project'))
		state.services.set(projectId, [proxy()])
		const capabilities = createZeropsNamespaceCapabilities(options(state))

		const error = await failure(run(
			capabilities,
			namespace({
				projectId,
				projectName: 'apps-prod',
				corePackage: 'SERIOUS',
				publicAccess: 'custom-domain',
				proxyBuildFromGit: 'https://github.com/contember/fabrika-platform',
				managed: true,
			}),
			[],
		))

		expect(error.code).toBe(ZEROPS_NAMESPACE_LIFECYCLE)
		expect(error.message).toContain('different Fabrika ownership marker')
	})

	test('marks a platform outage retryable and a refusal not', async () => {
		const outage = freshState()
		outage.importProjectError = new ZeropsApiError('zerops: project import failed (503)', 503, '')
		const capabilities = createZeropsNamespaceCapabilities(options(outage))

		const error = await failure(run(capabilities, provisionNamespace(), []))

		expect(error.code).toBe('zeropsHttp503')
		expect(error.retryable).toBe(true)
	})
})

describe('Zerops namespace update', () => {
	const cheapTarget = (): ZeropsNamespaceTarget =>
		zeropsNamespacePreset({
			preset: 'cheap',
			env: 'prod',
			projectName: 'cheap-prod',
			proxyBuildFromGit: 'https://github.com/contember/fabrika-platform',
		})

	const provisioned = async (state: FakeState): Promise<ProviderDeploymentNamespace> =>
		run(createZeropsNamespaceCapabilities(options(state)), namespace(cheapTarget(), { id: 'cheap-prod' }), [])

	const requested = (payload: ZeropsNamespaceTarget) => ({
		provider: 'zerops',
		version: zeropsNamespaceTargetCodec.version,
		payload: zeropsNamespaceTargetCodec.encode(payload),
	})

	const toProduction = requested({ postgres: { type: 'postgresql:single@18', profile: 'oltp-production' } })

	const updates = (state: FakeState) => {
		const found = createZeropsNamespaceCapabilities(options(state)).updates
		if (found === undefined) throw new Error('the Zerops provider must offer namespace updates')
		return found
	}

	const update = (state: FakeState, current: ProviderDeploymentNamespace, target = toProduction) => {
		const plan = updates(state).plan(current, target)
		return updates(state).apply({ namespace: current, next: plan.namespace, signal: new AbortController().signal })
	}

	const liveService = (state: FakeState): ZeropsService => {
		const found = (state.services.get(projectId) ?? []).find((service) => service.id === postgresId)
		if (found === undefined) throw new Error('missing postgres')
		return found
	}

	const failure = async (promise: Promise<unknown>): Promise<ProviderNamespaceError> => {
		const error = await promise.then(() => null, (cause: unknown) => cause)
		if (!(error instanceof ProviderNamespaceError)) throw new Error('expected a ProviderNamespaceError')
		return error
	}

	test('plans a partial target by merging it over the stored one', async () => {
		const state = freshState()
		const current = await provisioned(state)

		const plan = updates(state).plan(current, toProduction)

		expect(plan.change).toEqual({ field: 'postgres.profile', from: 'oltp-hobby', to: 'oltp-production' })
		expect(zeropsNamespaceTargetCodec.decode(plan.namespace.target.payload)).toEqual({
			...zeropsNamespaceTargetCodec.decode(current.target.payload),
			postgres: { type: 'postgresql:single@18', profile: 'oltp-production' },
		})
		expect(updates(state).plan(current, current.target).change).toBeNull()
	})

	test('moves the live PostgreSQL service through the autoscaling endpoint and returns the planned target', async () => {
		const state = freshState()
		const current = await provisioned(state)
		const importsBefore = state.calls.filter((call) => call.startsWith('import')).length

		const result = await update(state, current)

		expect(zeropsNamespaceTargetCodec.decode(result.target.payload)).toMatchObject({
			postgres: { type: 'postgresql:single@18', profile: 'oltp-production' },
			postgresServiceId: postgresId,
			ready: true,
		})
		expect(liveService(state).autoscalingProfileId).toBe('oltp-production')
		expect(state.calls).toContain(`autoscaling:${postgresId}:oltp-production`)
		// Never a re-import: the platform silently ignores a changed profile there.
		expect(state.calls.filter((call) => call.startsWith('import')).length).toBe(importsBefore)
		await run(createZeropsNamespaceCapabilities(options(state)), result, [], 'reconcile')
	})

	test('refuses a PostgreSQL type change in the plan, before anything is called', async () => {
		const state = freshState()
		const current = await provisioned(state)
		const callsBefore = state.calls.length

		const error = await failure(Promise.resolve().then(() => updates(state).plan(current, requested({ postgres: { type: 'postgresql:ha@18' } }))))

		expect(error.code).toBe(PROVIDER_NAMESPACE_IMMUTABLE)
		expect(error.message).toContain('from postgresql:single@18 to postgresql:ha@18')
		expect(state.calls.length).toBe(callsBefore)
	})

	test('names every other changed field and refuses it', async () => {
		const state = freshState()
		const current = await provisioned(state)

		expect(() => updates(state).plan(current, requested({ publicAccess: 'zerops-subdomain', corePackage: 'SERIOUS' }))).toThrow(
			'cannot change corePackage, publicAccess in place',
		)
	})

	test('refuses to move a live service that already disagrees with what the namespace declares', async () => {
		const state = freshState()
		const current = await provisioned(state)
		liveService(state).autoscalingProfileId = 'oltp-staging'

		const error = await failure(update(state, current))

		expect(error.code).not.toBe(PROVIDER_NAMESPACE_UPDATE_UNCONFIRMED)
		expect(error.message).toContain('uses profile oltp-staging, but its namespace declares oltp-hobby')
		expect(state.calls.some((call) => call.startsWith('autoscaling:'))).toBe(false)
	})

	test('a platform refusal of the PUT is definite, not unconfirmed', async () => {
		const state = freshState()
		const current = await provisioned(state)
		state.autoscalingRefused = true

		const error = await failure(update(state, current))

		expect(error.code).toBe('invalidUserInput')
		expect(liveService(state).autoscalingProfileId).toBe('oltp-hobby')
	})

	test('a lost process after an accepted PUT is unconfirmed, and applying the same plan again converges', async () => {
		const state = freshState()
		const current = await provisioned(state)
		state.autoscalingProcessLost = true

		const error = await failure(update(state, current))

		expect(error.code).toBe(PROVIDER_NAMESPACE_UPDATE_UNCONFIRMED)
		expect(error.retryable).toBe(true)
		expect(liveService(state).autoscalingProfileId).toBe('oltp-production')
		const putsBefore = state.calls.filter((call) => call.startsWith('autoscaling:')).length

		// The stored target still declares the old profile; the live service is the change in progress.
		const result = await update(state, current)

		expect(zeropsNamespaceTargetCodec.decode(result.target.payload).postgres?.profile).toBe('oltp-production')
		expect(state.calls.filter((call) => call.startsWith('autoscaling:')).length).toBe(putsBefore)
	})

	test('a profile the platform accepts but never reads back is unconfirmed', async () => {
		const state = freshState()
		const current = await provisioned(state)
		state.autoscalingIgnored = true

		const error = await failure(update(state, current))

		expect(error.code).toBe(PROVIDER_NAMESPACE_UPDATE_UNCONFIRMED)
		expect(error.detail).toContain('still reads oltp-hobby')
	})
})
