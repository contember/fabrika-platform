import type { JsonValue, ProviderDeployInput, ProviderTerminalOutcome, RuntimeProviderRun } from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import { parse } from 'yaml'
import { validateYaml } from '../../../installation-zerops/zerops/validate'
import { createZeropsApi, ZEROPS_SERVICE_NOT_HTTP, ZeropsApiError } from '../api'
import type { ZeropsService } from '../api'
import { defineApp, isZeropsAppConfig } from '../authoring'
import { zeropsTargetCodec } from '../codec'
import { compileImport, renderYaml } from '../compile'
import { createZeropsControlProvider, zeropsStoredTargetCodec } from '../control'
import { parseZeropsDescriptor } from '../descriptor'
import {
	compileFabrikaManifest,
	createZeropsArtifactSourceDescriptor,
	parseFabrikaManifest,
	parseImportDocument,
	zeropsArtifactCodec,
} from '../manifest'
import { createZeropsRuntimePlacementFactory } from '../namespace/runtime-placement'
import type {
	ZeropsRuntimePlacementOptions,
	ZeropsRuntimeUploadInput,
	ZeropsRuntimeUploadReceipt,
	ZeropsTrustedRuntimeUploadReceipt,
} from '../namespace/runtime-placement'
import { createZeropsProvider } from '../provider'
import {
	assertZeropsRuntimeRoleServices,
	finalizeZeropsRuntimePlacement,
	parseZeropsRuntimePlacementBinding,
	parseZeropsRuntimeRoles,
	planZeropsRuntimePlacement,
	zeropsRuntimeRolesFromAllocation,
} from '../runtime-placement'
import type { ZeropsRuntimePlacementBinding, ZeropsRuntimeRecipient } from '../runtime-placement'
import { parseZeropsTrustedEnvironmentContract, zeropsTrustedEnvironmentContract } from '../trusted-environment'
import type { ZeropsTrustedEnvironment } from '../trusted-environment'
import type { ZeropsRuntimeTarget, ZeropsServiceSpec } from '../types'
import { allocation, binding, config, descriptor, manifest, roles, services, setups } from './runtime-placement-fixture'

const target: ZeropsRuntimeTarget = {
	projectId: binding.trustedProjectId,
	serviceId: binding.proxyServiceId,
	accessToken: 'private-operator-pat',
	runtimeRoles: roles,
	source: { runId: 'run1', repository: binding.repository, commitSha: binding.commitSha },
}

describe('strict runtime placement authoring and native serialization', () => {
	test('preserves frozen metadata through the current artifact and target codecs', () => {
		const authored = defineApp(config)
		expect(Object.isFrozen(authored.target.runtimeRoles)).toBe(true)
		expect(isZeropsAppConfig(authored)).toBe(true)
		expect(zeropsArtifactCodec.decode(zeropsArtifactCodec.encode(manifest))).toEqual(manifest)
		expect(zeropsTargetCodec.decode(zeropsTargetCodec.encode(target))).toEqual(target)
		expect(zeropsStoredTargetCodec.decode(zeropsStoredTargetCodec.encode({ serviceId: binding.proxyServiceId, runtimeRoles: roles }))).toEqual({
			serviceId: binding.proxyServiceId,
			runtimeRoles: roles,
		})
		expect(zeropsTargetCodec.version).toBe(2)
		expect(zeropsStoredTargetCodec.version).toBe(2)
		expect(zeropsArtifactCodec.version).toBe(3)
		expect(JSON.stringify(manifest)).not.toContain('private-operator-pat')
		expect(JSON.stringify(manifest)).not.toContain('trusted-project')
	})
	test('legacy target serialization remains byte-identical and lacks optional role fields', () => {
		expect(JSON.stringify(zeropsTargetCodec.encode({ projectId: 'project', serviceId: 'service', accessToken: 'token' })))
			.toBe('{"projectId":"project","serviceId":"service","accessToken":"token"}')
		expect(JSON.stringify(zeropsStoredTargetCodec.encode({ serviceId: 'service' }))).toBe('{"serviceId":"service"}')
	})
	test('role compilation requires a matching private operator snapshot', () => {
		expect(() => compileFabrikaManifest(config, 'preview', descriptor)).toThrow('private operator')
		expect(() => compileFabrikaManifest(config, 'preview', descriptor, { ...binding, appId: 'other' })).toThrow('private operator binding')
		expect(() =>
			compileFabrikaManifest(config, 'preview', descriptor, { ...binding, runtimeRoles: { ...roles, executionProjectReference: 'foreign' } })
		).toThrow('private operator binding')
	})
	test('native full runtime identifiers compile; shortened undeployable descriptor bases are refused', async () => {
		for (const base of ['bun@1.3', 'nodejs@22', 'nodejs@24']) {
			const generated = setups[1]
			if (generated === undefined) throw new Error('missing generated setup')
			const changed = await createZeropsArtifactSourceDescriptor(renderYaml({
				zerops: [setups[0], {
					...generated,
					build: { ...generated.build, base: [base] },
					run: { ...generated.run, base },
				}],
			}))
			expect(validateYaml('zerops-yaml', changed.contents).length).toBeGreaterThan(0)
			expect(() => compileFabrikaManifest(config, 'preview', changed, { ...binding, sourceDescriptorSha256: changed.sha256 })).toThrow(
				'native Bun or Node',
			)
		}
		for (const base of ['alpine/bun@1.3', 'alpine/nodejs@22', 'alpine/nodejs@24']) {
			const generated = setups[1], service = services[1]
			if (generated === undefined || service === undefined) throw new Error('missing generated fixture')
			const nativeType = base === 'alpine/bun@1.3' ? 'alpine/bun@1.3' : base === 'alpine/nodejs@22' ? 'alpine/nodejs@22' : 'alpine/nodejs@24'
			const changed = await createZeropsArtifactSourceDescriptor(renderYaml({
				zerops: [setups[0], {
					...generated,
					build: { ...generated.build, base: [base] },
					run: { ...generated.run, base },
				}],
			}))
			const nativeServices: ZeropsServiceSpec[] = [services[0] ?? service, { ...service, type: nativeType }, services[2] ?? service]
			const nativeAllocation = {
				...allocation,
				request: {
					...allocation.request,
					document: parseImportDocument(compileImport({
						target: {
							...config.target,
							services: () => nativeServices,
						},
						ctx: { env: 'preview' },
					})),
				},
			}
			const nativeRoles = zeropsRuntimeRolesFromAllocation(nativeAllocation)
			const compiled = compileFabrikaManifest(
				{ ...config, target: { ...config.target, runtimeRoles: nativeRoles, services: () => nativeServices } },
				'preview',
				changed,
				finalizeZeropsRuntimePlacement(nativeAllocation, { commitSha: binding.commitSha, sourceDescriptorSha256: changed.sha256 }),
			)
			expect(compiled.target.sourceDescriptor.sha256).toBe(changed.sha256)
			expect(validateYaml('zerops-yaml', changed.contents)).toEqual([])
		}
	})
	test('unknown, missing, credential-bearing and broadened role metadata is rejected at every boundary', () => {
		for (
			const value of [
				null,
				{},
				{ ...roles, token: 'secret' },
				{ ...roles, trustedProjectId: 'model-project' },
				{ ...roles, generated: roles.trusted },
				{ ...roles, executionProjectReference: roles.trustedProjectReference },
				{ ...roles, dataOrigin: 'http://private:8080' },
				{ ...roles, generatedOrigin: 'https://user:secret@demo.prg1.zerops.app' },
				{ ...roles, dataOrigin: `${roles.dataOrigin}/data` },
				{ ...roles, generatedOrigin: 'https://external.example.com' },
			]
		) {
			expect(() => parseZeropsRuntimeRoles(value)).toThrow()
			expect(() => parseFabrikaManifest({ ...manifest, target: { ...manifest.target, runtimeRoles: value } })).toThrow()
			expect(() => zeropsTargetCodec.decode({ projectId: 'project', serviceId: 'service', accessToken: 'token', runtimeRoles: value })).toThrow()
			expect(() => zeropsStoredTargetCodec.decode({ serviceId: 'service', runtimeRoles: value })).toThrow()
		}
		expect(() => parseFabrikaManifest({ ...manifest, target: { ...manifest.target, arbitraryIngress: true } })).toThrow('runtime target field')
	})
	test('two different preconfigured projects are mandatory; operator scope includes app/env/repository and a budget', () => {
		for (
			const invalid of [
				{ ...binding, executionProjectId: binding.trustedProjectId },
				{ ...binding, apiToken: 'secret' },
				{ ...binding, maxExecutionServices: 0 },
				{ ...binding, commitSha: 'main' },
				{ ...binding, proxyServiceId: binding.iamServiceId },
			]
		) {
			expect(() => parseZeropsRuntimePlacementBinding(invalid)).toThrow()
		}
	})
	test('final compiler binding must retain the exact authorized allocation, budgets, native document and receipt digest', () => {
		for (
			const changed of [
				{ ...allocation, generatedServiceId: 'unrecorded-generated' },
				{ ...allocation, generatedOrigin: 'https://unrecorded.prg1.zerops.app' },
				{ ...allocation, request: { ...allocation.request, maxExecutionServices: 100 } },
				{ ...allocation, request: { ...allocation.request, env: 'production' } },
				{ ...allocation, request: { ...allocation.request, roles: { ...allocation.request.roles, revisionId: 'unrecorded-revision' } } },
				{
					...allocation,
					request: {
						...allocation.request,
						document: { services: allocation.request.document.services.map((service) => ({ ...service, maxContainers: 100 })) },
					},
				},
			]
		) {
			expect(() => compileFabrikaManifest(config, 'preview', descriptor, { ...binding, allocation: changed })).toThrow('authorized allocation receipt')
		}
		const { allocationSha256: _digest, ...unpinnedRoles } = roles
		expect(() => parseZeropsRuntimeRoles(unpinnedRoles)).toThrow()
		expect(() => parseZeropsRuntimeRoles({ ...roles, allocationSha256: 'not-a-digest' })).toThrow()
	})
	test('the planner renders native services-only YAML into exactly two projects and narrows credential recipients', () => {
		const plan = planZeropsRuntimePlacement(manifest, binding)
		const trusted: unknown = parse(plan.trusted.yaml), execution: unknown = parse(plan.execution.yaml)
		expect(trusted).toEqual(plan.trusted.document)
		expect(execution).toEqual(plan.execution.document)
		expect(plan.trusted.document.services.map(({ hostname }) => hostname)).toEqual([roles.trusted, roles.postgres])
		expect(plan.execution.document.services.map(({ hostname }) => hostname)).toEqual([roles.generated])
		for (const { envIsolation, override, startWithoutCode } of [...plan.trusted.document.services, ...plan.execution.document.services]) {
			expect(envIsolation).toBe('service')
			expect(override).toBe(true)
			expect(startWithoutCode).toBeUndefined()
		}
		expect(plan.transport).toEqual({
			dataUrl: `${roles.dataOrigin}/data`,
			generatedUrl: roles.generatedOrigin,
			dataMethod: 'POST',
			dataPath: '/data',
			authorization: 'invocation-capability',
			generatedProtocol: 'generated-runtime-http',
		})
		const recipient: ZeropsRuntimeRecipient = { role: 'trusted', projectId: binding.trustedProjectId, hostname: roles.trusted }
		expect(plan.credentialRecipients).toEqual({
			database: recipient,
			dataRegistration: recipient,
			iam: [recipient, { role: 'proxy', projectId: binding.trustedProjectId, serviceId: binding.proxyServiceId }],
			generated: [],
		})
		expect(parseZeropsDescriptor(descriptor.contents).setups).toEqual([roles.trusted, roles.generated])
		expect(validateYaml('import', plan.trusted.yaml)).toEqual([])
		expect(validateYaml('import', plan.execution.yaml)).toEqual([])
		expect(validateYaml('zerops-yaml', descriptor.contents)).toEqual([])
	})
	for (
		const reference of ['${postgres_connectionString}', '${demopostgresr1_connectionString}', '${RUNTIME_iam_KEY}', '${source_RPC_KEY}', '${APP_TOKEN}']
	) {
		test(`generated descriptor refuses native service or private variable reference ${reference}`, async () => {
			const changed = await createZeropsArtifactSourceDescriptor(
				renderYaml({ zerops: [setups[0], { ...setups[1], run: { ...setups[1]?.run, start: `bun generated.ts ${reference}` } }] }),
			)
			expect(() => compileFabrikaManifest(config, 'preview', changed, binding)).toThrow()
		})
	}
	test('parsed YAML escapes cannot hide a cross-project reference', async () => {
		const contents = descriptor.contents.replace('bun generated.ts', '"bun generated.ts \\x24{postgres_connectionString}"')
		const changed = await createZeropsArtifactSourceDescriptor(contents)
		expect(() => compileFabrikaManifest(config, 'preview', changed, binding)).toThrow()
	})
	test('generated credentials, extra services, databases, public ingress and foreign ownership fail before compilation', () => {
		const generated = services[1]
		if (generated === undefined) throw new Error('missing generated fixture')
		for (
			const replacement of [
				{ ...generated, envSecrets: { TOKEN: 'secret' } },
				{ ...generated, enableSubdomainAccess: true },
				{ ...generated, type: 'postgresql:single@18' },
				{ ...generated, mount: [{ service: roles.postgres }] },
				{ ...generated, hostname: 'foreigngenerated' },
				{ ...generated, buildFromGit: 'https://example.com/repo' },
			]
		) {
			expect(() => assertZeropsRuntimeRoleServices([services[0], replacement, services[2]], roles, config.id)).toThrow()
		}
		expect(() =>
			parseFabrikaManifest({
				...manifest,
				target: {
					...manifest.target,
					importDocument: {
						...manifest.target.importDocument,
						services: [...manifest.target.importDocument.services, {
							hostname: 'foreign',
							type: 'alpine/bun@1.3',
							envIsolation: 'service',
							override: true,
						}],
					},
				},
			})
		).toThrow()
	})
	test('the generated setup cannot expose schema/admin ports, extra environment or broaden the DATA path', async () => {
		for (
			const run of [
				{ ...setups[1]?.run, ports: [{ port: 8080, httpSupport: true }, { port: 8081, httpSupport: true }] },
				{ ...setups[1]?.run, envVariables: { FABRIKA_IAM_KEY: 'secret' } },
				{ ...setups[1]?.run, envVariables: { FABRIKA_DATA_URL: `${roles.dataOrigin}/admin` } },
			]
		) {
			const changed = await createZeropsArtifactSourceDescriptor(renderYaml({ zerops: [setups[0], { ...setups[1], run }] }))
			expect(() => compileFabrikaManifest(config, 'preview', changed, binding)).toThrow()
		}
	})
})

function effectsFixture(overrides: Partial<ZeropsRuntimePlacementOptions> = {}) {
	const writes: { operation: string; recipient?: string; value?: string }[] = []
	const snapshots: JsonValue[] = []
	const ordered: string[] = []
	const resources = new Map<string, ZeropsService>([
		[binding.proxyServiceId, {
			id: binding.proxyServiceId,
			name: 'proxy',
			projectId: binding.trustedProjectId,
			status: 'ACTIVE',
			subdomainAccess: true,
		}],
		[binding.iamServiceId, { id: binding.iamServiceId, name: 'iam', projectId: binding.trustedProjectId, status: 'ACTIVE' }],
		[allocation.trustedServiceId, {
			id: allocation.trustedServiceId,
			name: roles.trusted,
			projectId: binding.trustedProjectId,
			status: 'ACTIVE',
			base: 'alpine/bun@1.3',
			activeAppVersionId: allocation.trustedEmptyVersionId,
			subdomainAccess: false,
		}],
		[allocation.postgresServiceId, {
			id: allocation.postgresServiceId,
			name: roles.postgres,
			projectId: binding.trustedProjectId,
			status: 'ACTIVE',
			base: 'postgresql:single@18',
			subdomainAccess: false,
		}],
		[allocation.generatedServiceId, {
			id: allocation.generatedServiceId,
			name: roles.generated,
			projectId: binding.executionProjectId,
			status: 'ACTIVE',
			base: 'alpine/bun@1.3',
			activeAppVersionId: allocation.bootstrapVersionId,
			subdomainAccess: true,
		}],
	])
	let unknownProbe = false, unknownActivation = false, unknownAdmission = false
	let executionDrift = false, overrideBinding: ZeropsRuntimePlacementBinding = binding
	let currentRole: 'trusted' | 'generated' = 'generated'
	const api: ZeropsRuntimePlacementOptions['api'] = {
		getProject: async ({ projectId }) => ({ id: projectId, name: projectId, status: 'ACTIVE' }),
		getService: async ({ serviceId }) => {
			const service = resources.get(serviceId)
			if (service === undefined) throw new Error('missing test service')
			return service
		},
		listProjectServices: async ({ projectId }) =>
			executionDrift && projectId === binding.executionProjectId
				? [{ id: 'foreign-db', name: 'postgres', projectId, base: 'postgresql:single@18' }]
				: [...resources.values()].filter((service) => service.projectId === projectId),
		listServiceEnv: async (
			{ serviceId },
		) => [{
			id: 'origin',
			key: 'zeropsSubdomain',
			content: serviceId === binding.proxyServiceId ? roles.dataOrigin : roles.generatedOrigin,
			type: 'SYSTEM',
		}],
		getProcess: async ({ processId }) => {
			ordered.push(`process:${processId}`)
			return { id: processId, status: 'FINISHED', ...(processId.startsWith('env-') ? { actionName: 'stack.updateUserData' } : {}) }
		},
		createServiceEnvProcess: async ({ serviceId, key, value }) => {
			writes.push({ operation: `env:${key}`, recipient: serviceId, value })
			return { id: `env-${key}`, actionName: 'stack.updateUserData', serviceStackId: serviceId }
		},
		createAppVersion: async ({ serviceId }) => {
			currentRole = serviceId === `${roles.trusted}-id` ? 'trusted' : 'generated'
			writes.push({ operation: `version:${currentRole}`, recipient: serviceId })
			return { id: `${currentRole}-version`, uploadUrl: 'https://private-upload.example.test/?signature=secret' }
		},
		buildAndDeployAppVersion: async ({ appVersionId, zeropsYamlSetup, zeropsYaml }) => {
			expect(validateYaml('zerops-yaml', zeropsYaml)).toEqual([])
			writes.push({ operation: `build:${zeropsYamlSetup}` })
			const serviceId = `${roles[currentRole]}-id`, service = resources.get(serviceId)
			if (service === undefined) throw new Error('missing candidate')
			resources.set(serviceId, { ...service, activeAppVersionId: appVersionId })
			return { id: `${appVersionId}-process`, appVersionId }
		},
		getAppVersion: async ({ appVersionId }) => ({
			id: appVersionId,
			serviceStackId: `${roles[currentRole]}-id`,
			projectId: currentRole === 'trusted' ? binding.trustedProjectId : binding.executionProjectId,
			status: 'ACTIVE',
		}),
		enableSubdomainAccess: async ({ serviceId }) => {
			writes.push({ operation: 'enable-generated', recipient: serviceId })
			const service = resources.get(serviceId)
			if (service === undefined) throw new Error('missing generated runtime')
			resources.set(serviceId, { ...service, subdomainAccess: true })
		},
	}
	async function upload(input: ZeropsRuntimeUploadInput & { readonly role: 'trusted' }): Promise<ZeropsTrustedRuntimeUploadReceipt>
	async function upload(input: ZeropsRuntimeUploadInput & { readonly role: 'generated' }): Promise<ZeropsRuntimeUploadReceipt>
	async function upload(input: ZeropsRuntimeUploadInput): Promise<ZeropsRuntimeUploadReceipt | ZeropsTrustedRuntimeUploadReceipt>
	async function upload(
		{ role, appVersionId, descriptorSha256, source }: ZeropsRuntimeUploadInput,
	): Promise<ZeropsRuntimeUploadReceipt | ZeropsTrustedRuntimeUploadReceipt> {
		writes.push({ operation: `upload:${role}` })
		const receipt = { appVersionId, sourceIdentity: source.sourceIdentity, descriptorSha256 }
		if (role === 'generated') return receipt
		const bytes = new TextEncoder().encode(JSON.stringify(receipt))
		const compressed = await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer()
		const manifestDigest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
		const uploadDigest = new Uint8Array(await crypto.subtle.digest('SHA-256', compressed))
		return {
			...receipt,
			installationManifestSha256: Array.from(manifestDigest, byte => byte.toString(16).padStart(2, '0')).join(''),
			trustedUploadSha256: Array.from(uploadDigest, byte => byte.toString(16).padStart(2, '0')).join(''),
		}
	}
	const options: ZeropsRuntimePlacementOptions = {
		api,
		resolveBinding: async () => overrideBinding,
		admission: {
			claim: async () => ({ attemptId: 'attempt1', state: unknownAdmission ? 'unknown' : 'fresh' }),
			beforeMutation: async (_id, operation) => {
				ordered.push(`fence:${operation}`)
			},
			finish: async () => {
				ordered.push('finish')
			},
		},
		trustedEnvironment: async () => ({
			contract: zeropsTrustedEnvironmentContract('full', []),
			credentials: {
				FABRIKA_DATABASE_URL: '${demopostgresr1_connectionTlsString}/${demopostgresr1_dbName}?sslmode=require',
				FABRIKA_CURSOR_KEY: 'private-cursor-key',
				FABRIKA_DATA_IAM_KEY: 'private-data-key',
				FABRIKA_IAM_RPC_KEY: 'private-iam-key',
				FABRIKA_CANDIDATE_PROBE_KEY: 'private-candidate-probe-key-32-bytes-minimum',
				FABRIKA_DATA_INSPECTION_KEY: 'private-inspection-reader-key-32-bytes-minimum',
				FABRIKA_PROBE_SOURCE_KEY: 'private-probe-source-key-32-bytes-minimum',
			},
		}),
		installData: async ({ state }) => {
			writes.push({ operation: 'install-fresh-data', recipient: `${roles.postgres}-id` })
			return { state: 'installed', revisionId: roles.revisionId, postgresServiceId: state.postgresServiceId }
		},
		upload,
		probe: async ({ state }) => {
			ordered.push('probe')
			return {
				state: unknownProbe ? 'unknown' : 'healthy',
				revisionId: roles.revisionId,
				trustedVersionId: state.trustedVersionId,
				generatedVersionId: state.generatedVersionId,
				dataInvocationOnly: true,
				dataRequiresCapability: true,
				generatedForwardsUserAuthority: false,
			}
		},
		activate: async () => {
			writes.push({ operation: 'activate-route', recipient: binding.proxyServiceId })
			return unknownActivation ? 'unknown' : 'activated'
		},
		sleep: async () => {},
		...overrides,
	}
	const provider = createZeropsProvider(
		() => {
			throw new Error('legacy collaborator must not run')
		},
		undefined,
		createZeropsRuntimePlacementFactory(options),
	)
	const run: RuntimeProviderRun = {
		appId: 'demo',
		env: 'preview',
		cwd: '.',
		secrets: { APP_TOKEN: 'app-secret' },
		vars: { APP_COLOR: 'blue' },
		managedEnvironment: { APP_POLICY: 'policy' },
		dryRun: false,
		signal: new AbortController().signal,
		events: {
			log: () => {},
			externalId: async (_id, state) => {
				if (state !== undefined) snapshots.push(state)
			},
			checkpoint: async (state) => {
				snapshots.push(state)
			},
		},
		target: provider.encodeTarget(target),
		artifact: provider.encodeArtifact(manifest),
	}
	return {
		options,
		provider,
		run,
		writes,
		snapshots,
		ordered,
		resources,
		unknownProbe: () => {
			unknownProbe = true
		},
		unknownActivation: () => {
			unknownActivation = true
		},
		alreadyExists: () => {
			const current = resources.get(allocation.generatedServiceId)
			if (current === undefined) throw new Error('missing candidate')
			resources.set(current.id, { ...current, activeAppVersionId: 'unrecorded-healthy-version' })
		},
		unknownAdmission: () => {
			unknownAdmission = true
		},
		executionDrift: () => {
			executionDrift = true
		},
		binding: (value: ZeropsRuntimePlacementBinding) => {
			overrideBinding = value
		},
		priorOwnership: (serviceId: string, hostname: string) => {
			const receipt = { ...allocation, request: { ...allocation.request, executionServices: [{ serviceId, hostname, dataOrigin: roles.dataOrigin }] } }
			const updatedRoles = zeropsRuntimeRolesFromAllocation(receipt)
			overrideBinding = finalizeZeropsRuntimePlacement(receipt, binding)
			return {
				...run,
				target: provider.encodeTarget({ ...target, runtimeRoles: updatedRoles }),
				artifact: provider.encodeArtifact({ ...manifest, target: { ...manifest.target, runtimeRoles: updatedRoles } }),
			}
		},
	}
}

describe('private two-project effect placement through the generic provider lifecycle', () => {
	test('consumes allocated candidates without imports, installs fresh data, sends credentials only to trusted, and activates after probes', async () => {
		const f = effectsFixture(), session = await f.provider.runtime.open(f.run)
		for (const step of session.plan.steps) await session.execute(step.id)
		expect(f.writes.filter((call) => call.operation.startsWith('import:'))).toEqual([])
		expect(f.writes.filter((call) => call.operation.startsWith('env:')).every((call) => call.recipient === `${roles.trusted}-id`)).toBe(true)
		expect(f.writes.findIndex((call) => call.operation === 'install-fresh-data')).toBeLessThan(
			f.writes.findIndex((call) => call.operation === 'version:generated'),
		)
		expect(f.writes.filter((call) => call.operation.startsWith('build:')).map((call) => call.operation)).toEqual([
			`build:${roles.generated}`,
			`build:${roles.trusted}`,
		])
		expect(f.writes.at(-1)?.operation).toBe('activate-route')
		expect(f.ordered.indexOf('probe')).toBeLessThan(f.ordered.indexOf('fence:activate-stable-proxy-route'))
		expect(f.ordered.at(-1)).toBe('finish')
		const persisted = JSON.stringify(f.snapshots)
		for (const secret of ['private-data-key', 'private-iam-key', 'private-operator-pat', 'app-secret', 'signature=secret']) {
			expect(persisted).not.toContain(secret)
		}
		expect(persisted).toContain('execution-project')
		expect(persisted).toContain('generated-version')
	})
	test('unknown candidate health prevents activation and every subsequent mutation; prior route is retained', async () => {
		const f = effectsFixture()
		f.unknownProbe()
		const session = await f.provider.runtime.open(f.run)
		for (const step of session.plan.steps.slice(0, 5)) await session.execute(step.id)
		const count = f.writes.length
		await expect(session.execute('probe-candidates')).rejects.toThrow('retained for reconciliation')
		await expect(session.execute('activate-route')).rejects.toThrow('fresh ordered attempt')
		expect(f.writes).toHaveLength(count)
		expect(f.writes.some((call) => call.operation === 'activate-route')).toBe(false)
		expect(f.resources.get(binding.proxyServiceId)?.status).toBe('ACTIVE')
	})
	test('unknown activation is not completed or repeated', async () => {
		const f = effectsFixture()
		f.unknownActivation()
		const session = await f.provider.runtime.open(f.run)
		for (const step of session.plan.steps.slice(0, 6)) await session.execute(step.id)
		await expect(session.execute('activate-route')).rejects.toThrow('retained for reconciliation')
		await expect(session.execute('activate-route')).rejects.toThrow('fresh ordered attempt')
		expect(f.writes.filter((call) => call.operation === 'activate-route')).toHaveLength(1)
		expect(f.ordered).not.toContain('finish')
	})
	test('historical unknown ownership is refused before native API effects', async () => {
		const f = effectsFixture()
		f.unknownAdmission()
		await expect(f.provider.runtime.open(f.run)).rejects.toThrow('outcome unknown')
		expect(f.writes).toEqual([])
	})
	test('existing healthy candidates and execution-project data services forbid first-bring-up imports', async () => {
		for (const fault of ['existing', 'execution-drift']) {
			const f = effectsFixture()
			if (fault === 'existing') f.alreadyExists()
			else f.executionDrift()
			const session = await f.provider.runtime.open(f.run)
			await expect(session.execute('verify-placement')).rejects.toThrow()
			expect(f.writes).toEqual([])
		}
	})
	test('a new revision preserves a configured healthy prior generated service with a resolved native version', async () => {
		const f = effectsFixture()
		f.resources.set('prior-generated', {
			id: 'prior-generated',
			name: 'demogeneratedr0',
			projectId: binding.executionProjectId,
			base: 'alpine/bun@1.3.9',
			status: 'ACTIVE',
			activeAppVersionId: 'prior-healthy-version',
			subdomainAccess: true,
		})
		const run = f.priorOwnership('prior-generated', 'demogeneratedr0')
		const session = await f.provider.runtime.open(run)
		for (const step of session.plan.steps) await session.execute(step.id)
		expect(f.resources.get('prior-generated')?.activeAppVersionId).toBe('prior-healthy-version')
		expect(f.writes.some((call) => call.recipient === 'prior-generated')).toBe(false)
		expect(f.writes.filter((call) => call.operation.startsWith('import:')).every((call) => !call.value?.includes('demogeneratedr0'))).toBe(true)
	})
	test('matching prior hostnames with a different service identity are refused before imports', async () => {
		const f = effectsFixture()
		f.resources.set('replacement-generated', {
			id: 'replacement-generated',
			name: 'demogeneratedr0',
			projectId: binding.executionProjectId,
			base: 'alpine/bun@1.3.9',
			status: 'ACTIVE',
		})
		const run = f.priorOwnership('prior-generated', 'demogeneratedr0')
		const session = await f.provider.runtime.open(run)
		await expect(session.execute('verify-placement')).rejects.toThrow('retained for reconciliation')
		expect(f.writes).toEqual([])
	})
	test('operator-binding source/app/env/project spoofing is refused before candidate mutations', async () => {
		for (
			const invalid of [
				{ ...binding, repository: { ...binding.repository, name: 'other' } },
				{ ...binding, commitSha: 'b'.repeat(40) },
				{ ...binding, appId: 'other' },
				{ ...binding, env: 'prod' },
				{ ...binding, executionProjectId: binding.trustedProjectId },
			]
		) {
			const f = effectsFixture()
			f.binding(invalid)
			await expect(f.provider.runtime.open(f.run)).rejects.toThrow()
			expect(f.writes).toEqual([])
		}
	})
	test('missing roles, placement or kernel collaborator fails before the legacy provider factory', async () => {
		let legacyCalls = 0
		const provider = createZeropsProvider(() => {
			legacyCalls++
			throw new Error('legacy')
		})
		const f = effectsFixture()
		await expect(provider.runtime.open(f.run)).rejects.toThrow('private execution collaborator')
		const { runtimeRoles: _roles, ...legacyTarget } = target
		await expect(f.provider.runtime.open({ ...f.run, target: { provider: 'zerops', version: 2, payload: zeropsTargetCodec.encode(legacyTarget) } }))
			.rejects.toThrow('matching resolved placement')
		expect(legacyCalls).toBe(0)
	})
	test('dry-run validates the plan without API mutations, credential reads or durable admission', async () => {
		const f = effectsFixture(), session = await f.provider.runtime.open({ ...f.run, dryRun: true })
		for (const step of session.plan.steps) await session.execute(step.id)
		expect(f.writes).toEqual([])
		expect(f.ordered).toEqual([])
		expect(f.snapshots).toEqual([])
	})
	test('caller variables cannot override private DATA or IAM registration credentials', async () => {
		const f = effectsFixture()
		let claims = 0
		const provider = createZeropsProvider(
			undefined,
			undefined,
			createZeropsRuntimePlacementFactory({
				...f.options,
				admission: {
					...f.options.admission,
					claim: async (...input) => {
						claims++
						return f.options.admission.claim(...input)
					},
				},
			}),
		)
		for (
			const key of [
				'FABRIKA_IAM_RPC_KEY',
				'FABRIKA_DATA_IAM_KEY',
				'FABRIKA_CANDIDATE_PROBE_KEY',
				'FABRIKA_DATA_INSPECTION_KEY',
				'FABRIKA_DATA_INSPECTION_ID',
				'FABRIKA_PROBE_SOURCE_KEY',
				'FABRIKA_INTEGRATION_MAIL_KEY',
				'DATABASE_URL',
				'FABRIKA_DATA_REGISTRATION_KEY',
				'FABRIKA_IAM_ISSUER',
				'FABRIKA_IAM_KEY',
			]
		) {
			for (const field of ['managedEnvironment', 'vars', 'secrets'] satisfies readonly ('managedEnvironment' | 'vars' | 'secrets')[]) {
				await expect(provider.runtime.open({ ...f.run, [field]: { [key]: 'model-key' } })).rejects.toThrow('private trusted binding')
			}
		}
		expect(claims).toBe(0)
		expect(f.writes).toEqual([])
		expect(f.snapshots).toEqual([])
	})
	test('canonical version two full integration contract writes only exact declared credentials to trusted', async () => {
		const f = effectsFixture()
		const environment = await f.options.trustedEnvironment(planZeropsRuntimePlacement(manifest, binding))
		const contract = zeropsTrustedEnvironmentContract('full', ['FABRIKA_INTEGRATION_MAIL_KEY'])
		const credentials: ZeropsTrustedEnvironment['credentials'] = { ...environment.credentials, FABRIKA_INTEGRATION_MAIL_KEY: 'private-mail-key' }
		const provider = createZeropsProvider(
			undefined,
			undefined,
			createZeropsRuntimePlacementFactory({ ...f.options, trustedEnvironment: async () => ({ contract, credentials }) }),
		)
		const session = await provider.runtime.open(f.run)
		for (const step of session.plan.steps.slice(0, 3)) await session.execute(step.id)
		for (const name of contract.requiredSecrets) {
			expect(f.writes).toContainEqual({ operation: `env:${name}`, recipient: `${roles.trusted}-id`, value: credentials[name] })
		}
		expect(JSON.stringify(f.snapshots)).not.toContain('private-mail-key')
	})
	test('invalid or colliding checked credentials fail before admission, environment writes or versions', async () => {
		const f = effectsFixture()
		const environment = await f.options.trustedEnvironment(planZeropsRuntimePlacement(manifest, binding))
		const { FABRIKA_CANDIDATE_PROBE_KEY: _probe, ...withoutProbe } = environment.credentials
		const { FABRIKA_DATA_INSPECTION_KEY: _inspection, FABRIKA_PROBE_SOURCE_KEY: _source, ...historical } = environment.credentials
		const { FABRIKA_CANDIDATE_PROBE_KEY: _historicalProbe, ...bootstrap } = historical
		let claims = 0
		for (
			const invalid of [
				{
					contract: parseZeropsTrustedEnvironmentContract({ formatVersion: 1, mode: 'full', requiredSecrets: Object.keys(historical) }),
					credentials: historical,
				},
				{ contract: zeropsTrustedEnvironmentContract('bootstrap', []), credentials: bootstrap },
				{ ...environment, credentials: withoutProbe },
				{ ...environment, credentials: { ...environment.credentials, FABRIKA_IAM_KEY: 'obsolete-key' } },
				{ ...environment, credentials: { ...environment.credentials, FABRIKA_DATA_IAM_KEY: '' } },
				{ ...environment, credentials: { ...environment.credentials, FABRIKA_CANDIDATE_PROBE_KEY: 'short' } },
				{ ...environment, contract: { ...environment.contract, requiredSecrets: [...environment.contract.requiredSecrets, 'FABRIKA_DATA_IAM_KEY'] } },
			]
		) {
			const provider = createZeropsProvider(
				undefined,
				undefined,
				createZeropsRuntimePlacementFactory({
					...f.options,
					trustedEnvironment: async () => invalid,
					admission: {
						...f.options.admission,
						claim: async () => {
							claims++
							return { attemptId: 'must-not-admit', state: 'fresh' }
						},
					},
				}),
			)
			await expect(provider.runtime.open(f.run)).rejects.toThrow('private trusted runtime environment')
		}
		expect(claims).toBe(0)
		expect(f.writes).toEqual([])
		expect(f.snapshots).toEqual([])
	})
	test('unknown SQL installation stops before any version reservation', async () => {
		const f = effectsFixture({
			installData: async ({ state }) => ({ state: 'unknown', revisionId: roles.revisionId, postgresServiceId: state.postgresServiceId }),
		})
		const session = await f.provider.runtime.open(f.run)
		await session.execute('verify-placement')
		await session.execute('provision-candidates')
		await expect(session.execute('install-data')).rejects.toThrow('retained for reconciliation')
		await expect(session.execute('deploy-generated')).rejects.toThrow('fresh ordered attempt')
		expect(f.writes.some((call) => call.operation.startsWith('version:'))).toBe(false)
	})
	test('trusted upload receives the checkpointed concrete assignment and both receipt digests before its build', async () => {
		const f = effectsFixture()
		let trustedUploads = 0
		async function upload(input: ZeropsRuntimeUploadInput & { readonly role: 'trusted' }): Promise<ZeropsTrustedRuntimeUploadReceipt>
		async function upload(input: ZeropsRuntimeUploadInput & { readonly role: 'generated' }): Promise<ZeropsRuntimeUploadReceipt>
		async function upload(input: ZeropsRuntimeUploadInput): Promise<ZeropsRuntimeUploadReceipt | ZeropsTrustedRuntimeUploadReceipt>
		async function upload(input: ZeropsRuntimeUploadInput): Promise<ZeropsRuntimeUploadReceipt | ZeropsTrustedRuntimeUploadReceipt> {
			if (input.role === 'generated') return f.options.upload({ ...input, role: 'generated' })
			trustedUploads++
			expect(f.snapshots.some(snapshot => {
				const serialized = JSON.stringify(snapshot)
				return serialized.includes('candidate-version-created') && serialized.includes(input.state.trustedVersionId)
					&& serialized.includes(input.state.generatedVersionId)
			})).toBe(true)
			expect(JSON.stringify(f.snapshots.at(-1))).toContain('unknown:upload:trusted')
			expect(JSON.stringify(f.snapshots.at(-1))).toContain(input.state.trustedVersionId)
			expect(JSON.stringify(f.snapshots.at(-1))).toContain(input.state.generatedVersionId)
			expect(input.appVersionId).toBe(input.state.trustedVersionId)
			expect(input.state.generatedVersionId).not.toBe('')
			expect(input.state.trustedVersionId).not.toBe(allocation.bootstrapVersionId)
			return f.options.upload({ ...input, role: 'trusted' })
		}
		const provider = createZeropsProvider(undefined, undefined, createZeropsRuntimePlacementFactory({ ...f.options, upload }))
		const session = await provider.runtime.open(f.run)
		for (const step of session.plan.steps) await session.execute(step.id)
		expect(trustedUploads).toBe(1)
		expect(f.writes.at(-1)?.operation).toBe('activate-route')
	})
	for (const fault of ['missing-manifest', 'bad-upload', 'generated-identity']) {
		test(`role-bound ${fault} upload receipt stops before that build and never repeats an uncertain upload`, async () => {
			const f = effectsFixture()
			async function upload(input: ZeropsRuntimeUploadInput & { readonly role: 'trusted' }): Promise<ZeropsTrustedRuntimeUploadReceipt>
			async function upload(input: ZeropsRuntimeUploadInput & { readonly role: 'generated' }): Promise<ZeropsRuntimeUploadReceipt>
			async function upload(input: ZeropsRuntimeUploadInput): Promise<ZeropsRuntimeUploadReceipt | ZeropsTrustedRuntimeUploadReceipt>
			async function upload(input: ZeropsRuntimeUploadInput): Promise<ZeropsRuntimeUploadReceipt | ZeropsTrustedRuntimeUploadReceipt> {
				if (input.role === 'generated') {
					const receipt = await f.options.upload({ ...input, role: 'generated' })
					return fault === 'generated-identity' ? { ...receipt, installationManifestSha256: 'f'.repeat(64) } : receipt
				}
				const receipt = { ...await f.options.upload({ ...input, role: 'trusted' }) }
				if (fault === 'missing-manifest') Reflect.deleteProperty(receipt, 'installationManifestSha256')
				if (fault === 'bad-upload') receipt.trustedUploadSha256 = 'not-an-upload-digest'
				return receipt
			}
			const provider = createZeropsProvider(undefined, undefined, createZeropsRuntimePlacementFactory({ ...f.options, upload }))
			const session = await provider.runtime.open(f.run)
			for (const step of ['verify-placement', 'provision-candidates', 'install-data']) await session.execute(step)
			const role = fault === 'generated-identity' ? 'generated' : 'trusted'
			if (role === 'trusted') await session.execute('deploy-generated')
			await expect(session.execute(`deploy-${role}`)).rejects.toThrow('retained for reconciliation')
			await expect(session.execute(`deploy-${role}`)).rejects.toThrow('fresh ordered attempt')
			expect(f.writes.filter(call => call.operation === `upload:${role}`)).toHaveLength(1)
			expect(f.writes.some(call => call.operation === `build:${roles[role]}`)).toBe(false)
			expect(f.writes.some(call => call.operation === 'activate-route')).toBe(false)
			expect(JSON.stringify(f.snapshots)).toContain(`unknown:upload:${role}`)
		})
	}
	test('unknown candidate upload stops before build, activation, or cleanup', async () => {
		const f = effectsFixture({
			upload: async () => {
				throw new Error('credential-bearing private upload failure')
			},
		})
		const session = await f.provider.runtime.open(f.run)
		for (const step of session.plan.steps.slice(0, 3)) await session.execute(step.id)
		await expect(session.execute('deploy-generated')).rejects.toThrow('retained for reconciliation')
		const count = f.writes.length
		await expect(session.execute('deploy-generated')).rejects.toThrow('fresh ordered attempt')
		expect(f.writes).toHaveLength(count)
		expect(f.writes.some((call) => call.operation.startsWith('build:'))).toBe(false)
		expect(JSON.stringify(f.snapshots)).toContain('unknown:upload:generated')
	})
	test('failed persistence of an unknown marker prevents the native mutation', async () => {
		const f = effectsFixture()
		const session = await f.provider.runtime.open({
			...f.run,
			events: {
				...f.run.events,
				externalId: async (id, state) => {
					if (JSON.stringify(state)?.includes('unknown:trusted-env:')) throw new Error('durable marker unavailable')
					await f.run.events.externalId(id, state)
				},
			},
		})
		await session.execute('verify-placement')
		await session.execute('provision-candidates')
		await expect(session.execute('install-data')).rejects.toThrow('retained for reconciliation')
		await expect(session.execute('install-data')).rejects.toThrow('fresh ordered attempt')
		expect(f.writes).toEqual([])
	})
	test('transport origin drift and inactive public routing cannot reach activation', async () => {
		for (const fault of ['origin', 'inactive']) {
			const f = effectsFixture()
			const generated = f.resources.get(allocation.generatedServiceId)
			if (generated === undefined) throw new Error('missing generated')
			f.resources.set(generated.id, { ...generated, subdomainAccess: true })
			const provider = createZeropsProvider(
				undefined,
				undefined,
				createZeropsRuntimePlacementFactory({
					...f.options,
					api: {
						...f.options.api,
						listServiceEnv: async ({ serviceId, signal }) =>
							serviceId === binding.proxyServiceId && fault === 'origin'
								? [{ id: 'foreign-origin', key: 'zeropsSubdomain', content: roles.generatedOrigin, type: 'SYSTEM' }]
								: f.options.api.listServiceEnv({ serviceId, signal }),
					},
				}),
			)
			const session = await provider.runtime.open(f.run)
			if (fault === 'origin') {
				await expect(session.execute('verify-placement')).rejects.toThrow('retained for reconciliation')
				expect(f.writes).toEqual([])
				continue
			}
			for (const step of session.plan.steps.slice(0, 5)) await session.execute(step.id)
			if (fault === 'inactive') {
				const proxy = f.resources.get(binding.proxyServiceId)
				if (proxy === undefined) throw new Error('missing proxy')
				f.resources.set(binding.proxyServiceId, { ...proxy, subdomainAccess: false })
			}
			await expect(session.execute('probe-candidates')).rejects.toThrow('retained for reconciliation')
			await expect(session.execute('activate-route')).rejects.toThrow('fresh ordered attempt')
			expect(f.writes.some((call) => call.operation === 'activate-route')).toBe(false)
			expect(JSON.stringify(f.snapshots.at(-1))).toContain('unknown:capability-probe')
		}
	})
	test('an unhealthy or permissive capability result cannot activate a route', async () => {
		for (const policy of ['unhealthy', 'open-data', 'admin-data', 'forwarded-user']) {
			const f = effectsFixture({
				probe: async ({ state }) => ({
					state: policy === 'unhealthy' ? 'unhealthy' : 'healthy',
					revisionId: roles.revisionId,
					trustedVersionId: state.trustedVersionId,
					generatedVersionId: state.generatedVersionId,
					dataInvocationOnly: policy !== 'admin-data',
					dataRequiresCapability: policy !== 'open-data',
					generatedForwardsUserAuthority: policy === 'forwarded-user',
				}),
			})
			const session = await f.provider.runtime.open(f.run)
			for (const step of session.plan.steps.slice(0, 5)) await session.execute(step.id)
			await expect(session.execute('probe-candidates')).rejects.toThrow('retained for reconciliation')
			expect(f.writes.some((call) => call.operation === 'activate-route')).toBe(false)
		}
	})
	test('generated build receives only its native setup and no trusted descriptor', async () => {
		const f = effectsFixture()
		const provider = createZeropsProvider(
			undefined,
			undefined,
			createZeropsRuntimePlacementFactory({
				...f.options,
				api: {
					...f.options.api,
					buildAndDeployAppVersion: async (input) => {
						if (input.zeropsYamlSetup === roles.generated) {
							expect(parseZeropsDescriptor(input.zeropsYaml).setups).toEqual([roles.generated])
							expect(input.zeropsYaml).not.toContain(roles.trusted)
						}
						return f.options.api.buildAndDeployAppVersion(input)
					},
				},
			}),
		)
		const session = await provider.runtime.open(f.run)
		for (const step of session.plan.steps) await session.execute(step.id)
	})
	test('a healthy six-minute native build uses the build budget, logs progress and retains caller cancellation', async () => {
		const f = effectsFixture()
		let elapsed = 0, buildPolls = 0
		const logs: string[] = []
		const provider = createZeropsProvider(
			undefined,
			undefined,
			createZeropsRuntimePlacementFactory({
				...f.options,
				sleep: async (ms, signal) => {
					expect(signal).toBe(f.run.signal)
					elapsed += ms
				},
				api: {
					...f.options.api,
					getProcess: async (input) => {
						expect(input.signal).toBe(f.run.signal)
						if (input.processId === 'generated-version-process') {
							buildPolls++
							return {
								id: input.processId,
								appVersionId: 'generated-version',
								serviceStackId: `${roles.generated}-id`,
								status: elapsed < 360_000 ? 'RUNNING' : 'FINISHED',
							}
						}
						return f.options.api.getProcess(input)
					},
				},
			}),
		)
		const session = await provider.runtime.open({
			...f.run,
			events: {
				...f.run.events,
				log: (line) => {
					logs.push(line)
				},
			},
		})
		for (const step of session.plan.steps) await session.execute(step.id)
		expect(elapsed).toBe(360_000)
		expect(buildPolls).toBe(121)
		expect(logs).toContain('Zerops generated candidate build: RUNNING')
		expect(logs).toContain('Zerops generated candidate build: FINISHED')
		expect(f.writes.at(-1)?.operation).toBe('activate-route')
	})
	test('cancellation during a pending native build retains resources and forbids later steps', async () => {
		const f = effectsFixture(), controller = new AbortController()
		const provider = createZeropsProvider(
			undefined,
			undefined,
			createZeropsRuntimePlacementFactory({
				...f.options,
				sleep: async () => {
					controller.abort()
				},
				api: {
					...f.options.api,
					getProcess: async (input) =>
						input.processId === 'generated-version-process'
							? { id: input.processId, status: 'RUNNING' }
							: f.options.api.getProcess(input),
				},
			}),
		)
		const session = await provider.runtime.open({ ...f.run, signal: controller.signal })
		for (const step of session.plan.steps.slice(0, 3)) await session.execute(step.id)
		await expect(session.execute('deploy-generated')).rejects.toThrow('retained for reconciliation')
		await expect(session.execute('deploy-trusted')).rejects.toThrow('fresh ordered attempt')
		expect(f.writes.some((call) => call.operation === 'activate-route')).toBe(false)
	})
	test('credential process identity and action are durable before the first poll; uncertain proof stops deployment', async () => {
		for (const fault of ['none', 'missing', 'mismatch', 'poll-lost', 'persistence-lost']) {
			const f = effectsFixture()
			let polls = 0
			const native = createZeropsApi({
				token: 'private-pat',
				fetchImpl: async (_url, init) => {
					if (init?.method === 'POST') {
						return Response.json(
							fault === 'missing' ? {} : {
								id: 'user-data-process',
								actionName: 'stack.updateUserData',
								serviceStackId: `${roles.trusted}-id`,
								status: 'PENDING',
							},
						)
					}
					polls++
					const durable = JSON.stringify(f.snapshots.at(-1))
					expect(durable).toContain('unknown:trusted-env-process')
					expect(durable).toContain('stack.updateUserData')
					expect(durable).toContain('user-data-process')
					if (fault === 'poll-lost') throw new Error('private-pat-lost-response')
					return Response.json({
						id: fault === 'mismatch' ? 'other-process' : 'user-data-process',
						actionName: 'stack.updateUserData',
						serviceStackId: `${roles.trusted}-id`,
						status: 'FINISHED',
					})
				},
			})
			const provider = createZeropsProvider(
				undefined,
				undefined,
				createZeropsRuntimePlacementFactory({
					...f.options,
					api: {
						...f.options.api,
						createServiceEnvProcess: native.createServiceEnvProcess,
						getProcess: (input) => input.processId === 'user-data-process' ? native.getProcess(input) : f.options.api.getProcess(input),
					},
				}),
			)
			const session = await provider.runtime.open({
				...f.run,
				events: {
					...f.run.events,
					externalId: async (id, state) => {
						if (fault === 'persistence-lost' && JSON.stringify(state).includes('unknown:trusted-env-process')) throw new Error('storage lost')
						await f.run.events.externalId(id, state)
					},
				},
			})
			await session.execute('verify-placement')
			await session.execute('provision-candidates')
			if (fault === 'none') {
				await session.execute('install-data')
				expect(polls).toBe(10)
			} else {
				await expect(session.execute('install-data')).rejects.toThrow('retained for reconciliation')
				await expect(session.execute('install-data')).rejects.toThrow('fresh ordered attempt')
				expect(polls).toBe(fault === 'missing' || fault === 'persistence-lost' ? 0 : 1)
				expect(f.writes.some((call) => call.operation === 'install-fresh-data')).toBe(false)
			}
		}
	})
	test('known HTTP port lag retries only fenced zero-effect 400 rejections; ambiguous writes are never repeated', async () => {
		for (const fault of ['lag', 'forever', 'unknown', 'wrong-status']) {
			const f = effectsFixture()
			let publications = 0
			const provider = createZeropsProvider(
				undefined,
				undefined,
				createZeropsRuntimePlacementFactory({
					...f.options,
					api: {
						...f.options.api,
						buildAndDeployAppVersion: async (input) => {
							const result = await f.options.api.buildAndDeployAppVersion(input)
							if (input.zeropsYamlSetup === roles.generated) {
								const service = f.resources.get(allocation.generatedServiceId)
								if (service === undefined) throw new Error('missing generated')
								f.resources.set(service.id, { ...service, subdomainAccess: false })
							}
							return result
						},
						enableSubdomainAccess: async (input) => {
							publications++
							if (fault === 'unknown') throw new Error('lost response')
							if (fault === 'wrong-status') throw new ZeropsApiError('private server error', 500, ZEROPS_SERVICE_NOT_HTTP)
							if (fault === 'forever' || publications <= 2) throw new ZeropsApiError('not http', 400, ZEROPS_SERVICE_NOT_HTTP)
							await f.options.api.enableSubdomainAccess(input)
						},
					},
				}),
			)
			const session = await provider.runtime.open(f.run)
			for (const step of session.plan.steps.slice(0, 3)) await session.execute(step.id)
			if (fault === 'lag') {
				await session.execute('deploy-generated')
				expect(publications).toBe(3)
				expect(f.resources.get(`${roles.generated}-id`)?.subdomainAccess).toBe(true)
			} else {
				await expect(session.execute('deploy-generated')).rejects.toThrow('retained for reconciliation')
				await expect(session.execute('deploy-generated')).rejects.toThrow('fresh ordered attempt')
				expect(publications).toBe(fault === 'forever' ? 10 : 1)
				expect(f.writes.some((call) => call.operation === 'activate-route')).toBe(false)
			}
			expect(f.ordered.filter((operation) => operation === 'fence:publish-generated-endpoint')).toHaveLength(publications)
		}
	})
})

test('Control role deployments delegate to the injected engine without legacy beforeDeploy or environment writes', async () => {
	const f = effectsFixture()
	let legacyEffects = 0, delegated = 0
	const options = {
		accessToken: 'private-operator-pat',
		source: {
			resolve: async () => {
				throw new Error('unused')
			},
			upload: async () => {
				throw new Error('unused')
			},
			cancel: async () => {},
		},
		beforeDeploy: async () => {
			legacyEffects++
		},
		execute: async (
			provider: Parameters<Parameters<typeof createZeropsControlProvider>[0]['execute']>[0],
			run: RuntimeProviderRun,
		): Promise<ProviderTerminalOutcome> => {
			delegated++
			const session = await provider.open(run)
			for (const step of session.plan.steps) await session.execute(step.id)
			return { state: 'succeeded' }
		},
		runtimePlacement: { open: createZeropsRuntimePlacementFactory(f.options) },
	}
	const control = createZeropsControlProvider(options)
	const input: ProviderDeployInput = {
		runId: 'run1',
		app: { id: 'demo', source: { repoUrl: 'https://github.com/example/demo', ref: binding.commitSha } },
		environment: {
			appId: 'demo',
			env: 'preview',
			target: { provider: 'zerops', version: 2, payload: zeropsStoredTargetCodec.encode({ serviceId: binding.proxyServiceId, runtimeRoles: roles }) },
			artifact: f.run.artifact,
			namespace: {
				id: 'namespace1',
				env: 'preview',
				target: {
					provider: 'zerops',
					version: 1,
					payload: {
						projectId: binding.trustedProjectId,
						proxyServiceId: binding.proxyServiceId,
						ready: true,
						proxyBuildFromGit: 'https://github.com/example/platform',
					},
				},
			},
		},
		secrets: f.run.secrets,
		vars: f.run.vars,
		managedEnvironment: f.run.managedEnvironment,
		dryRun: false,
		signal: f.run.signal,
		events: f.run.events,
	}
	expect((await control.deploy(input)).state).toBe('succeeded')
	expect(delegated).toBe(1)
	expect(legacyEffects).toBe(0)
	const without = createZeropsControlProvider({ ...options, runtimePlacement: undefined })
	await expect(without.deploy(input)).rejects.toThrow('private placement lifecycle')
	expect(delegated).toBe(1)
	expect(legacyEffects).toBe(0)
	const recovery = {
		runId: input.runId,
		externalId: 'attempt1',
		environment: input.environment,
		providerState: { kind: 'two-project-runtime' },
		signal: input.signal,
	}
	if (control.cancel === undefined || control.reconcile === undefined) throw new Error('missing recovery ports')
	await expect(control.cancel(recovery)).rejects.toThrow('durable reconciliation')
	await expect(control.reconcile({ ...recovery, checkpoint: async () => {} })).rejects.toThrow('reconciliation is unavailable')
	if (control.secrets === undefined) throw new Error('missing secret port')
	await expect(control.secrets.put({ environment: input.environment, name: 'APP_TOKEN', value: 'app-secret' })).rejects.toThrow(
		'trusted credential recipient',
	)
	await expect(control.secrets.delete({ environment: input.environment, name: 'APP_TOKEN' })).rejects.toThrow('trusted credential recipient')
	const { runtimeRoles: _roles, ...strippedTarget } = target
	const { runtimeRoles: _artifactRoles, ...strippedArtifactTarget } = manifest.target
	const stripped = {
		...input.environment,
		target: { provider: 'zerops', version: 2, payload: { serviceId: strippedTarget.serviceId } },
		artifact: f.provider.encodeArtifact({ ...manifest, target: strippedArtifactTarget }),
	}
	await expect(control.cancel({ ...recovery, environment: stripped })).rejects.toThrow('matching role metadata')
	await expect(control.reconcile({ ...recovery, environment: stripped, checkpoint: async () => {} })).rejects.toThrow('matching role metadata')
	expect(delegated).toBe(1)
	expect(legacyEffects).toBe(0)
})
