import { waitForProcess, ZEROPS_SERVICE_NOT_HTTP, ZeropsApiError } from '../api'
import type { ZeropsApi, ZeropsService } from '../api'
import type { Sleeper } from '../collaborators'
import { nativeRuntimeOrigin } from '../runtime-placement'
import type { ZeropsRuntimeAllocationReceipt, ZeropsRuntimeAllocationRequest } from '../runtime-placement'

export async function awaitRuntimeVersion(input: {
	readonly api: Pick<ZeropsApi, 'getProcess' | 'getAppVersion'>
	readonly processId: string
	readonly versionId: string
	readonly serviceId: string
	readonly projectId: string
	readonly label: string
	readonly signal: AbortSignal
	readonly sleep: Sleeper
	readonly log: (line: string) => void
}): Promise<void> {
	const interval = 3000, budget = 70 * 60 * 1000
	let remaining = budget / interval, progress: string | undefined
	const deadline = Date.now() + budget
	const sleep: Sleeper = async (ms, signal) => {
		if (remaining-- <= 0 || Date.now() >= deadline) throw new Error('zerops: candidate build deadline exceeded')
		await input.sleep(ms, signal)
	}
	await waitForProcess({
		api: {
			getProcess: async (selector) => {
				if (Date.now() >= deadline) throw new Error('zerops: candidate build deadline exceeded')
				const process = await input.api.getProcess(selector)
				if (
					process.id !== input.processId || (process.appVersionId !== undefined && process.appVersionId !== input.versionId)
					|| (process.serviceStackId !== undefined && process.serviceStackId !== input.serviceId)
				) throw new Error('zerops: candidate build process ownership mismatch')
				if (process.status !== progress) {
					progress = process.status
					input.log(
						`Zerops ${input.label} candidate build: ${
							['PENDING', 'RUNNING', 'FINISHED', 'FAILED', 'CANCELED'].includes(progress ?? '') ? progress : 'pending'
						}`,
					)
				}
				return process
			},
		},
		processId: input.processId,
		sleep,
		signal: input.signal,
		label: 'runtime candidate build',
		intervalMs: interval,
		attempts: budget / interval,
	})
	while (true) {
		assertRuntimeRunning(input.signal)
		if (Date.now() >= deadline) throw new Error('zerops: candidate deploy deadline exceeded')
		const version = await input.api.getAppVersion({ appVersionId: input.versionId, signal: input.signal })
		if (version.id !== input.versionId || version.serviceStackId !== input.serviceId || version.projectId !== input.projectId) {
			throw new Error('zerops: candidate version ownership mismatch')
		}
		if (version.status === 'ACTIVE') return
		if (
			version.status !== undefined
			&& !['UPLOADING', 'WAITING_TO_BUILD', 'BUILDING', 'WAITING_TO_DEPLOY', 'DEPLOYING', 'PREPARING_RUNTIME'].includes(version.status)
		) {
			throw new Error('zerops: candidate deploy failed')
		}
		await sleep(interval, input.signal)
	}
}

export function assertRuntimeRunning(signal: AbortSignal): void {
	if (signal.aborted) throw new Error('zerops: runtime placement cancelled')
}

export function assertRuntimeServiceOwned(service: ZeropsService, projectId: string, hostname: string, serviceId?: string): void {
	if (!service.id || service.name !== hostname || service.projectId !== projectId || (serviceId !== undefined && service.id !== serviceId)) {
		throw new Error('zerops: runtime service ownership mismatch')
	}
}

export function matchesRuntimeBase(actual: string | undefined, requested: string): boolean {
	if (actual === undefined) return false
	return actual === requested
		|| (actual.startsWith(`${requested}.`) && /^\d+(?:\.\d+)?$/.test(actual.slice(requested.length + 1)))
}

export async function verifyRuntimeAllocationInventory(
	api: Pick<ZeropsApi, 'getProject' | 'getService' | 'listProjectServices' | 'listServiceEnv'>,
	request: ZeropsRuntimeAllocationRequest,
	signal: AbortSignal,
	allocated?: ZeropsRuntimeAllocationReceipt,
): Promise<void> {
	for (const id of [request.trustedProjectId, request.executionProjectId]) {
		const project = await api.getProject({ projectId: id, signal })
		if (project.id !== id || project.status !== 'ACTIVE') throw new Error('zerops: configured runtime project is not active')
	}
	for (const id of [request.proxyServiceId, request.iamServiceId]) {
		const service = await api.getService({ serviceId: id, signal })
		if (service.id !== id || service.projectId !== request.trustedProjectId || service.status !== 'ACTIVE') {
			throw new Error('zerops: trusted platform service is not owned or healthy')
		}
	}
	const trusted = await api.listProjectServices({ projectId: request.trustedProjectId, signal })
	const execution = await api.listProjectServices({ projectId: request.executionProjectId, signal })
	if (
		trusted.length + (allocated === undefined ? 2 : 0) > request.maxTrustedServices
		|| execution.length + (allocated === undefined ? 1 : 0) > request.maxExecutionServices
	) throw new Error('zerops: runtime placement exceeds operator budget')
	if (new Set(execution.map((service) => service.id)).size !== execution.length) throw new Error('zerops: duplicate execution service identity')
	for (const service of execution) {
		const candidate = allocated !== undefined && service.id === allocated.generatedServiceId
		const prior = request.executionServices.find((entry) => entry.serviceId === service.id && entry.hostname === service.name)
		const type = request.document.services.find((entry) => entry['hostname'] === request.roles.generated)?.['type']
		if (
			service.projectId !== request.executionProjectId || (candidate
				? service.name !== request.roles.generated || typeof type !== 'string' || !matchesRuntimeBase(service.base, type)
				: prior === undefined || service.base === undefined || !/^alpine\/(?:bun@1\.3(?:\.\d+)?|nodejs@(?:22|24)(?:\.\d+){0,2})$/.test(service.base))
		) {
			throw new Error('zerops: execution project contains a non-generated service')
		}
		const env = await api.listServiceEnv({ serviceId: service.id, signal })
		if (
			env.some((entry) => entry.type !== 'SYSTEM' && (candidate || entry.key !== 'FABRIKA_DATA_URL' || entry.content !== `${prior?.dataOrigin}/data`))
		) {
			throw new Error('zerops: execution project contains private environment configuration')
		}
	}
	if (allocated !== undefined) {
		for (
			const [hostname, serviceId, projectId, versionId, publicAccess] of [
				[request.roles.trusted, allocated.trustedServiceId, request.trustedProjectId, allocated.trustedEmptyVersionId, false],
				[request.roles.generated, allocated.generatedServiceId, request.executionProjectId, allocated.bootstrapVersionId, true],
				[request.roles.postgres, allocated.postgresServiceId, request.trustedProjectId, undefined, false],
			] satisfies readonly (readonly [string, string, string, string | undefined, boolean])[]
		) {
			const service = await api.getService({ serviceId, signal })
			assertRuntimeServiceOwned(service, projectId, hostname, serviceId)
			const requestedType = request.document.services.find((entry) => entry['hostname'] === hostname)?.['type']
			if (
				typeof requestedType !== 'string' || !matchesRuntimeBase(service.base, requestedType) || service.status !== 'ACTIVE'
				|| service.subdomainAccess !== publicAccess || (versionId !== undefined && service.activeAppVersionId !== versionId)
			) {
				throw new Error('zerops: allocated candidate changed before finalized deployment')
			}
			if (hostname === request.roles.trusted) {
				const env = await api.listServiceEnv({ serviceId, signal })
				if (env.some((entry) => entry.type !== 'SYSTEM')) throw new Error('zerops: trusted allocation has unrecorded environment configuration')
			}
		}
	}
}

export async function discoverRuntimeOrigin(
	api: Pick<ZeropsApi, 'getService' | 'listServiceEnv'>,
	serviceId: string,
	projectId: string,
	hostname: string,
	signal: AbortSignal,
	sleep: Sleeper,
): Promise<string> {
	for (let attempt = 0; attempt < 10; attempt++) {
		assertRuntimeRunning(signal)
		const service = await api.getService({ serviceId, signal })
		assertRuntimeServiceOwned(service, projectId, hostname, serviceId)
		if (service.status !== 'ACTIVE' || service.subdomainAccess !== true) throw new Error('zerops: native transport is not publicly active')
		const env = await api.listServiceEnv({ serviceId, signal })
		const origins = env.filter((entry) => entry.type === 'SYSTEM' && entry.key === 'zeropsSubdomain').flatMap((entry) =>
			entry.content.split('\n').filter(Boolean)
		)
		if (origins.length > 1) throw new Error('zerops: runtime origin discovery is ambiguous')
		if (origins.length === 1) return nativeRuntimeOrigin(origins[0])
		await sleep(1000, signal)
	}
	throw new Error('zerops: runtime origin discovery did not settle')
}

export async function publishRuntimeEndpoint(input: {
	readonly api: Pick<ZeropsApi, 'getService' | 'enableSubdomainAccess'>
	readonly serviceId: string
	readonly projectId: string
	readonly hostname: string
	readonly versionId: string
	readonly signal: AbortSignal
	readonly sleep: Sleeper
	readonly mutation: <T>(operation: string, effect: () => Promise<T>) => Promise<T>
	readonly checkpoint: (phase: string) => Promise<void>
}): Promise<void> {
	const current = async () => {
		assertRuntimeRunning(input.signal)
		const service = await input.api.getService({ serviceId: input.serviceId, signal: input.signal })
		assertRuntimeServiceOwned(service, input.projectId, input.hostname, input.serviceId)
		if (service.activeAppVersionId !== input.versionId || service.status !== 'ACTIVE') {
			throw new Error('zerops: generated candidate changed during port publication')
		}
		return service
	}
	for (let attempt = 0;; attempt++) {
		if ((await current()).subdomainAccess === true) return
		const result = await input.mutation('publish-generated-endpoint', async () => {
			try {
				await input.api.enableSubdomainAccess({ serviceId: input.serviceId, signal: input.signal })
				return 'accepted'
			} catch (error) {
				if (!(error instanceof ZeropsApiError) || error.status !== 400 || error.code !== ZEROPS_SERVICE_NOT_HTTP) throw error
				return 'not-http'
			}
		})
		if (result === 'accepted') break
		await input.checkpoint('rejected:publish-generated-endpoint:not-http')
		if (attempt >= 9) throw new Error('zerops: generated HTTP port readiness deadline exceeded')
		await input.sleep(3000, input.signal)
	}
	for (let attempt = 0; attempt < 10; attempt++) {
		if ((await current()).subdomainAccess === true) return
		await input.sleep(1000, input.signal)
	}
	throw new Error('zerops: generated public endpoint outcome unknown')
}
