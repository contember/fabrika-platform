import type { ZeropsApi } from './api'
import type { ZeropsRuntimePlacementOptions } from './namespace/runtime-placement'
import {
	parseZeropsRuntimeRolePlacementBinding,
	parseZeropsRuntimeRoleSourceIdentity,
	placementIdentifier,
	placementObject,
	zeropsRuntimeAllocationSha256,
	zeropsRuntimePlacementSourceIdentity,
} from './runtime-placement'
import type { ZeropsRuntimeRolePlacementBinding, ZeropsRuntimeRoleSourceIdentity } from './runtime-placement'

export const ZEROPS_CANDIDATE_PROBE_PATH = '/__fabrika/private/candidate-probe'
const KEY_HEADER = 'x-fabrika-rollout-key'
const MAX_BYTES = 16_384

export interface ZeropsCandidateKernel {
	readonly datasetId: string
	readonly revisionId: string
	readonly generation: string
	readonly executionFence: number
	readonly definitionDigest: string
}

export interface ZeropsCandidateEnrollment {
	readonly registrationId: string
	readonly appId: string
	readonly env: string
	readonly datasetId: string
	readonly revisionId: string
	readonly actionId: string
	readonly constraintsDigest: string
	readonly actionModelDigest: string
	readonly iamGeneration: string
	readonly enabled: true
}

export interface ZeropsCandidateIdentity {
	readonly appId: string
	readonly env: string
	readonly repository: { readonly owner: string; readonly name: string }
	readonly sourceIdentity: ZeropsRuntimeRoleSourceIdentity
	readonly sourceDescriptorSha256: string
	readonly allocationSha256: string
	readonly trustedProjectId: string
	readonly executionProjectId: string
	readonly trustedServiceId: string
	readonly postgresServiceId: string
	readonly generatedServiceId: string
	readonly trustedHostname: string
	readonly generatedHostname: string
	readonly trustedVersionId: string
	readonly generatedVersionId: string
}

export interface ZeropsCandidateProof {
	readonly revision: string
	readonly datasetId: string
	readonly actionModelDigest: string
	readonly iamGeneration: string
	readonly trustedVersion: string
	readonly generatedVersion: string
	readonly kernelHealthy: true
	readonly generatedHealthy: true
	readonly registrationEnabled: true
}

export interface ZeropsCandidateReceipt {
	readonly candidate: ZeropsCandidateIdentity
	readonly kernel: ZeropsCandidateKernel
	readonly enrollment: ZeropsCandidateEnrollment
	readonly challenge: string
	readonly proof: ZeropsCandidateProof
}

export interface ZeropsCandidateRegistration {
	readonly placement: ZeropsRuntimeRolePlacementBinding
	readonly kernel: ZeropsCandidateKernel
	readonly enrollment: ZeropsCandidateEnrollment
}

export interface ZeropsPrivateProbeHttp {
	readonly projectId: string
	/** Same private rollout credential/header as the native CF candidate receipt endpoint. */
	readonly key: string
	fetch(request: Request): Promise<Response>
}

export interface ZeropsCandidateRuntimeProbe {
	inspectEnrollment(signal: AbortSignal): Promise<ZeropsCandidateEnrollment>
	runReadOnlyHealth(challenge: string, signal: AbortSignal): Promise<{
		readonly challenge: string
		readonly kernel: ZeropsCandidateKernel
		readonly proof: ZeropsCandidateProof
	}>
}

function refused(): never {
	throw new Error('zerops: candidate verification refused or outcome unknown')
}
function digest(value: unknown): string {
	if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) refused()
	return value
}
function same(left: unknown, right: unknown): boolean {
	return JSON.stringify(left) === JSON.stringify(right)
}

export function parseZeropsCandidateKernel(value: unknown): ZeropsCandidateKernel {
	const raw = placementObject(value, ['datasetId', 'revisionId', 'generation', 'executionFence', 'definitionDigest'])
	const executionFence = raw['executionFence']
	if (typeof executionFence !== 'number' || !Number.isSafeInteger(executionFence) || executionFence < 1 || executionFence > 2147483647) refused()
	return {
		datasetId: placementIdentifier(raw['datasetId']),
		revisionId: placementIdentifier(raw['revisionId']),
		generation: digest(raw['generation']),
		executionFence,
		definitionDigest: digest(raw['definitionDigest']),
	}
}

export function parseZeropsCandidateEnrollment(value: unknown): ZeropsCandidateEnrollment {
	const raw = placementObject(value, [
		'registrationId',
		'appId',
		'env',
		'datasetId',
		'revisionId',
		'actionId',
		'constraintsDigest',
		'actionModelDigest',
		'iamGeneration',
		'enabled',
	])
	if (raw['enabled'] !== true) refused()
	return {
		registrationId: placementIdentifier(raw['registrationId']),
		appId: placementIdentifier(raw['appId']),
		env: placementIdentifier(raw['env']),
		datasetId: placementIdentifier(raw['datasetId']),
		revisionId: placementIdentifier(raw['revisionId']),
		actionId: placementIdentifier(raw['actionId']),
		constraintsDigest: digest(raw['constraintsDigest']),
		actionModelDigest: digest(raw['actionModelDigest']),
		iamGeneration: digest(raw['iamGeneration']),
		enabled: true,
	}
}

export function parseZeropsCandidateIdentity(value: unknown): ZeropsCandidateIdentity {
	const raw = placementObject(value, [
		'appId',
		'env',
		'repository',
		'sourceIdentity',
		'sourceDescriptorSha256',
		'allocationSha256',
		'trustedProjectId',
		'executionProjectId',
		'trustedServiceId',
		'postgresServiceId',
		'generatedServiceId',
		'trustedHostname',
		'generatedHostname',
		'trustedVersionId',
		'generatedVersionId',
	])
	const repository = placementObject(raw['repository'], ['owner', 'name']),
		sourceIdentity = parseZeropsRuntimeRoleSourceIdentity(raw['sourceIdentity'])
	const trustedHostname = placementIdentifier(raw['trustedHostname']), generatedHostname = placementIdentifier(raw['generatedHostname'])
	if (!/^[a-z0-9]{1,25}$/.test(trustedHostname) || !/^[a-z0-9]{1,25}$/.test(generatedHostname) || trustedHostname === generatedHostname) refused()
	const result = {
		appId: placementIdentifier(raw['appId']),
		env: placementIdentifier(raw['env']),
		repository: { owner: placementIdentifier(repository['owner']), name: placementIdentifier(repository['name']) },
		sourceIdentity,
		sourceDescriptorSha256: digest(raw['sourceDescriptorSha256']),
		allocationSha256: digest(raw['allocationSha256']),
		trustedProjectId: placementIdentifier(raw['trustedProjectId']),
		executionProjectId: placementIdentifier(raw['executionProjectId']),
		trustedServiceId: placementIdentifier(raw['trustedServiceId']),
		postgresServiceId: placementIdentifier(raw['postgresServiceId']),
		generatedServiceId: placementIdentifier(raw['generatedServiceId']),
		trustedHostname,
		generatedHostname,
		trustedVersionId: placementIdentifier(raw['trustedVersionId']),
		generatedVersionId: placementIdentifier(raw['generatedVersionId']),
	}
	if (result.trustedProjectId === result.executionProjectId || result.trustedServiceId === result.generatedServiceId) refused()
	return result
}

export function zeropsCandidateProof(
	candidate: ZeropsCandidateIdentity,
	kernel: ZeropsCandidateKernel,
	enrollment: ZeropsCandidateEnrollment,
): ZeropsCandidateProof {
	return {
		revision: kernel.revisionId,
		datasetId: kernel.datasetId,
		actionModelDigest: kernel.definitionDigest,
		iamGeneration: enrollment.iamGeneration,
		trustedVersion: candidate.trustedVersionId,
		generatedVersion: candidate.generatedVersionId,
		kernelHealthy: true,
		generatedHealthy: true,
		registrationEnabled: true,
	}
}

export function parseZeropsCandidateReceipt(value: unknown): ZeropsCandidateReceipt {
	const raw = placementObject(value, ['candidate', 'kernel', 'enrollment', 'challenge', 'proof'])
	const candidate = parseZeropsCandidateIdentity(raw['candidate']),
		kernel = parseZeropsCandidateKernel(raw['kernel']),
		enrollment = parseZeropsCandidateEnrollment(raw['enrollment'])
	const challenge = raw['challenge']
	if (typeof challenge !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(challenge)) refused()
	const proof = placementObject(raw['proof'], [
		'revision',
		'datasetId',
		'actionModelDigest',
		'iamGeneration',
		'trustedVersion',
		'generatedVersion',
		'kernelHealthy',
		'generatedHealthy',
		'registrationEnabled',
	])
	const expected = zeropsCandidateProof(candidate, kernel, enrollment)
	if (Object.entries(expected).some(([key, value]) => proof[key] !== value)) refused()
	validateBinding(candidate, kernel, enrollment)
	return { candidate, kernel, enrollment, challenge, proof: expected }
}

function validateBinding(candidate: ZeropsCandidateIdentity, kernel: ZeropsCandidateKernel, enrollment: ZeropsCandidateEnrollment): void {
	if (
		enrollment.appId !== candidate.appId || enrollment.env !== candidate.env || enrollment.datasetId !== kernel.datasetId
		|| enrollment.revisionId !== kernel.revisionId || enrollment.actionModelDigest !== kernel.definitionDigest
	) refused()
}

async function wait<T>(signal: AbortSignal, call: () => Promise<T>): Promise<T> {
	signal.throwIfAborted()
	let abort = () => {}
	const stopped = new Promise<never>((_, reject) => {
		abort = () => reject(new Error('zerops: candidate probe stopped'))
		signal.addEventListener('abort', abort, { once: true })
	})
	try {
		const result = await Promise.race([call(), stopped])
		signal.throwIfAborted()
		return result
	} finally {
		signal.removeEventListener('abort', abort)
	}
}

async function json(request: Request | Response, signal: AbortSignal): Promise<unknown> {
	if (request.body === null) refused()
	const reader = request.body.getReader(), chunks: Uint8Array[] = []
	let size = 0
	try {
		for (;;) {
			const item = await wait(signal, () => reader.read())
			if (item.done) break
			size += item.value.byteLength
			if (size > MAX_BYTES) refused()
			chunks.push(item.value)
		}
		const bytes = new Uint8Array(size)
		let offset = 0
		for (const chunk of chunks) {
			bytes.set(chunk, offset)
			offset += chunk.byteLength
		}
		return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
	} finally {
		void reader.cancel().catch(() => {})
		reader.releaseLock()
	}
}

async function key(expected: string, supplied: string | null): Promise<void> {
	if (supplied === null) refused()
	const expectedBytes = new TextEncoder().encode(expected), suppliedBytes = new TextEncoder().encode(supplied)
	if (expectedBytes.byteLength < 32 || expectedBytes.byteLength > 4096 || suppliedBytes.byteLength < 32 || suppliedBytes.byteLength > 4096) refused()
	const [left, right] = await Promise.all([expectedBytes, suppliedBytes].map(value => crypto.subtle.digest('SHA-256', value)))
	if (left === undefined || right === undefined) refused()
	const a = new Uint8Array(left), b = new Uint8Array(right)
	let difference = 0
	for (let i = 0; i < a.length; i++) difference |= (a[i] ?? 0) ^ (b[i] ?? 0)
	if (difference !== 0) refused()
}

export function createZeropsCandidateVerifier(options: {
	readonly api: Pick<ZeropsApi, 'getService' | 'getAppVersion'>
	readonly privateProbeHttp: ZeropsPrivateProbeHttp
	readonly resolveRegistration: (input: Parameters<ZeropsRuntimePlacementOptions['probe']>[0]) => Promise<ZeropsCandidateRegistration>
}): {
	readonly probe: ZeropsRuntimePlacementOptions['probe']
	verifyCandidate(input: Parameters<ZeropsRuntimePlacementOptions['probe']>[0]): Promise<ZeropsCandidateReceipt>
} {
	const bridge = { ...options.privateProbeHttp, fetch: options.privateProbeHttp.fetch.bind(options.privateProbeHttp) }
	const verifyCandidate = async (input: Parameters<ZeropsRuntimePlacementOptions['probe']>[0]): Promise<ZeropsCandidateReceipt> => {
		try {
			const signal = AbortSignal.any([input.signal, AbortSignal.timeout(30_000)])
			const plan = structuredClone(input.plan), state = structuredClone(input.state)
			const registration = await wait(signal, () => options.resolveRegistration({ plan, state, signal }))
			const binding = parseZeropsRuntimeRolePlacementBinding(registration.placement), allocation = binding.allocation
			if (
				binding.appId !== plan.appId || binding.env !== plan.env || !same(binding.repository, plan.repository)
				|| !same(zeropsRuntimePlacementSourceIdentity(binding), plan.sourceIdentity)
				|| binding.sourceDescriptorSha256 !== plan.sourceDescriptorSha256 || !same(allocation, plan.allocation)
				|| !same(binding.runtimeRoles, plan.runtimeRoles)
				|| bridge.projectId !== binding.trustedProjectId || state.trustedProjectId !== binding.trustedProjectId
				|| state.executionProjectId !== binding.executionProjectId
				|| state.trustedServiceId !== allocation.trustedServiceId || state.generatedServiceId !== allocation.generatedServiceId
				|| state.postgresServiceId !== allocation.postgresServiceId
			) refused()
			const trusted = allocation.request.document.services.filter(service => service['hostname'] === binding.runtimeRoles.trusted)
			if (trusted.length !== 1 || trusted[0]?.['type'] !== 'alpine/bun@1.3' || trusted[0]?.['enableSubdomainAccess'] === true) refused()
			const candidate = parseZeropsCandidateIdentity({
				appId: binding.appId,
				env: binding.env,
				repository: binding.repository,
				sourceIdentity: zeropsRuntimePlacementSourceIdentity(binding),
				sourceDescriptorSha256: binding.sourceDescriptorSha256,
				allocationSha256: zeropsRuntimeAllocationSha256(allocation),
				trustedProjectId: binding.trustedProjectId,
				executionProjectId: binding.executionProjectId,
				trustedServiceId: allocation.trustedServiceId,
				postgresServiceId: allocation.postgresServiceId,
				generatedServiceId: allocation.generatedServiceId,
				trustedHostname: trusted[0]?.['hostname'],
				generatedHostname: allocation.request.roles.generated,
				trustedVersionId: state.trustedVersionId,
				generatedVersionId: state.generatedVersionId,
			})
			const kernel = parseZeropsCandidateKernel(registration.kernel), enrollment = parseZeropsCandidateEnrollment(registration.enrollment)
			if (
				kernel.revisionId !== binding.runtimeRoles.revisionId || candidate.allocationSha256 !== plan.runtimeRoles.allocationSha256
				|| candidate.trustedVersionId === allocation.trustedEmptyVersionId || candidate.generatedVersionId === allocation.bootstrapVersionId
			) refused()
			validateBinding(candidate, kernel, enrollment)
			const live = async () => {
				for (const role of ['trusted', 'generated']) {
					const serviceId = role === 'trusted' ? candidate.trustedServiceId : candidate.generatedServiceId
					const projectId = role === 'trusted' ? candidate.trustedProjectId : candidate.executionProjectId
					const hostname = role === 'trusted' ? candidate.trustedHostname : candidate.generatedHostname
					const versionId = role === 'trusted' ? candidate.trustedVersionId : candidate.generatedVersionId
					const service = await wait(signal, () => options.api.getService({ serviceId, signal }))
					const version = await wait(signal, () => options.api.getAppVersion({ appVersionId: versionId, signal }))
					if (
						service.id !== serviceId || service.projectId !== projectId || service.name !== hostname || service.status !== 'ACTIVE'
						|| service.activeAppVersionId !== versionId || (role === 'trusted' && service.subdomainAccess !== false)
						|| version.id !== versionId || version.serviceStackId !== serviceId || version.projectId !== projectId || version.status !== 'ACTIVE'
					) refused()
				}
			}
			await key(bridge.key, bridge.key)
			await live()
			const challenge = crypto.randomUUID()
			const response = await wait(signal, () =>
				bridge.fetch(
					new Request(`http://${candidate.trustedHostname}:8080${ZEROPS_CANDIDATE_PROBE_PATH}`, {
						method: 'POST',
						redirect: 'error',
						signal,
						headers: { 'content-type': 'application/json', [KEY_HEADER]: bridge.key },
						body: JSON.stringify({ candidate, kernel, enrollment, challenge }),
					}),
				))
			if (response.status !== 200 || response.headers.get('content-type')?.split(';')[0] !== 'application/json') {
				void response.body?.cancel().catch(() => {})
				refused()
			}
			const result = parseZeropsCandidateReceipt(await json(response, signal))
			if (!same(result.candidate, candidate) || !same(result.kernel, kernel) || !same(result.enrollment, enrollment) || result.challenge !== challenge) {
				refused()
			}
			await live()
			signal.throwIfAborted()
			return result
		} catch {
			return refused()
		}
	}
	return {
		verifyCandidate,
		async probe(input) {
			const result = await verifyCandidate(input)
			return {
				state: 'healthy',
				revisionId: result.kernel.revisionId,
				trustedVersionId: result.candidate.trustedVersionId,
				generatedVersionId: result.candidate.generatedVersionId,
				dataInvocationOnly: true,
				dataRequiresCapability: true,
				generatedForwardsUserAuthority: false,
			}
		},
	}
}

/** Mounted only by the trusted compiler wrapper on the private project listener. */
export function createZeropsCandidateProbeHandler(options: {
	readonly privateProbeHttp: { readonly key: string }
	readonly candidate: ZeropsCandidateIdentity
	readonly kernel: ZeropsCandidateKernel
	readonly enrollment: ZeropsCandidateEnrollment
	readonly database: { prepare(text: string): { bind(...values: unknown[]): { first<T>(): Promise<T | null> } } }
	readonly runtime: ZeropsCandidateRuntimeProbe
}): { fetch(request: Request): Promise<Response> } {
	const candidate = parseZeropsCandidateIdentity(options.candidate),
		kernel = parseZeropsCandidateKernel(options.kernel),
		enrollment = parseZeropsCandidateEnrollment(options.enrollment)
	const credential = options.privateProbeHttp.key
	validateBinding(candidate, kernel, enrollment)
	return {
		async fetch(request) {
			try {
				const signal = AbortSignal.any([request.signal, AbortSignal.timeout(30_000)])
				await key(credential, request.headers.get(KEY_HEADER))
				const url = new URL(request.url)
				if (
					url.origin !== `http://${candidate.trustedHostname}:8080` || url.pathname !== ZEROPS_CANDIDATE_PROBE_PATH || url.search || url.hash
					|| request.method !== 'POST' || request.headers.get('content-type')?.split(';')[0] !== 'application/json'
				) refused()
				const raw = placementObject(await json(request, signal), ['candidate', 'kernel', 'enrollment', 'challenge'])
				const input = parseZeropsCandidateReceipt({ ...raw, proof: zeropsCandidateProof(candidate, kernel, enrollment) })
				if (!same(input.candidate, candidate) || !same(input.kernel, kernel) || !same(input.enrollment, enrollment)) refused()
				const inspect = async () => {
					const row = placementObject(
						await wait(signal, () =>
							options.database.prepare(`SELECT s.dataset_id, s.active_revision, s.generation, s.execution_fence, d.definition_digest
FROM data_dataset_state s JOIN data_definitions d ON d.dataset_id = s.dataset_id AND d.revision_id = s.active_revision AND d.generation = s.generation
WHERE s.dataset_id = ?`).bind(kernel.datasetId).first<unknown>()),
						['dataset_id', 'active_revision', 'generation', 'execution_fence', 'definition_digest'],
					)
					if (
						row['dataset_id'] !== kernel.datasetId || row['active_revision'] !== kernel.revisionId || row['generation'] !== kernel.generation
						|| row['execution_fence'] !== kernel.executionFence || row['definition_digest'] !== kernel.definitionDigest
						|| !same(parseZeropsCandidateEnrollment(await wait(signal, () => options.runtime.inspectEnrollment(signal))), enrollment)
					) refused()
				}
				await inspect()
				const health = placementObject(await wait(signal, () => options.runtime.runReadOnlyHealth(input.challenge, signal)), [
					'challenge',
					'kernel',
					'proof',
				])
				const result = parseZeropsCandidateReceipt({
					candidate,
					kernel: health['kernel'],
					enrollment,
					challenge: health['challenge'],
					proof: health['proof'],
				})
				if (result.challenge !== input.challenge || !same(result.kernel, kernel)) refused()
				await inspect()
				signal.throwIfAborted()
				return Response.json(result, { headers: { 'cache-control': 'no-store' } })
			} catch {
				return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } })
			}
		},
	}
}
