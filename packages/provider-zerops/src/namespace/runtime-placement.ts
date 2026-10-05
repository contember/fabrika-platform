import type { JsonValue, ProviderDeploySession, TypedProviderRun } from '@fabrika/provider-contract'
import { waitForProcess } from '../api'
import type { ZeropsApi, ZeropsServiceEnvProcessApi, ZeropsServiceEnvWriteProcess } from '../api'
import type { Sleeper } from '../collaborators'
import { defaultSleep } from '../collaborators'
import { renderYaml } from '../compile'
import { parseZeropsDescriptor } from '../descriptor'
import type { FabrikaManifest } from '../manifest'
import { verifyZeropsArtifactSourceDescriptor } from '../manifest'
import {
	parseZeropsRuntimeRolePlacementBinding,
	parseZeropsRuntimeRoleSourceIdentity,
	placementIdentifier,
	placementObject,
	planZeropsRuntimePlacement,
	zeropsRuntimePlacementSourceIdentity,
} from '../runtime-placement'
import type { ZeropsRuntimeRolePlacementBinding, ZeropsRuntimeRolePlacementPlan, ZeropsRuntimeRoleSourceIdentity } from '../runtime-placement'
import { serviceReferenceHosts } from '../service-references'
import { parseZeropsTrustedEnvironment, zeropsTrustedEnvironmentContract } from '../trusted-environment'
import type { ZeropsTrustedEnvironment } from '../trusted-environment'
import { parseZeropsRuntimeVersionAssignment } from '../trusted-startup'
import type { ZeropsRuntimeSource, ZeropsRuntimeTarget } from '../types'
import {
	assertRuntimeRunning as running,
	assertRuntimeServiceOwned as owned,
	awaitRuntimeVersion,
	discoverRuntimeOrigin,
	publishRuntimeEndpoint,
	verifyRuntimeAllocationInventory,
} from './runtime-placement-native'

export type ZeropsRuntimePlacementRun = TypedProviderRun<ZeropsRuntimeTarget, FabrikaManifest>
export type ZeropsRuntimePlacementFactory = (run: ZeropsRuntimePlacementRun) => Promise<ProviderDeploySession>

export interface ZeropsRuntimeRoleSource {
	readonly runId: string
	readonly repository: ZeropsRuntimeSource['repository']
	readonly sourceIdentity: ZeropsRuntimeRoleSourceIdentity
	readonly githubInstallationId?: number
}

export type ZeropsRuntimePreviewRun = TypedProviderRun<Omit<ZeropsRuntimeTarget, 'source'> & { source: ZeropsRuntimeRoleSource }, FabrikaManifest>

export interface ZeropsRuntimePlacementState {
	readonly attemptId: string
	readonly trustedProjectId: string
	readonly executionProjectId: string
	readonly trustedServiceId: string
	readonly postgresServiceId: string
	readonly generatedServiceId: string
	readonly trustedVersionId: string
	readonly generatedVersionId: string
	readonly processIds: readonly string[]
	readonly userDataProcesses: readonly ZeropsServiceEnvWriteProcess[]
}

export interface ZeropsRuntimeUploadInput {
	readonly plan: ZeropsRuntimeRolePlacementPlan
	readonly state: ZeropsRuntimePlacementState
	readonly role: 'trusted' | 'generated'
	readonly source: ZeropsRuntimeRoleSource
	readonly appVersionId: string
	readonly uploadUrl: string
	readonly descriptorSha256: string
	readonly signal: AbortSignal
}

export interface ZeropsRuntimeUploadReceipt {
	readonly appVersionId: string
	readonly sourceIdentity: ZeropsRuntimeRoleSourceIdentity
	readonly descriptorSha256: string
}

export interface ZeropsTrustedRuntimeUploadReceipt extends ZeropsRuntimeUploadReceipt {
	readonly installationManifestSha256: string
	readonly trustedUploadSha256: string
}

export interface ZeropsRuntimeUploadPort {
	(input: ZeropsRuntimeUploadInput & { readonly role: 'trusted' }): Promise<ZeropsTrustedRuntimeUploadReceipt>
	(input: ZeropsRuntimeUploadInput & { readonly role: 'generated' }): Promise<ZeropsRuntimeUploadReceipt>
	(input: ZeropsRuntimeUploadInput): Promise<ZeropsRuntimeUploadReceipt | ZeropsTrustedRuntimeUploadReceipt>
}

export interface ZeropsRuntimePlacementOptions {
	readonly api:
		& Pick<
			ZeropsApi,
			| 'getProject'
			| 'getService'
			| 'listProjectServices'
			| 'listServiceEnv'
			| 'getProcess'
			| 'createAppVersion'
			| 'buildAndDeployAppVersion'
			| 'getAppVersion'
			| 'enableSubdomainAccess'
		>
		& ZeropsServiceEnvProcessApi
	readonly resolveBinding: (input: {
		readonly appId: string
		readonly env: string
		readonly source: ZeropsRuntimeRoleSource
		readonly trustedProjectReference: string
		readonly executionProjectReference: string
		readonly revisionId: string
	}) => Promise<ZeropsRuntimeRolePlacementBinding>
	/** Durable repository/app-environment exclusion and worker fencing. Unknown attempts require external reconciliation. */
	readonly admission: {
		claim(
			plan: ZeropsRuntimeRolePlacementPlan,
			runId: string,
			signal: AbortSignal,
		): Promise<{ readonly attemptId: string; readonly state: 'fresh' | 'unknown' }>
		beforeMutation(attemptId: string, operation: string, signal: AbortSignal): Promise<void>
		finish(attemptId: string, signal: AbortSignal): Promise<void>
	}
	readonly trustedEnvironment: (plan: ZeropsRuntimeRolePlacementPlan) => Promise<ZeropsTrustedEnvironment>
	/** The trusted installer creates a fresh revision dataset; no generated schema/admin endpoint is used. */
	readonly installData: (input: {
		readonly plan: ZeropsRuntimeRolePlacementPlan
		readonly state: ZeropsRuntimePlacementState
		readonly schema: FabrikaManifest['app']['schema']
		readonly signal: AbortSignal
	}) => Promise<{
		readonly state: 'installed' | 'unknown'
		readonly revisionId: string
		readonly postgresServiceId: string
	}>
	readonly upload: ZeropsRuntimeUploadPort
	/** Both endpoints must prove invocation-only capability admission, not merely answer a public health URL. */
	readonly probe: (
		input: { readonly plan: ZeropsRuntimeRolePlacementPlan; readonly state: ZeropsRuntimePlacementState; readonly signal: AbortSignal },
	) => Promise<{
		readonly state: 'healthy' | 'unhealthy' | 'unknown'
		readonly revisionId: string
		readonly trustedVersionId: string
		readonly generatedVersionId: string
		readonly dataInvocationOnly: boolean
		readonly dataRequiresCapability: boolean
		readonly generatedForwardsUserAuthority: boolean
	}>
	/** Owns the canonical proxy manifest CAS, preserves other apps and the previous healthy route, and confirms read-back. */
	readonly activate: (
		input: {
			readonly plan: ZeropsRuntimeRolePlacementPlan
			readonly state: ZeropsRuntimePlacementState
			readonly proxyServiceId: string
			readonly signal: AbortSignal
		},
	) => Promise<'activated' | 'unknown'>
	readonly sleep?: Sleeper
	/** Persist code-bearing versions in private candidate custody before probing or selecting them. */
	readonly recordCandidate?: (
		input: { readonly plan: ZeropsRuntimeRolePlacementPlan; readonly state: ZeropsRuntimePlacementState; readonly signal: AbortSignal },
	) => Promise<void>
}

export function createZeropsRuntimePlacementFactory(options: ZeropsRuntimePlacementOptions): ZeropsRuntimePlacementFactory {
	const open = createZeropsRuntimeRolePlacementFactory(options)
	return run => {
		const source = run.target.source
		if (source === undefined) throw new Error('zerops: published placement requires source')
		return open({
			...run,
			target: {
				...run.target,
				source: {
					runId: source.runId,
					repository: source.repository,
					sourceIdentity: { kind: 'published', commitSha: source.commitSha },
					...(source.githubInstallationId === undefined ? {} : { githubInstallationId: source.githubInstallationId }),
				},
			},
		})
	}
}

export function createZeropsRuntimePreviewPlacementFactory(
	options: ZeropsRuntimePlacementOptions,
): (run: ZeropsRuntimePreviewRun) => Promise<ProviderDeploySession> {
	const open = createZeropsRuntimeRolePlacementFactory(options)
	return run => {
		if (run.target.source.sourceIdentity.kind !== 'preview' || run.target.source.githubInstallationId !== undefined) {
			throw new Error('zerops: preview requires prepared artifact custody')
		}
		if (typeof options.recordCandidate !== 'function') throw new Error('zerops: preview requires private candidate custody')
		return open(run)
	}
}

function createZeropsRuntimeRolePlacementFactory(
	options: ZeropsRuntimePlacementOptions,
): (run: ZeropsRuntimePreviewRun) => Promise<ProviderDeploySession> {
	return async (run) => {
		const roles = run.artifact.target.runtimeRoles
		const source = run.target.source
		if (
			roles === undefined || source === undefined || run.target.runtimeRoles === undefined
			|| JSON.stringify(roles) !== JSON.stringify(run.target.runtimeRoles)
		) throw new Error('zerops: runtime placement requires complete role and source coordinates')
		if (run.appId !== run.artifact.app.id || run.env !== run.artifact.app.env) throw new Error('zerops: runtime placement application mismatch')
		if (
			typeof options.installData !== 'function' || typeof options.probe !== 'function' || typeof options.activate !== 'function'
			|| typeof options.upload !== 'function' || typeof options.trustedEnvironment !== 'function' || typeof options.resolveBinding !== 'function'
			|| typeof options.admission?.claim !== 'function' || typeof options.admission.beforeMutation !== 'function'
			|| typeof options.admission.finish !== 'function'
			|| typeof options.api.createServiceEnvProcess !== 'function'
		) {
			throw new Error('zerops: runtime placement requires the private kernel collaborators')
		}
		running(run.signal)
		await verifyZeropsArtifactSourceDescriptor(run.artifact.target.sourceDescriptor)
		let selected: unknown
		try {
			selected = await options.resolveBinding({
				appId: run.appId,
				env: run.env,
				source,
				trustedProjectReference: roles.trustedProjectReference,
				executionProjectReference: roles.executionProjectReference,
				revisionId: roles.revisionId,
			})
		} catch {
			throw new Error('zerops: private runtime placement binding unavailable')
		}
		const binding = parseZeropsRuntimeRolePlacementBinding(selected)
		if (
			binding.repository.owner !== source.repository.owner || binding.repository.name !== source.repository.name
			|| JSON.stringify(zeropsRuntimePlacementSourceIdentity(binding)) !== JSON.stringify(source.sourceIdentity)
			|| binding.trustedProjectId !== run.target.projectId || binding.proxyServiceId !== run.target.serviceId
		) {
			throw new Error('zerops: runtime placement source or stable gateway mismatch')
		}
		const plan = planZeropsRuntimePlacement(run.artifact, binding)
		const trustedEntries: { key: string; value: string }[] = []
		if (!run.dryRun) {
			let environment: ZeropsTrustedEnvironment
			try {
				environment = parseZeropsTrustedEnvironment(await options.trustedEnvironment(plan))
				if (environment.contract.mode !== 'full' || environment.contract.formatVersion !== 2) {
					throw new Error('zerops: full placement requires the startup environment contract')
				}
			} catch {
				throw new Error('zerops: private trusted runtime environment unavailable or invalid')
			}
			const supplied = { ...run.secrets, ...run.vars, ...run.managedEnvironment }
			const privateNames = [
				...zeropsTrustedEnvironmentContract('full', []).requiredSecrets,
				'FABRIKA_DATA_INSPECTION_ID',
				'DATABASE_URL',
				'FABRIKA_DATA_REGISTRATION_KEY',
				'FABRIKA_IAM_ISSUER',
				'FABRIKA_IAM_KEY',
			]
			if (
				Object.keys(supplied).some(key =>
					privateNames.includes(key) || key.startsWith('FABRIKA_INTEGRATION_') || key === 'FABRIKA_DATA_URL' || key === 'FABRIKA_GENERATED_URL'
				)
			) {
				throw new Error('zerops: runtime credentials must come only from the private trusted binding')
			}
			for (const [key, value] of Object.entries({ ...environment.credentials, ...supplied })) {
				if (value === null) continue
				if (
					!/^[A-Z][A-Z0-9_]{0,127}$/.test(key)
					|| (/(?:ZEROPS|GITHUB|VPN|ACCESS_TOKEN|PRIVATE_KEY)/.test(key) && !environment.contract.requiredSecrets.includes(key))
					|| typeof value !== 'string' || value.length > 64 * 1024
				) throw new Error('zerops: invalid trusted runtime environment')
				if (serviceReferenceHosts(value).some(host => host !== roles.postgres)) {
					throw new Error('zerops: trusted environment contains a foreign native service reference')
				}
				trustedEntries.push({ key, value })
			}
		}
		const steps = [
			'verify-placement',
			'provision-candidates',
			'install-data',
			'deploy-generated',
			'deploy-trusted',
			'probe-candidates',
			'activate-route',
		]
		const sleep = options.sleep ?? defaultSleep
		let claim: { readonly attemptId: string; readonly state: 'fresh' | 'unknown' }
		try {
			claim = run.dryRun ? { attemptId: 'dry-run', state: 'fresh' } : await options.admission.claim(plan, source.runId, run.signal)
		} catch {
			throw new Error('zerops: runtime placement admission unavailable')
		}
		if (claim.state !== 'fresh') throw new Error('zerops: runtime placement outcome unknown; reconciliation required')
		let state: ZeropsRuntimePlacementState = {
			attemptId: placementIdentifier(claim.attemptId),
			trustedProjectId: binding.trustedProjectId,
			executionProjectId: binding.executionProjectId,
			trustedServiceId: binding.allocation.trustedServiceId,
			postgresServiceId: binding.allocation.postgresServiceId,
			generatedServiceId: binding.allocation.generatedServiceId,
			trustedVersionId: '',
			generatedVersionId: '',
			processIds: [...binding.allocation.processIds],
			userDataProcesses: [],
		}
		const checkpoint = async (phase: string): Promise<void> => {
			const snapshot: JsonValue = {
				kind: 'two-project-runtime',
				appId: plan.appId,
				env: plan.env,
				revisionId: roles.revisionId,
				sourceIdentity: { ...plan.sourceIdentity },
				sourceDescriptorSha256: plan.sourceDescriptorSha256,
				runtimeRoles: { ...roles },
				trustedProjectReference: roles.trustedProjectReference,
				executionProjectReference: roles.executionProjectReference,
				...state,
				processIds: [...state.processIds],
				userDataProcesses: state.userDataProcesses.map((process) => ({ ...process })),
				phase,
			}
			await run.events.externalId(state.attemptId, snapshot)
		}
		const mutation = async <T>(operation: string, effect: () => Promise<T>): Promise<T> => {
			running(run.signal)
			await options.admission.beforeMutation(state.attemptId, operation, run.signal)
			await checkpoint(`unknown:${operation}`)
			running(run.signal)
			const result = await effect()
			await checkpoint(`observed:${operation}`)
			return result
		}
		const verify = async (): Promise<void> => {
			await verifyRuntimeAllocationInventory(options.api, binding.allocation.request, run.signal, binding.allocation)
			await verifyOrigins()
		}
		const verifyOrigins = async (): Promise<void> => {
			for (
				const [serviceId, projectId, hostname, expected] of [
					[state.generatedServiceId, binding.executionProjectId, roles.generated, roles.generatedOrigin],
					[binding.proxyServiceId, binding.trustedProjectId, 'proxy', roles.dataOrigin],
				] satisfies readonly (readonly [string, string, string, string])[]
			) {
				const actual = await discoverRuntimeOrigin(options.api, serviceId, projectId, hostname, run.signal, sleep)
				if (actual !== expected) throw new Error('zerops: native transport origin does not match allocation receipt')
			}
		}
		const provision = async (): Promise<void> => {
			await verify()
			await checkpoint('allocated-candidates-verified')
		}
		const install = async (): Promise<void> => {
			for (const { key, value } of trustedEntries) {
				const process = await mutation(`trusted-env:${key}`, () =>
					options.api.createServiceEnvProcess({
						serviceId: state.trustedServiceId,
						key,
						value,
						signal: run.signal,
					}))
				placementIdentifier(process.id)
				if (process.actionName !== 'stack.updateUserData' || process.serviceStackId !== state.trustedServiceId) {
					throw new Error('zerops: trusted environment write process ownership mismatch')
				}
				state = { ...state, processIds: [...state.processIds, process.id], userDataProcesses: [...state.userDataProcesses, process] }
				await checkpoint('unknown:trusted-env-process')
				const observed = await waitForProcess({ api: options.api, processId: process.id, sleep, signal: run.signal, label: 'trusted environment write' })
				if (
					observed.id !== process.id || observed.actionName !== process.actionName
					|| (observed.serviceStackId !== undefined && observed.serviceStackId !== process.serviceStackId)
				) {
					throw new Error('zerops: trusted environment write process proof mismatch')
				}
				await checkpoint('trusted-env-process-finished')
			}
			const installed = await mutation(
				'install-fresh-data',
				() => options.installData({ plan, state, schema: run.artifact.app.schema, signal: run.signal }),
			)
			if (installed.state !== 'installed' || installed.revisionId !== roles.revisionId || installed.postgresServiceId !== state.postgresServiceId) {
				throw new Error('zerops: fresh revision data installation is not confirmed')
			}
		}
		const deploy = async (role: 'trusted' | 'generated'): Promise<void> => {
			const serviceId = role === 'trusted' ? state.trustedServiceId : state.generatedServiceId
			const projectId = role === 'trusted' ? binding.trustedProjectId : binding.executionProjectId
			const hostname = roles[role]
			const version = await mutation(
				`create-version:${role}`,
				() => options.api.createAppVersion({ serviceId, name: roles.revisionId, signal: run.signal }),
			)
			if (!version.id) throw new Error('zerops: missing candidate app-version')
			state = role === 'trusted' ? { ...state, trustedVersionId: version.id } : { ...state, generatedVersionId: version.id }
			await checkpoint('candidate-version-created')
			if (role === 'trusted') {
				parseZeropsRuntimeVersionAssignment({
					attemptId: state.attemptId,
					placement: binding,
					trustedVersionId: state.trustedVersionId,
					generatedVersionId: state.generatedVersionId,
				})
			}
			const uploaded = await mutation(
				`upload:${role}`,
				() =>
					options.upload({
						plan,
						state,
						role,
						source,
						appVersionId: version.id,
						uploadUrl: version.uploadUrl,
						descriptorSha256: run.artifact.target.sourceDescriptor.sha256,
						signal: run.signal,
					}),
			)
			const receipt = placementObject(uploaded, [
				'appVersionId',
				'sourceIdentity',
				'descriptorSha256',
				...(role === 'trusted' ? ['installationManifestSha256', 'trustedUploadSha256'] : []),
			])
			if (
				role === 'trusted' && ['installationManifestSha256', 'trustedUploadSha256'].some(name => {
					const digest = receipt[name]
					return typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)
				})
			) throw new Error('zerops: trusted upload lacks installed candidate custody')
			const { appVersionId, sourceIdentity, descriptorSha256 } = receipt
			if (
				appVersionId !== version.id
				|| JSON.stringify(parseZeropsRuntimeRoleSourceIdentity(sourceIdentity)) !== JSON.stringify(plan.sourceIdentity)
				|| descriptorSha256 !== plan.sourceDescriptorSha256
			) {
				throw new Error('zerops: candidate upload does not match the approved source snapshot')
			}
			const parsed = parseZeropsDescriptor(run.artifact.target.sourceDescriptor.contents)
			const { zerops: setups } = parsed.document
			if (!Array.isArray(setups)) throw new Error('zerops: missing native runtime setup')
			const selected = setups.filter((setup) => {
				if (typeof setup !== 'object' || setup === null || Array.isArray(setup)) return false
				const { setup: selectedHostname } = setup
				return selectedHostname === hostname
			})
			if (selected.length !== 1) throw new Error('zerops: runtime setup selection mismatch')
			const process = await mutation(
				`build:${role}`,
				() =>
					options.api.buildAndDeployAppVersion({
						appVersionId: version.id,
						zeropsYaml: renderYaml({ zerops: selected }),
						zeropsYamlSetup: hostname,
						signal: run.signal,
					}),
			)
			state = { ...state, processIds: [...state.processIds, placementIdentifier(process.id)] }
			await checkpoint(`unknown:build-process:${role}`)
			await awaitRuntimeVersion({
				api: options.api,
				processId: process.id,
				versionId: version.id,
				serviceId,
				projectId,
				label: role,
				signal: run.signal,
				sleep,
				log: run.events.log,
			})
			const service = await options.api.getService({ serviceId, signal: run.signal })
			owned(service, projectId, hostname)
			if (service.activeAppVersionId !== version.id) throw new Error('zerops: candidate version is not current')
			if (role === 'generated') {
				await publishRuntimeEndpoint({
					api: options.api,
					serviceId,
					projectId,
					hostname,
					versionId: version.id,
					signal: run.signal,
					sleep,
					mutation,
					checkpoint,
				})
			}
		}
		let next = 0
		let failed = false
		let executing = false
		return {
			plan: {
				appId: plan.appId,
				env: plan.env,
				steps: steps.map((id, index) => ({
					id,
					kind: id,
					description: `Zerops two-project ${id}`,
					...(index === 0 ? {} : { dependsOn: [steps[index - 1] ?? ''] }),
				})),
			},
			execute: async (stepId) => {
				if (failed || executing || stepId !== steps[next]) throw new Error('zerops: placement step requires a fresh ordered attempt')
				executing = true
				try {
					running(run.signal)
					if (!run.dryRun) {
						if (stepId === 'verify-placement') await verify()
						if (stepId === 'provision-candidates') await provision()
						if (stepId === 'install-data') await install()
						if (stepId === 'deploy-generated') await deploy('generated')
						if (stepId === 'deploy-trusted') await deploy('trusted')
						if (stepId === 'probe-candidates') {
							await options.recordCandidate?.({ plan, state, signal: run.signal })
							await checkpoint('unknown:capability-probe')
							await verifyOrigins()
							const result = await options.probe({ plan, state, signal: run.signal })
							if (
								result.state !== 'healthy' || result.revisionId !== roles.revisionId || result.trustedVersionId !== state.trustedVersionId
								|| result.generatedVersionId !== state.generatedVersionId || result.dataInvocationOnly !== true || result.dataRequiresCapability !== true
								|| result.generatedForwardsUserAuthority !== false
							) throw new Error('zerops: candidate capability probe did not prove health')
						}
						if (stepId === 'activate-route') {
							for (
								const { serviceId, versionId, projectId, hostname } of [
									{ serviceId: state.trustedServiceId, versionId: state.trustedVersionId, projectId: binding.trustedProjectId, hostname: roles.trusted },
									{
										serviceId: state.generatedServiceId,
										versionId: state.generatedVersionId,
										projectId: binding.executionProjectId,
										hostname: roles.generated,
									},
								]
							) {
								const service = await options.api.getService({ serviceId, signal: run.signal })
								owned(service, projectId, hostname)
								if (service.status !== 'ACTIVE' || service.activeAppVersionId !== versionId) {
									throw new Error(
										'zerops: candidate changed after capability probe',
									)
								}
							}
							const result = await mutation(
								'activate-stable-proxy-route',
								() => options.activate({ plan, state, proxyServiceId: binding.proxyServiceId, signal: run.signal }),
							)
							if (result !== 'activated') {
								throw new Error('zerops: proxy activation outcome unknown')
							}
							await checkpoint('activate-route')
							await options.admission.finish(state.attemptId, run.signal)
						} else await checkpoint(stepId)
					}
					next++
				} catch {
					failed = true
					throw new Error('zerops: runtime placement stopped; resources retained for reconciliation')
				} finally {
					executing = false
				}
			},
		}
	}
}
