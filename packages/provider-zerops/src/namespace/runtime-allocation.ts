import type { ProviderDeploySession, ProviderRunEvents } from '@fabrika/provider-contract'
import { waitForProcess } from '../api'
import type { ZeropsApi } from '../api'
import { defaultSleep } from '../collaborators'
import type { Sleeper } from '../collaborators'
import { renderYaml } from '../compile'
import { zeropsRuntimeBootstrap } from '../runtime-bootstrap'
import type { ZeropsRuntimeBootstrapUpload } from '../runtime-bootstrap'
import { parseZeropsRuntimeAllocationReceipt, parseZeropsRuntimeAllocationRequest, placementIdentifier } from '../runtime-placement'
import type { ZeropsRuntimeAllocationReceipt, ZeropsRuntimeAllocationRequest } from '../runtime-placement'
import {
	assertRuntimeRunning,
	assertRuntimeServiceOwned,
	awaitRuntimeVersion,
	discoverRuntimeOrigin,
	matchesRuntimeBase,
	publishRuntimeEndpoint,
	verifyRuntimeAllocationInventory,
} from './runtime-placement-native'

/** Structurally satisfied by Source's portable SQL custody store, including its owner-only CAS. */
export interface ZeropsRuntimeAllocationStore {
	reserve(operationId: string, resource: string, intent: unknown): Promise<ZeropsRuntimeAllocationRecord>
	read(operationId: string): Promise<ZeropsRuntimeAllocationRecord | null>
	claim(operationId: string, workerId: string): Promise<ZeropsRuntimeAllocationRecord>
	prepareDispatch(operationId: string, workerId: string): Promise<void>
	save(
		operationId: string,
		workerId: string,
		state: 'intent' | 'unknown' | 'complete' | 'refused',
		commitSha: string | null,
		receipt?: unknown,
	): Promise<void>
	release(operationId: string, workerId: string): Promise<void>
}

export interface ZeropsRuntimeAllocationRecord {
	readonly state: 'intent' | 'unknown' | 'complete' | 'refused'
	readonly workerId: string | null
	readonly receipt: string | null
}

export interface ZeropsRuntimeAllocationInput {
	readonly allocationId: string
	readonly appId: string
	readonly env: string
	readonly revisionId: string
	readonly signal: AbortSignal
	readonly events: ProviderRunEvents
}

export interface ZeropsRuntimeAllocationSession extends ProviderDeploySession {
	receipt(): Promise<ZeropsRuntimeAllocationReceipt>
}

export interface ZeropsRuntimeProvisioningPort {
	open(input: ZeropsRuntimeAllocationInput): Promise<ZeropsRuntimeAllocationSession>
	inspect(input: Omit<ZeropsRuntimeAllocationInput, 'events'>): Promise<
		| { readonly state: 'completed'; readonly receipt: ZeropsRuntimeAllocationReceipt }
		| { readonly state: 'not-found' | 'pending' | 'unknown' }
	>
}

export interface ZeropsRuntimeProvisioningOptions {
	readonly api: Pick<
		ZeropsApi,
		| 'getProject'
		| 'getService'
		| 'listProjectServices'
		| 'listServiceEnv'
		| 'findService'
		| 'importServices'
		| 'getProcess'
		| 'createAppVersion'
		| 'buildAndDeployAppVersion'
		| 'getAppVersion'
		| 'enableSubdomainAccess'
	>
	readonly store: ZeropsRuntimeAllocationStore
	readonly resolveAllocation: (
		input: Pick<ZeropsRuntimeAllocationInput, 'allocationId' | 'appId' | 'env' | 'revisionId'>,
	) => Promise<ZeropsRuntimeAllocationRequest>
	readonly uploadBootstrap: ZeropsRuntimeBootstrapUpload
	readonly sleep?: Sleeper
}

/** The caller executes the returned session through its injected engine; no provider-local executor. */
export function createZeropsRuntimeProvisioningPort(options: ZeropsRuntimeProvisioningOptions): ZeropsRuntimeProvisioningPort {
	return {
		async inspect(input) {
			assertRuntimeRunning(input.signal)
			const request = parseZeropsRuntimeAllocationRequest(await options.resolveAllocation(input))
			if (
				request.allocationId !== input.allocationId || request.appId !== input.appId || request.env !== input.env
				|| request.roles.revisionId !== input.revisionId
			) {
				throw new Error('zerops: allocation inspection authority mismatch')
			}
			const row = await options.store.read(input.allocationId)
			assertRuntimeRunning(input.signal)
			if (row === null) return { state: 'not-found' }
			if (row.state === 'intent') return { state: 'pending' }
			if (row.state !== 'complete' || row.receipt === null) return { state: 'unknown' }
			const receipt = parseZeropsRuntimeAllocationReceipt(JSON.parse(row.receipt))
			if (JSON.stringify(receipt.request) !== JSON.stringify(request)) throw new Error('zerops: allocation inspection authority mismatch')
			return { state: 'completed', receipt }
		},
		open: async (input) => {
			assertRuntimeRunning(input.signal)
			const request = parseZeropsRuntimeAllocationRequest(
				await options.resolveAllocation({
					allocationId: placementIdentifier(input.allocationId),
					appId: placementIdentifier(input.appId),
					env: placementIdentifier(input.env),
					revisionId: placementIdentifier(input.revisionId),
				}),
			)
			if (
				request.allocationId !== input.allocationId || request.appId !== input.appId || request.env !== input.env
				|| request.roles.revisionId !== input.revisionId
			) {
				throw new Error('zerops: runtime allocation does not match trusted authorization')
			}
			const resource = `runtime-allocation:${request.appId}/${request.env}`
			const snapshot = await options.store.reserve(request.allocationId, resource, { kind: 'zerops-runtime-allocation', request })
			const receipt = async (): Promise<ZeropsRuntimeAllocationReceipt> => {
				const record = await options.store.read(request.allocationId)
				if (record?.state !== 'complete' || record.receipt === null) throw new Error('zerops: allocation receipt is not durably complete')
				const raw: unknown = JSON.parse(record.receipt), result = parseZeropsRuntimeAllocationReceipt(raw)
				if (JSON.stringify(result.request) !== JSON.stringify(request)) throw new Error('zerops: allocation receipt authority mismatch')
				return result
			}
			if (snapshot.state === 'complete') {
				await receipt()
				return {
					plan: { appId: request.appId, env: request.env, steps: [] },
					execute: async () => {
						throw new Error('zerops: allocation already complete')
					},
					receipt,
				}
			}
			if (snapshot.state !== 'intent' || snapshot.workerId !== null) throw new Error('zerops: allocation outcome unknown; reconciliation required')
			const workerId = crypto.randomUUID(), owned = await options.store.claim(request.allocationId, workerId)
			if (owned.state !== 'intent') {
				await options.store.release(request.allocationId, workerId)
				throw new Error('zerops: allocation outcome unknown; reconciliation required')
			}
			const sleep = options.sleep ?? defaultSleep, roles = request.roles
			let trustedServiceId = '', postgresServiceId = '', generatedServiceId = '', trustedEmptyVersionId = '', bootstrapVersionId = ''
			let dataOrigin = '', generatedOrigin = '', processIds: string[] = [], admitted = false
			const state = (phase: string) => ({
				kind: 'zerops-runtime-allocation',
				request,
				workerId,
				trustedServiceId,
				postgresServiceId,
				generatedServiceId,
				trustedEmptyVersionId,
				bootstrapVersionId,
				dataOrigin,
				generatedOrigin,
				processIds: [...processIds],
				phase,
			})
			const checkpoint = async (phase: string) => {
				await options.store.save(request.allocationId, workerId, admitted ? 'unknown' : 'intent', null, state(phase))
				await input.events.externalId(request.allocationId, {
					kind: 'zerops-runtime-allocation',
					allocationId: request.allocationId,
					appId: request.appId,
					env: request.env,
					revisionId: roles.revisionId,
					workerId,
					trustedProjectId: request.trustedProjectId,
					executionProjectId: request.executionProjectId,
					trustedServiceId,
					postgresServiceId,
					generatedServiceId,
					trustedEmptyVersionId,
					bootstrapVersionId,
					dataOrigin,
					generatedOrigin,
					processIds: [...processIds],
					phase,
				})
			}
			const mutation = async <T>(operation: string, effect: () => Promise<T>): Promise<T> => {
				assertRuntimeRunning(input.signal)
				admitted = true
				await options.store.prepareDispatch(request.allocationId, workerId)
				await checkpoint(`unknown:${operation}`)
				assertRuntimeRunning(input.signal)
				const result = await effect()
				await checkpoint(`observed:${operation}`)
				return result
			}
			const selectors = [[request.trustedProjectId, roles.trusted], [request.trustedProjectId, roles.postgres], [
				request.executionProjectId,
				roles.generated,
			]]
			const verify = async () => {
				await verifyRuntimeAllocationInventory(options.api, request, input.signal)
				for (const [projectId, hostname] of selectors) {
					if (projectId === undefined || hostname === undefined) throw new Error('zerops: missing allocation selector')
					if (await options.api.findService({ projectId, hostname, signal: input.signal }) !== null) {
						throw new Error(
							'zerops: allocation cannot import an existing candidate',
						)
					}
				}
			}
			const allocate = async () => {
				for (
					const [projectId, hosts] of ([[request.trustedProjectId, [roles.trusted, roles.postgres]], [request.executionProjectId, [
						roles.generated,
					]]] satisfies readonly (readonly [string, readonly string[]])[])
				) {
					for (const hostname of hosts) {
						if (await options.api.findService({ projectId, hostname, signal: input.signal }) !== null) {
							throw new Error(
								'zerops: allocation candidate appeared before import',
							)
						}
					}
					const services = request.document.services.filter((service) => hosts.includes(String(service['hostname'])))
					const result = await mutation(`import:${projectId}`, () =>
						options.api.importServices({
							projectId,
							yaml: renderYaml({ services: services.map((service) => ({ ...service, startWithoutCode: true })) }),
							signal: input.signal,
						}))
					if (
						result.projectId !== projectId || result.services.length !== hosts.length
						|| new Set(result.services.map((service) => service.id)).size !== hosts.length
						|| new Set(result.services.map((service) => service.name)).size !== hosts.length
					) throw new Error('zerops: allocation import identity mismatch')
					for (const service of result.services) {
						if (!hosts.includes(service.name) || service.processes.length === 0) {
							throw new Error('zerops: allocation import requires exact native process proof')
						}
						placementIdentifier(service.id)
						if (service.name === roles.trusted) trustedServiceId = service.id
						if (service.name === roles.postgres) postgresServiceId = service.id
						if (service.name === roles.generated) generatedServiceId = service.id
						processIds.push(...service.processes.map((process) => placementIdentifier(process.id)))
					}
					await checkpoint('unknown:candidate-import-processes')
					for (const service of result.services) {
						for (const process of service.processes) {
							const observed = await waitForProcess({
								api: options.api,
								processId: process.id,
								sleep,
								signal: input.signal,
								label: 'runtime allocation import',
							})
							if (observed.id !== process.id || (observed.serviceStackId !== undefined && observed.serviceStackId !== service.id)) {
								throw new Error('zerops: allocation process ownership mismatch')
							}
						}
						const current = await options.api.getService({ serviceId: service.id, signal: input.signal })
						assertRuntimeServiceOwned(current, projectId, service.name, service.id)
						const type = request.document.services.find((entry) => entry['hostname'] === service.name)?.['type']
						if (typeof type !== 'string' || !matchesRuntimeBase(current.base, type) || current.status !== 'ACTIVE' || current.subdomainAccess !== false) {
							throw new Error('zerops: allocation import is not healthy, private and on its approved native runtime')
						}
						if (service.name === roles.trusted) trustedEmptyVersionId = placementIdentifier(current.activeAppVersionId)
					}
				}
			}
			const bootstrap = async () => {
				const declared = request.document.services.find((service) => service['hostname'] === roles.generated)?.['type']
				if (declared !== 'alpine/bun@1.3' && declared !== 'alpine/nodejs@22' && declared !== 'alpine/nodejs@24') {
					throw new Error('zerops: invalid bootstrap runtime')
				}
				const configuration = zeropsRuntimeBootstrap(roles.generated, declared)
				const env = await options.api.listServiceEnv({ serviceId: generatedServiceId, signal: input.signal })
				if (env.some((entry) => entry.type !== 'SYSTEM')) throw new Error('zerops: bootstrap cannot run with user credentials or environment')
				const version = await mutation(
					'create-bootstrap-version',
					() => options.api.createAppVersion({ serviceId: generatedServiceId, name: `allocation-${roles.revisionId}`, signal: input.signal }),
				)
				bootstrapVersionId = placementIdentifier(version.id)
				await checkpoint('bootstrap-version-created')
				const uploaded = await mutation('upload-fixed-bootstrap', () =>
					options.uploadBootstrap({
						appVersionId: version.id,
						uploadUrl: version.uploadUrl,
						hostname: roles.generated,
						type: declared,
						signal: input.signal,
					}))
				if (uploaded.appVersionId !== version.id || uploaded.descriptorSha256 !== configuration.descriptorSha256) {
					throw new Error('zerops: bootstrap upload identity mismatch')
				}
				const process = await mutation('build-fixed-bootstrap', () =>
					options.api.buildAndDeployAppVersion({
						appVersionId: version.id,
						zeropsYaml: configuration.descriptor,
						zeropsYamlSetup: roles.generated,
						signal: input.signal,
					}))
				processIds.push(placementIdentifier(process.id))
				await checkpoint('unknown:bootstrap-build-process')
				await awaitRuntimeVersion({
					api: options.api,
					processId: process.id,
					versionId: version.id,
					serviceId: generatedServiceId,
					projectId: request.executionProjectId,
					label: 'bootstrap',
					signal: input.signal,
					sleep,
					log: input.events.log,
				})
				await publishRuntimeEndpoint({
					api: options.api,
					serviceId: generatedServiceId,
					projectId: request.executionProjectId,
					hostname: roles.generated,
					versionId: version.id,
					signal: input.signal,
					sleep,
					mutation,
					checkpoint,
				})
			}
			const discover = async () => {
				dataOrigin = await discoverRuntimeOrigin(options.api, request.proxyServiceId, request.trustedProjectId, 'proxy', input.signal, sleep)
				generatedOrigin = await discoverRuntimeOrigin(options.api, generatedServiceId, request.executionProjectId, roles.generated, input.signal, sleep)
				await checkpoint('origins-discovered')
			}
			const steps = ['verify-allocation', 'allocate-candidates', 'bootstrap-generated', 'discover-origins', 'record-allocation']
			let next = 0, failed = false, executing = false
			return {
				plan: {
					appId: request.appId,
					env: request.env,
					steps: steps.map((id, index) => ({
						id,
						kind: id,
						description: `Zerops authorized ${id}`,
						...(index === 0 ? {} : { dependsOn: [steps[index - 1] ?? ''] }),
					})),
				},
				receipt,
				execute: async (stepId) => {
					if (failed || executing || stepId !== steps[next]) throw new Error('zerops: allocation requires a fresh ordered attempt')
					executing = true
					try {
						assertRuntimeRunning(input.signal)
						if (stepId === 'verify-allocation') {
							await verify()
						}
						if (stepId === 'allocate-candidates') {
							await allocate()
						}
						if (stepId === 'bootstrap-generated') {
							await bootstrap()
						}
						if (stepId === 'discover-origins') {
							await discover()
						}
						if (stepId === 'record-allocation') {
							const result = parseZeropsRuntimeAllocationReceipt({
								kind: 'zerops-runtime-allocation',
								request,
								trustedServiceId,
								postgresServiceId,
								generatedServiceId,
								trustedEmptyVersionId,
								bootstrapVersionId,
								dataOrigin,
								generatedOrigin,
								processIds,
							})
							await verifyRuntimeAllocationInventory(options.api, request, input.signal, result)
							await options.store.save(request.allocationId, workerId, 'complete', null, result)
							await options.store.release(request.allocationId, workerId)
						} else await checkpoint(stepId)
						next++
					} catch {
						failed = true
						if (!admitted) await options.store.save(request.allocationId, workerId, 'refused', null, state('refused'))
						await options.store.release(request.allocationId, workerId)
						throw new Error('zerops: allocation stopped; resources retained for reconciliation')
					} finally {
						executing = false
					}
				},
			}
		},
	}
}
