import {
	type ProviderDeploymentNamespace,
	ProviderInvocationAbort,
	ProviderNamespaceError,
	type ProviderNamespaceOperator,
	type ProviderRegistration,
} from '@fabrika/provider-contract'
import { FABRIKA_PROXY_MANIFEST_JSON } from '@fabrika/proxy-contract'
import { describe, expect, spyOn, test } from 'bun:test'
import {
	createZeropsApi,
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
import {
	compileFabrikaManifest,
	createZeropsArtifactSourceDescriptor,
	manifestServiceHostnames,
	zeropsArtifactCodec,
	type ZeropsArtifactSourceDescriptor,
} from '../manifest'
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
import { decodeZeropsNamespaceProxySource } from '../namespace/proxy-source'
import type { ZeropsNamespaceProxySource } from '../namespace/types'
import type { ZeropsAppConfig } from '../types'

interface FakeState {
	projects: Map<string, ZeropsProject>
	services: Map<string, ZeropsService[]>
	env: Map<string, Map<string, ZeropsServiceEnv>>
	versions: Map<string, ZeropsAppVersion[]>
	calls: string[]
	importProjectCount: number
	triggerCount: number
	uploadSequence: number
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
}

const freshState = (): FakeState => ({
	projects: new Map(),
	services: new Map(),
	env: new Map(),
	versions: new Map(),
	calls: [],
	importProjectCount: 0,
	triggerCount: 0,
	uploadSequence: 0,
	failImportAfterMutation: false,
	failTriggerAfterMutation: false,
	subdomainNotHttp: false,
	subdomainStaysDisabled: false,
	importProjectError: null,
	serviceEnvError: null,
	failServiceEnvListAfterPublish: false,
})

const projectId = 'project-1'
const proxyId = 'proxy-service'
const postgresId = 'postgres-service'
const PIN: ZeropsNamespaceProxySource = {
	repository: { owner: 'example', name: 'platform' },
	commitSha: 'a'.repeat(40),
	descriptor: await createZeropsArtifactSourceDescriptor('zerops:\n  - setup: proxy\n'),
}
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
		processes: [{ id: `import-${service.id}` }],
	})),
})

const makeApi = (state: FakeState): ZeropsApi => ({
	importServices: async ({ projectId: id, yaml }) => {
		expect(yaml).not.toContain('startWithoutCode')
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
		state.uploadSequence++
		const version: ZeropsAppVersion = {
			id: `uploaded-version-${state.uploadSequence}`,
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
		state.triggerCount++
		for (const versions of state.versions.values()) {
			const version = versions.find((candidate) => candidate.id === appVersionId)
			if (version !== undefined) {
				version.status = 'ACTIVE'
				state.calls.push(`buildAndDeployAppVersion:${appVersionId}`)
				if (state.failTriggerAfterMutation) {
					state.failTriggerAfterMutation = false
					throw new Error('build response lost')
				}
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
		throw new ZeropsApiError('App version not found', 400, 'appVersionNotFound')
	},
	latestAppVersion: async ({ serviceId }) => {
		const versions = state.versions.get(serviceId) ?? []
		return versions[versions.length - 1] ?? null
	},
	cancelBuild: async () => {},
	getProcess: async ({ processId }) => {
		state.calls.push(`wait:${processId}`)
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
	proxySource: PIN,
	source: {
		resolve: async (input) => ({ runId: input.runId, commitSha: input.requestedRef, descriptorSha256: input.descriptorSha256 }),
		upload: async (input) => {
			state.calls.push(`upload:${input.appVersionId}`)
			expect(input.archiveKind).toBe('platform')
			return { runId: input.runId, appVersionId: input.appVersionId, commitSha: input.commitSha, descriptorSha256: input.descriptor.sha256 }
		},
		cancel: async (input) => {
			state.calls.push(`cancelSource:${input.appVersionId}`)
		},
	},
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
		payload: zeropsNamespaceTargetCodec.encode({ proxySource: PIN, ...target }),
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

describe('immutable namespace proxy sources', () => {
	test('copies the selected default only into new plans and preserves persisted pins', () => {
		const state = freshState()
		const other = { ...PIN, commitSha: 'b'.repeat(40) }
		const capabilities = createZeropsNamespaceCapabilities({ ...options(state), proxySource: other })
		const existing = capabilities.normalize(namespace({ proxySource: PIN }))
		expect(zeropsNamespaceTargetCodec.decode(existing.target.payload).proxySource).toEqual(PIN)
		const planned = capabilities.operator?.plan({ id: 'apps-prod', env: 'prod', preset: 'mid' })
		if (planned === undefined) throw new Error('operator missing')
		expect(zeropsNamespaceTargetCodec.decode(planned.namespace.target.payload).proxySource).toEqual(other)
	})

	test('legacy records remain inspectable and cannot mutate or inherit a default', async () => {
		const state = freshState()
		const capabilities = createZeropsNamespaceCapabilities(options(state))
		const legacy = namespace({ proxySource: undefined, proxyBuildFromGit: 'https://github.com/example/platform@old' })
		expect(zeropsNamespaceTargetCodec.decode(capabilities.normalize(legacy).target.payload).proxySource).toBeUndefined()
		expect(capabilities.operator?.present(legacy).facts).toContainEqual({ label: 'Proxy source', value: 'Unpinned (mutations blocked)' })
		for (const operation of ['provision', 'reconcile']) {
			if (operation !== 'provision' && operation !== 'reconcile') throw new Error('invalid operation')
			await expect(run(capabilities, legacy, [], operation)).rejects.toThrow('unpinned')
		}
		expect(state.calls).toEqual([])
	})

	test('rejects malformed pins, byte digest mismatch and conflicting checkpoints before writes', async () => {
		for (
			const invalid of [
				{ ...PIN, extra: true },
				{ ...PIN, repository: { owner: 'Example', name: 'platform' } },
				{ ...PIN, commitSha: 'HEAD' },
				{ ...PIN, descriptor: { ...PIN.descriptor, path: 'sub/zerops.yaml' } },
				{ ...PIN, descriptor: { ...PIN.descriptor, contents: 'zerops:\n - setup: other\n' } },
			]
		) expect(() => decodeZeropsNamespaceProxySource(invalid)).toThrow()
		const state = freshState()
		const capabilities = createZeropsNamespaceCapabilities(options(state))
		await expect(run(capabilities, namespace({ proxySource: { ...PIN, descriptor: { ...PIN.descriptor, sha256: '0'.repeat(64) } } }), [])).rejects
			.toThrow('digest mismatch')
		await expect(run(capabilities, namespace({ proxyBaselineSequence: 1 }), [])).rejects.toThrow('Legacy proxy operational')
		await expect(
			run(
				capabilities,
				namespace({ proxyBuild: { runId: 'run', appVersionId: 'v', phase: 'source_uploaded', source: { ...PIN, commitSha: 'b'.repeat(40) } } }),
				[],
			),
		).rejects.toThrow('conflicts')
		expect(state.calls).toEqual([])
	})

	test('resolves and uploads the persisted public commit, builds canonical descriptor on its exact reservation', async () => {
		const state = freshState()
		const base = options(state)
		const capabilities = createZeropsNamespaceCapabilities({
			...base,
			proxySource: { ...PIN, commitSha: 'b'.repeat(40) },
			source: {
				resolve: async (input) => {
					expect(input.repository).toEqual(PIN.repository)
					expect(input.requestedRef).toBe(PIN.commitSha)
					expect(input.expectedCommitSha).toBe(PIN.commitSha)
					expect(input.githubInstallationId).toBeUndefined()
					return { runId: input.runId, commitSha: PIN.commitSha, descriptorSha256: PIN.descriptor.sha256 }
				},
				upload: async (input) => {
					expect(input.commitSha).toBe(PIN.commitSha)
					expect(input.archiveKind).toBe('platform')
					expect(input.githubInstallationId).toBeUndefined()
					state.calls.push(`upload:${input.appVersionId}`)
					return { runId: input.runId, appVersionId: input.appVersionId, commitSha: input.commitSha, descriptorSha256: input.descriptor.sha256 }
				},
				cancel: async () => {},
			},
			api: {
				...base.api,
				buildAndDeployAppVersion: async (input) => {
					expect(input.zeropsYamlSetup).toBe('proxy')
					expect(input.zeropsYaml).toContain('setup: proxy')
					expect(state.calls).toContain(`upload:${input.appVersionId}`)
					return base.api.buildAndDeployAppVersion(input)
				},
			},
		})
		const checkpoints: ProviderDeploymentNamespace[] = []
		await run(capabilities, namespace({}), checkpoints)
		expect(checkpoints.map((entry) => zeropsNamespaceTargetCodec.decode(entry.target.payload).proxyBuild?.phase).filter(Boolean)).toEqual([
			'version_created',
			'source_uploaded',
			'build_trigger_requested',
			'build_triggered',
		])
		expect(state.calls.some((call) => call.startsWith('trigger:'))).toBe(false)
	})

	for (const phase of ['version_created', 'source_uploaded', 'build_trigger_requested', 'build_triggered']) {
		test(`recovers ${phase} without adopting a newer version or reimporting codeless code`, async () => {
			const state = freshState()
			const capabilities = createZeropsNamespaceCapabilities(options(state))
			const checkpoints: ProviderDeploymentNamespace[] = []
			await run(capabilities, namespace({}), checkpoints)
			const saved = checkpoints.find((entry) => zeropsNamespaceTargetCodec.decode(entry.target.payload).proxyBuild?.phase === phase)
			if (saved === undefined) throw new Error('checkpoint missing')
			state.calls.length = 0
			state.versions.get(proxyId)?.push({ id: 'unrelated', status: 'ACTIVE', sequence: 999 })
			await run(capabilities, saved, [])
			if (phase === 'version_created') {
				expect(state.calls.indexOf('cancelSource:uploaded-version-1')).toBeLessThan(state.calls.indexOf('deleteAppVersion:uploaded-version-1'))
				expect(state.calls).toContain(`createAppVersion:${proxyId}`)
			} else {
				expect(state.calls).not.toContain(`createAppVersion:${proxyId}`)
				expect(state.calls).not.toContain('deleteAppVersion:uploaded-version-1')
			}
			expect(state.calls).not.toContain('buildAndDeployAppVersion:unrelated')
			if (phase !== 'version_created') expect(state.calls.filter((call) => call.startsWith('put:'))).toEqual([])
			else expect(state.calls).toContain(`put:${proxyId}:${FABRIKA_PROXY_MANIFEST_JSON}`)
		})
	}

	test('rejects transport identity mismatches before submission', async () => {
		const state = freshState()
		const base = options(state)
		const source = base.source
		if (source === undefined) throw new Error('source missing')
		const wrongResolve = createZeropsNamespaceCapabilities({
			...base,
			source: { ...source, resolve: async (input) => ({ runId: input.runId, commitSha: 'b'.repeat(40), descriptorSha256: input.descriptorSha256 }) },
		})
		await expect(run(wrongResolve, namespace({}), [])).rejects.toThrow('resolution identity mismatch')
		expect(state.calls).toEqual([])
		const wrongUpload = createZeropsNamespaceCapabilities({
			...base,
			source: {
				...source,
				upload: async (input) => ({ runId: input.runId, appVersionId: 'other', commitSha: input.commitSha, descriptorSha256: input.descriptor.sha256 }),
			},
		})
		const checkpoints: ProviderDeploymentNamespace[] = []
		await expect(run(wrongUpload, namespace({}), checkpoints)).rejects.toThrow('upload identity mismatch')
		expect(state.triggerCount).toBe(0)
		expect(state.calls).toContain('cancelSource:uploaded-version-1')
		expect(state.calls).toContain('deleteAppVersion:uploaded-version-1')
		expect(zeropsNamespaceTargetCodec.decode(checkpoints.at(-1)?.target.payload ?? {}).proxyBuild).toBeUndefined()
	})

	test('source cancellation failure permits cleanup but new reservation waits for exact GET absence', async () => {
		const state = freshState()
		const base = options(state)
		const source = base.source
		if (source === undefined) throw new Error('source missing')
		const checkpoints: ProviderDeploymentNamespace[] = []
		await run(createZeropsNamespaceCapabilities(base), namespace({}), checkpoints)
		const saved = checkpoints.find((entry) => zeropsNamespaceTargetCodec.decode(entry.target.payload).proxyBuild?.phase === 'version_created')
		if (saved === undefined) throw new Error('checkpoint missing')
		state.calls.length = 0
		let uncertain = true
		const capabilities = createZeropsNamespaceCapabilities({
			...base,
			api: {
				...base.api,
				getAppVersion: async (input) => {
					state.calls.push(`getAppVersion:${input.appVersionId}`)
					if (uncertain) throw new Error('observation unavailable')
					return base.api.getAppVersion(input)
				},
			},
			source: {
				...source,
				cancel: async () => {
					throw new Error('source cancellation unresolved')
				},
			},
		})
		await expect(run(capabilities, saved, [])).rejects.toThrow('remains unresolved')
		expect(state.calls).toEqual(['deleteAppVersion:uploaded-version-1', 'getAppVersion:uploaded-version-1'])
		uncertain = false
		state.calls.length = 0
		const result = await run(capabilities, saved, [])
		expect(state.calls.slice(0, 2)).toEqual(['deleteAppVersion:uploaded-version-1', 'getAppVersion:uploaded-version-1'])
		expect(state.calls.indexOf(`createAppVersion:${proxyId}`)).toBeGreaterThan(1)
		expect(state.calls).not.toContain('buildAndDeployAppVersion:uploaded-version-1')
		expect(zeropsNamespaceTargetCodec.decode(result.target.payload).proxyDeployment?.appVersionId).toBe('uploaded-version-2')
	})

	test('an ambiguous UPLOADING version times out unresolved without deletion or resubmission', async () => {
		const state = freshState()
		const base = options(state)
		const checkpoints: ProviderDeploymentNamespace[] = []
		const capabilities = createZeropsNamespaceCapabilities({
			...base,
			api: {
				...base.api,
				buildAndDeployAppVersion: async () => {
					throw new Error('response lost')
				},
			},
		})
		let now = 0
		const clock = spyOn(Date, 'now').mockImplementation(() => {
			now += 71 * 60 * 1000
			return now
		})
		try {
			await expect(run(capabilities, namespace({}), checkpoints)).rejects.toThrow('remains unresolved')
			const saved = checkpoints.at(-1)
			if (saved === undefined) throw new Error('checkpoint missing')
			expect(zeropsNamespaceTargetCodec.decode(saved.target.payload).proxyBuild?.phase).toBe('build_trigger_requested')
			state.calls.length = 0
			await expect(run(capabilities, saved, [])).rejects.toThrow('remains unresolved')
			expect(state.calls.filter((call) => /createAppVersion|deleteAppVersion|buildAndDeploy/.test(call))).toEqual([])
		} finally {
			clock.mockRestore()
		}
	})

	for (const kind of ['lease_lost', 'cancel_requested']) {
		test(`retains durable work on ${kind} and never deletes a potentially accepted version`, async () => {
			if (kind !== 'lease_lost' && kind !== 'cancel_requested') throw new Error('invalid abort')
			const state = freshState()
			const base = options(state)
			const abort = new AbortController()
			const capabilities = createZeropsNamespaceCapabilities({
				...base,
				api: {
					...base.api,
					buildAndDeployAppVersion: async () => {
						abort.abort(new ProviderInvocationAbort(kind))
						throw abort.signal.reason
					},
					cancelBuild: async ({ signal }) => {
						expect(signal.aborted).toBe(false)
						state.calls.push('cancelBuild')
					},
				},
			})
			const checkpoints: ProviderDeploymentNamespace[] = []
			await expect(capabilities.provision({
				namespace: namespace({}),
				signal: abort.signal,
				events: {
					checkpoint: async (value) => {
						checkpoints.push(value)
					},
				},
			})).rejects.toThrow()
			expect(state.calls.includes('cancelBuild')).toBe(kind === 'cancel_requested')
			expect(state.calls.some((call) => call.startsWith('deleteAppVersion'))).toBe(false)
			expect(zeropsNamespaceTargetCodec.decode(checkpoints.at(-1)?.target.payload ?? {}).proxyBuild?.phase).toBe('build_trigger_requested')
		})
	}
})

describe('namespace deployed source evidence and settlement', () => {
	test('explicit reconciliation reactivates persisted A under default B and repairs an out-of-band rollback with A', async () => {
		const state = freshState()
		const base = options(state)
		const initial = await run(createZeropsNamespaceCapabilities(base), namespace({}), [])
		const evidence = zeropsNamespaceTargetCodec.decode(initial.target.payload).proxyDeployment
		expect(evidence).toEqual({
			manifestSha256: 'c7fa47689d28b34c369a8a8239429a6a18698ee431afa7d0938c9a7240ae1b9a',
			appVersionId: 'uploaded-version-1',
			repository: PIN.repository,
			commitSha: PIN.commitSha,
			descriptorSha256: PIN.descriptor.sha256,
		})
		const source = base.source
		if (source === undefined) throw new Error('source missing')
		let resolutions = 0
		const capabilities = createZeropsNamespaceCapabilities({
			...base,
			proxySource: { ...PIN, commitSha: 'b'.repeat(40) },
			source: {
				...source,
				resolve: async (input) => {
					resolutions++
					expect(input.requestedRef).toBe(PIN.commitSha)
					return source.resolve(input)
				},
			},
		})
		state.calls.length = 0
		const unchanged = await run(capabilities, initial, [], 'reconcile')
		expect(resolutions).toBe(1)
		expect(state.calls.some((call) => call.startsWith('createAppVersion:'))).toBe(true)
		const refreshed = zeropsNamespaceTargetCodec.decode(unchanged.target.payload).proxyDeployment
		expect(refreshed?.commitSha).toBe(PIN.commitSha)
		expect(refreshed?.appVersionId).not.toBe(evidence?.appVersionId)
		const prior = state.versions.get(proxyId)?.find(version => version.id === refreshed?.appVersionId)
		if (prior === undefined) throw new Error('version missing')
		prior.status = 'BACKUP'
		state.versions.get(proxyId)?.push({ id: 'external-code', status: 'ACTIVE', sequence: 999 })
		const repaired = await run(capabilities, unchanged, [], 'reconcile')
		expect(resolutions).toBe(2)
		const deployed = zeropsNamespaceTargetCodec.decode(repaired.target.payload).proxyDeployment
		expect(deployed?.commitSha).toBe(PIN.commitSha)
		expect(deployed?.appVersionId).not.toBe('external-code')
		expect(deployed?.appVersionId).not.toBe(evidence?.appVersionId)
	})

	test('mismatched recorded source evidence rebuilds the namespace pin rather than adopting the version', async () => {
		const state = freshState()
		const capabilities = createZeropsNamespaceCapabilities(options(state))
		const initial = await run(capabilities, namespace({}), [])
		const target = zeropsNamespaceTargetCodec.decode(initial.target.payload)
		if (target.proxyDeployment === undefined) throw new Error('deployment missing')
		const result = await run(
			capabilities,
			namespace({ ...target, proxyDeployment: { ...target.proxyDeployment, commitSha: 'b'.repeat(40) } }),
			[],
			'reconcile',
		)
		expect(state.triggerCount).toBe(2)
		expect(zeropsNamespaceTargetCodec.decode(result.target.payload).proxyDeployment?.commitSha).toBe(PIN.commitSha)
		expect(() => zeropsNamespaceTargetCodec.decode({ proxyDeployment: { ...target.proxyDeployment, repository: { ...PIN.repository }, extra: true } }))
			.toThrow()
	})

	for (const observation of ['unavailable', 'unknown', 'UPLOADING']) {
		test(`a recorded deployment that is ${observation} remains unresolved without competing writes`, async () => {
			const state = freshState()
			const base = options(state)
			const initial = await run(createZeropsNamespaceCapabilities(base), namespace({}), [])
			state.calls.length = 0
			const capabilities = createZeropsNamespaceCapabilities({
				...base,
				api: {
					...base.api,
					getAppVersion: async ({ appVersionId }) => {
						if (observation === 'unavailable') throw new Error('unavailable')
						return observation === 'unknown' ? { id: appVersionId } : { id: appVersionId, status: 'UPLOADING' }
					},
				},
			})
			const checkpoints: ProviderDeploymentNamespace[] = []
			try {
				await run(capabilities, initial, checkpoints, 'reconcile')
				throw new Error('expected unresolved state')
			} catch (cause) {
				expect(cause).toBeInstanceOf(ProviderNamespaceError)
				if (!(cause instanceof ProviderNamespaceError)) throw cause
				expect(cause.retryable).toBe(true)
			}
			expect(state.calls).toEqual([])
			expect(zeropsNamespaceTargetCodec.decode(checkpoints.at(-1)?.target.payload ?? {}).ready).toBe(false)
		})
	}

	test('an adopted exclusive namespace retains adoption after a transient readiness failure', async () => {
		const state = freshState()
		state.projects.set(projectId, project(projectId, 'apps-prod', 'operator project'))
		state.services.set(projectId, [proxy()])
		const base = options(state)
		const capabilities = createZeropsNamespaceCapabilities(base)
		const adoption = namespace({ projectId, projectName: 'apps-prod', corePackage: 'SERIOUS', managed: false }, { exclusiveAppId: 'notes' })
		const initial = await run(capabilities, adoption, [])
		state.services.get(projectId)?.push({ id: 'notes-service', name: 'notesapi', projectId, base: 'alpine/bun@1.3', status: 'ACTIVE' })
		const unavailable = createZeropsNamespaceCapabilities({
			...base,
			api: {
				...base.api,
				getAppVersion: async () => {
					throw new Error('temporarily unavailable')
				},
			},
		})
		const checkpoints: ProviderDeploymentNamespace[] = []
		await expect(run(unavailable, initial, checkpoints, 'reconcile')).rejects.toThrow('unresolved')
		const retry = checkpoints.at(-1)
		if (retry === undefined) throw new Error('checkpoint missing')
		expect(zeropsNamespaceTargetCodec.decode(retry.target.payload).ready).toBe(false)
		const recovered = await run(capabilities, retry, [], 'reconcile')
		expect(zeropsNamespaceTargetCodec.decode(recovered.target.payload).ready).toBe(true)
		expect(state.triggerCount).toBe(1)
		await expect(run(capabilities, adoption, [])).rejects.toThrow('contains unmanaged service')
	})

	for (const status of ['BUILD_FAILED', 'DEPLOY_FAILED', 'CANCELLED']) {
		test(`retires settled ${status} before a later explicit retry reserves the same pin`, async () => {
			if (status !== 'BUILD_FAILED' && status !== 'DEPLOY_FAILED' && status !== 'CANCELLED') throw new Error('invalid status')
			const state = freshState()
			const base = options(state)
			const capabilities = createZeropsNamespaceCapabilities({
				...base,
				api: { ...base.api, getAppVersion: async ({ appVersionId }) => ({ id: appVersionId, status }) },
			})
			const checkpoints: ProviderDeploymentNamespace[] = []
			await expect(run(capabilities, namespace({}), checkpoints)).rejects.toThrow(status)
			const settled = checkpoints.at(-1)
			if (settled === undefined) throw new Error('checkpoint missing')
			expect(zeropsNamespaceTargetCodec.decode(settled.target.payload)).toMatchObject({ ready: false, proxySource: PIN })
			expect(zeropsNamespaceTargetCodec.decode(settled.target.payload).proxyBuild).toBeUndefined()
			expect(zeropsNamespaceTargetCodec.decode(settled.target.payload).proxyDeployment).toBeUndefined()
			const result = await run(createZeropsNamespaceCapabilities(base), settled, [])
			expect(zeropsNamespaceTargetCodec.decode(result.target.payload).proxyDeployment).toMatchObject({
				appVersionId: 'uploaded-version-2',
				commitSha: PIN.commitSha,
			})
		})
	}

	test('userDataSyncRunning durably restores source_uploaded and retries the same version without source availability', async () => {
		const state = freshState()
		const base = options(state)
		const rejected = createZeropsNamespaceCapabilities({
			...base,
			api: {
				...base.api,
				buildAndDeployAppVersion: async () => {
					throw new ZeropsApiError('sync running', 400, 'userDataSyncRunning')
				},
			},
		})
		const checkpoints: ProviderDeploymentNamespace[] = []
		await expect(run(rejected, namespace({}), checkpoints)).rejects.toThrow('retry the uploaded version')
		const saved = checkpoints.at(-1)
		if (saved === undefined) throw new Error('checkpoint missing')
		expect(zeropsNamespaceTargetCodec.decode(saved.target.payload).proxyBuild?.phase).toBe('source_uploaded')
		state.calls.length = 0
		const result = await run(createZeropsNamespaceCapabilities({ ...base, source: undefined }), saved, [])
		expect(state.calls).not.toContain(`createAppVersion:${proxyId}`)
		expect(state.calls).toContain('buildAndDeployAppVersion:uploaded-version-1')
		expect(zeropsNamespaceTargetCodec.decode(result.target.payload).proxyDeployment?.appVersionId).toBe('uploaded-version-1')
	})

	for (const phase of ['build_trigger_requested', 'build_triggered']) {
		test(`recovers ${phase} without GitHub or source availability`, async () => {
			const state = freshState()
			const base = options(state)
			const checkpoints: ProviderDeploymentNamespace[] = []
			await run(createZeropsNamespaceCapabilities(base), namespace({}), checkpoints)
			const saved = checkpoints.find((entry) => zeropsNamespaceTargetCodec.decode(entry.target.payload).proxyBuild?.phase === phase)
			if (saved === undefined) throw new Error('checkpoint missing')
			state.calls.length = 0
			const result = await run(createZeropsNamespaceCapabilities({ ...base, source: undefined }), saved, [])
			expect(zeropsNamespaceTargetCodec.decode(result.target.payload).ready).toBe(true)
			expect(state.calls).toEqual(phase === 'build_triggered' ? ['wait:process-uploaded-version-1'] : [])
		})
	}

	for (const loss of ['response', 'checkpoint']) {
		test(`lost deletion ${loss} recovers only after confirmed appVersionNotFound`, async () => {
			const state = freshState()
			const base = options(state)
			const checkpoints: ProviderDeploymentNamespace[] = []
			await run(createZeropsNamespaceCapabilities(base), namespace({}), checkpoints)
			const saved = checkpoints.find((entry) => zeropsNamespaceTargetCodec.decode(entry.target.payload).proxyBuild?.phase === 'version_created')
			if (saved === undefined) throw new Error('checkpoint missing')
			let deleted = false
			let absenceError = new ZeropsApiError('unclassified refusal', 400, 'unknown')
			const deletionApi = createZeropsApi({
				token: 'test-token',
				baseUrl: 'https://zerops.test',
				fetchImpl: async (url, init) => {
					expect(url).toBe('https://zerops.test/app-version/uploaded-version-1')
					expect(init?.method).toBe('DELETE')
					return Response.json({ meta: [{ error: 'upstream-secret-must-not-leak', code: absenceError.code, metadata: null }] }, {
						status: absenceError.status,
					})
				},
			})
			const capabilities = createZeropsNamespaceCapabilities({
				...base,
				api: {
					...base.api,
					deleteAppVersion: async (input) => {
						if (deleted) return deletionApi.deleteAppVersion(input)
						await base.api.deleteAppVersion(input)
						deleted = true
						if (loss === 'response') throw new Error('response lost')
					},
				},
			})
			await expect(capabilities.provision({
				namespace: saved,
				signal: new AbortController().signal,
				events: {
					checkpoint: async (value) => {
						if (deleted && zeropsNamespaceTargetCodec.decode(value.target.payload).proxyBuild === undefined) throw new Error('checkpoint lost')
					},
				},
			})).rejects.toThrow()
			state.calls.length = 0
			for (
				const error of [
					new ZeropsApiError('unclassified refusal', 400, 'unknown'),
					new ZeropsApiError('not found', 404, 'unknown'),
					new ZeropsApiError('wrong status', 404, 'appVersionNotFound'),
				]
			) {
				absenceError = error
				await expect(run(capabilities, saved, [])).rejects.toThrow('remains unresolved')
				expect(state.calls).not.toContain(`createAppVersion:${proxyId}`)
				expect(state.calls.some((call) => call.startsWith('buildAndDeployAppVersion:'))).toBe(false)
			}
			absenceError = new ZeropsApiError('App version not found', 400, 'appVersionNotFound')
			state.calls.length = 0
			const recoveredCheckpoints: ProviderDeploymentNamespace[] = []
			const result = await run(capabilities, saved, recoveredCheckpoints)
			expect(zeropsNamespaceTargetCodec.decode(result.target.payload).ready).toBe(true)
			expect(state.calls.indexOf('cancelSource:uploaded-version-1')).toBeLessThan(state.calls.indexOf(`createAppVersion:${proxyId}`))
			expect(recoveredCheckpoints.some((entry) =>
				zeropsNamespaceTargetCodec.decode(entry.target.payload).proxyBuild === undefined
				&& zeropsNamespaceTargetCodec.decode(entry.target.payload).ready === false
			)).toBe(true)
			expect(state.calls.some((call) => call.startsWith('buildAndDeployAppVersion:'))).toBe(true)
		})
	}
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
		expect(state.calls.indexOf(`wait:import-${proxyId}`)).toBeLessThan(state.calls.indexOf(`put:${proxyId}:${FABRIKA_PROXY_MANIFEST_JSON}`))
		expect(state.calls).not.toContain(`importServices:${projectId}`)
		expect(state.env.get(proxyId)?.get(FABRIKA_PROXY_MANIFEST_JSON)?.content).toBe('{"apps":[]}')
		expect(state.env.get(proxyId)?.get(ZEROPS_NAMESPACE_IAM_ISSUER_VARIABLE)?.content).toBe('https://iam.example.test')
		expect(state.env.get(proxyId)?.get('FABRIKA_PROXY_SESSION_OWNER_JSON')?.content).toBe('null')
		expect(state.calls.indexOf(`put:${proxyId}:FABRIKA_PROXY_SESSION_OWNER_JSON`)).toBeLessThan(
			state.calls.indexOf('buildAndDeployAppVersion:uploaded-version-1'),
		)
		expect(JSON.stringify(checkpoints)).not.toContain('proxy-key-that-must-never-be-persisted')
	})

	test('recovers a lost ready checkpoint without importing or clearing the active proxy manifest', async () => {
		const state = freshState()
		const capabilities = createZeropsNamespaceCapabilities(options(state))
		let saved = namespace(zeropsNamespacePreset({
			preset: 'cheap',
			env: 'prod',
			projectName: 'apps-prod',
			proxyBuildFromGit: 'https://github.com/contember/fabrika-platform',
		}))
		await expect(capabilities.provision({
			namespace: saved,
			signal: new AbortController().signal,
			events: {
				checkpoint: async (value) => {
					if (zeropsNamespaceTargetCodec.decode(value.target.payload).ready) throw new Error('ready checkpoint lost')
					saved = value
				},
			},
		})).rejects.toThrow('ready checkpoint lost')
		expect(zeropsNamespaceTargetCodec.decode(saved.target.payload).proxyDeployment?.appVersionId).toBe('uploaded-version-1')
		const manifest = state.env.get(proxyId)?.get(FABRIKA_PROXY_MANIFEST_JSON)?.content
		expect(manifest).toBe('{"apps":[]}')
		state.calls.length = 0
		const recovered = await run(capabilities, saved, [])
		expect(zeropsNamespaceTargetCodec.decode(recovered.target.payload).ready).toBe(true)
		expect(state.triggerCount).toBe(1)
		expect(state.calls).not.toContain(`importServices:${projectId}`)
		expect(state.calls).not.toContain('createAppVersion:proxy-service')
		expect(state.env.get(proxyId)?.get(FABRIKA_PROXY_MANIFEST_JSON)?.content).toBe(manifest)
	})

	test('refuses partial namespace resources without recreating or mutating services', async () => {
		const state = freshState()
		const capabilities = createZeropsNamespaceCapabilities(options(state))
		const ready = await run(
			capabilities,
			namespace(zeropsNamespacePreset({
				preset: 'cheap',
				env: 'prod',
				projectName: 'apps-prod',
				proxyBuildFromGit: 'https://github.com/contember/fabrika-platform',
			})),
			[],
		)
		state.services.set(projectId, [proxy()])
		state.calls.length = 0
		await expect(run(capabilities, ready, [], 'reconcile')).rejects.toThrow('no shared PostgreSQL service')
		expect(state.calls).toEqual([])
	})

	test('refuses a lost import receipt without creating a duplicate or adopting its services', async () => {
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
		await expect(run(capabilities, initial, [])).rejects.toThrow('without a provisioning receipt')
		expect(state.importProjectCount).toBe(1)
		expect(state.projects.size).toBe(1)
	})

	test('checkpoints import receipts before interrupted polling and resumes their exact processes', async () => {
		const state = freshState()
		const base = options(state)
		let interrupted = true
		const capabilities = createZeropsNamespaceCapabilities({
			...base,
			api: {
				...base.api,
				getProcess: async (input) => {
					if (interrupted) throw new Error('poll interrupted')
					return base.api.getProcess(input)
				},
			},
		})
		const initial = namespace(
			zeropsNamespacePreset({ preset: 'cheap', env: 'prod', projectName: 'apps-prod', proxyBuildFromGit: base.proxyBuildFromGit }),
		)
		const checkpoints: ProviderDeploymentNamespace[] = []
		await expect(run(capabilities, initial, checkpoints)).rejects.toThrow('poll interrupted')
		const saved = checkpoints.at(-1)
		if (saved === undefined) throw new Error('expected import checkpoint')
		expect(zeropsNamespaceTargetCodec.decode(saved.target.payload)).toMatchObject({
			projectId,
			pendingImportServices: [
				{ id: postgresId, name: 'postgres', processes: [{ id: `import-${postgresId}` }] },
				{ id: proxyId, name: 'proxy', processes: [{ id: `import-${proxyId}` }] },
			],
		})
		expect(state.calls).toEqual(['importProject'])
		interrupted = false
		const ready = await run(capabilities, saved, [])
		expect(zeropsNamespaceTargetCodec.decode(ready.target.payload).pendingImportServices).toBeUndefined()
		expect(state.importProjectCount).toBe(1)
		expect(state.calls).toContain(`wait:import-${postgresId}`)
		expect(state.calls).toContain(`wait:import-${proxyId}`)
		expect(state.calls).not.toContain(`importServices:${projectId}`)
	})

	for (const outcome of ['RUNNING', 'FAILED']) {
		test(`preserves the proxy process across failed version discovery and refuses ready while it is ${outcome}`, async () => {
			const state = freshState()
			const base = options(state)
			let discoveryFailed = false
			let recovering = false
			let processStatus = outcome
			const capabilities = createZeropsNamespaceCapabilities({
				...base,
				sleep: async () => {
					throw new Error('poll interrupted')
				},
				api: {
					...base.api,
					getAppVersion: async (input) => {
						if (state.triggerCount > 0 && !discoveryFailed) {
							discoveryFailed = true
							throw new Error('discovery interrupted')
						}
						return base.api.getAppVersion(input)
					},
					getProcess: async (input) =>
						recovering && input.processId === 'process-uploaded-version-1'
							? { id: input.processId, status: processStatus }
							: base.api.getProcess(input),
				},
			})
			const checkpoints: ProviderDeploymentNamespace[] = []
			await expect(run(
				capabilities,
				namespace(zeropsNamespacePreset({
					preset: 'mid',
					env: 'prod',
					projectName: 'apps-prod',
					proxyBuildFromGit: base.proxyBuildFromGit,
				})),
				checkpoints,
			)).rejects.toThrow('remains unresolved')
			const saved = checkpoints.at(-1)
			if (saved === undefined) throw new Error('expected process checkpoint')
			expect(zeropsNamespaceTargetCodec.decode(saved.target.payload).proxyBuild?.processId).toBe('process-uploaded-version-1')
			recovering = true
			await expect(run(capabilities, saved, checkpoints)).rejects.toThrow(outcome === 'FAILED' ? 'finished as FAILED' : 'poll interrupted')
			expect(checkpoints.some((value) => zeropsNamespaceTargetCodec.decode(value.target.payload).ready)).toBe(false)
			expect(state.triggerCount).toBe(1)
			if (outcome === 'RUNNING') {
				processStatus = 'FINISHED'
				const ready = await run(capabilities, saved, [])
				expect(zeropsNamespaceTargetCodec.decode(ready.target.payload).ready).toBe(true)
				expect(state.triggerCount).toBe(1)
			}
		})
	}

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

		const result = await run(capabilities, initial, checkpoints)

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

	test('adopts an explicitly selected compatible project with service isolation enforced', async () => {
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

	test('reconciles namespace-owned services and disables session ownership without replacing an existing app proxy manifest', async () => {
		const state = freshState()
		const manifest = JSON.stringify({
			apps: [{ id: 'notes', hosts: ['notes.example.test'], upstream: 'notes:3000', gates: { rules: [{ path: '/*', kind: 'human' }] }, scheme: 'https' }],
		})
		state.projects.set(projectId, project(projectId, 'apps-prod', 'Managed by Fabrika namespace apps-prod (prod).'))
		state.services.set(projectId, [proxy()])
		ensureServiceEnv(state, proxyId).set(FABRIKA_PROXY_MANIFEST_JSON, {
			id: 'manifest',
			key: FABRIKA_PROXY_MANIFEST_JSON,
			content: manifest,
		})
		ensureServiceEnv(state, proxyId).set(ZEROPS_NAMESPACE_IAM_ISSUER_VARIABLE, {
			id: 'iam-url',
			key: ZEROPS_NAMESPACE_IAM_ISSUER_VARIABLE,
			content: 'https://iam.example.test',
		})
		ensureServiceEnv(state, proxyId).set('FABRIKA_PROXY_SESSION_OWNER_JSON', {
			id: 'session-owner',
			key: 'FABRIKA_PROXY_SESSION_OWNER_JSON',
			content: JSON.stringify({ issuer: 'https://iam.example.test', upstream: 'iam:3000' }),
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
		expect(state.env.get(proxyId)?.get(FABRIKA_PROXY_MANIFEST_JSON)?.content).toBe(manifest)
		expect(state.env.get(proxyId)?.get('FABRIKA_PROXY_SESSION_OWNER_JSON')?.content).toBe('null')
		expect(state.calls.indexOf(`put:${proxyId}:FABRIKA_PROXY_SESSION_OWNER_JSON`)).toBeLessThan(
			state.calls.indexOf('buildAndDeployAppVersion:uploaded-version-1'),
		)
		expect(state.triggerCount).toBe(1)
		expect(state.calls).not.toContain(`importServices:${projectId}`)

		state.calls.length = 0
		await run(capabilities, result, [], 'reconcile')
		expect(state.calls).not.toContain(`put:${proxyId}:FABRIKA_PROXY_SESSION_OWNER_JSON`)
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
		expect(state.calls.indexOf('buildAndDeployAppVersion:uploaded-version-1')).toBeLessThan(state.calls.indexOf(`enableSubdomain:${proxyId}`))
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
		expect(planned.presentation.facts).toContainEqual({ label: 'Project', value: 'apps-prod' })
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
