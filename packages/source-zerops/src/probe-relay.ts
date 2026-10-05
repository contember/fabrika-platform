import {
	parseProxyArtifactProof,
	parseZeropsCandidateEnrollment,
	parseZeropsCandidateIdentity,
	parseZeropsCandidateKernel,
	parseZeropsCandidateReceipt,
	PROXY_ARTIFACT_MAX_BYTES,
	PROXY_ARTIFACT_PATH,
	ZEROPS_CANDIDATE_PROBE_PATH,
	zeropsRuntimePlacementSourceIdentity,
} from '@fabrika/provider-zerops'
import type { ZeropsApi, ZeropsPrivateProbeHttp } from '@fabrika/provider-zerops'
import { ZEROPS_PROXY_ARTIFACT_INSPECT_PATH } from '@fabrika/provider-zerops/proxy-artifact-inspector'
import { createHash, timingSafeEqual } from 'node:crypto'
import { sourceAbortable } from './kernel-repository'
import { mutationObject } from './mutation-codecs'
import { SourceMutationError } from './mutation-store'
import type { createZeropsRuntimeCandidateRegistry } from './prepared-candidate'
import type { ZeropsPreparedSelectionCandidate } from './prepared-candidate'
import { readSourcePrivateJson, sourcePrivateKeyDigest, sourcePrivateOrigin, sourcePrivateResponse } from './private-http'

export const ZEROPS_SOURCE_PROBE_RELAY_PATH = '/private/zerops/candidate-probe'
export const ZEROPS_SOURCE_PROXY_HEALTH_PATH = '/private/zerops/proxy-health'
export const ZEROPS_SOURCE_PROXY_ARTIFACT_PATH = '/private/zerops/proxy-artifact'
export const ZEROPS_SOURCE_PROXY_ARTIFACT_ORIGIN_PATH = '/private/zerops/proxy-artifact-origin'
export interface ZeropsSourceProxyBinding {
	readonly namespaceId: string
	readonly projectId: string
	readonly proxyServiceId: string
	readonly proxyHostname: string
}
const MAX_BYTES = 16 * 1024
type ProbeApi = Pick<ZeropsApi, 'getService' | 'getAppVersion'>
export type ZeropsSourceProbeFetch = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => Promise<Response>

async function verifySourceDeployment(api: ProbeApi, sourceServiceId: string, projectId: string, signal: AbortSignal): Promise<string> {
	const source = await api.getService({ serviceId: sourceServiceId, signal })
	if (source.id !== sourceServiceId || source.projectId !== projectId || source.status !== 'ACTIVE' || !source.activeAppVersionId) {
		throw new SourceMutationError('forbidden')
	}
	const version = await api.getAppVersion({ appVersionId: source.activeAppVersionId, signal })
	if (
		version.id !== source.activeAppVersionId || version.serviceStackId !== sourceServiceId || version.projectId !== projectId
		|| version.status !== 'ACTIVE'
	) throw new SourceMutationError('forbidden')
	return source.activeAppVersionId
}

export function attachZeropsSourceProbeRelay(source: { fetch(request: Request): Promise<Response> }, options: {
	readonly api: ProbeApi
	readonly registry: ReturnType<typeof createZeropsRuntimeCandidateRegistry>
	readonly sourceServiceId: string
	readonly projectId: string
	readonly relayKey: string
	readonly candidateProbeKey: string
	readonly otherPrivateKeys: readonly string[]
	readonly fetch?: (request: Request) => Promise<Response>
	readonly proxyBindings?: readonly ZeropsSourceProxyBinding[]
	readonly resolveProxyArtifactInspector?: (binding: ZeropsSourceProxyBinding, signal: AbortSignal) => Promise<ZeropsPreparedSelectionCandidate>
}): { fetch(request: Request): Promise<Response> } {
	const expected = sourcePrivateKeyDigest(options.relayKey)
	if ([options.candidateProbeKey, ...options.otherPrivateKeys].some(key => timingSafeEqual(expected, sourcePrivateKeyDigest(key)))) {
		throw new Error('Source probe relay requires a separate key')
	}
	return {
		async fetch(request) {
			const url = new URL(request.url)
			if (
				![ZEROPS_SOURCE_PROBE_RELAY_PATH, ZEROPS_SOURCE_PROXY_HEALTH_PATH, ZEROPS_SOURCE_PROXY_ARTIFACT_ORIGIN_PATH, ZEROPS_SOURCE_PROXY_ARTIFACT_PATH]
					.includes(url.pathname)
			) return source.fetch(request)
			const authorization = request.headers.get('authorization') ?? ''
			const presented = createHash('sha256').update(authorization.startsWith('Bearer ') ? authorization.slice(7) : '').digest()
			if (!timingSafeEqual(expected, presented)) return sourcePrivateResponse({ error: { code: 'forbidden' } }, MAX_BYTES, 401)
			const signal = AbortSignal.any([request.signal, AbortSignal.timeout(30_000)])
			try {
				if (
					url.search || request.method !== 'POST' || request.headers.get('content-type')?.split(';')[0]?.trim() !== 'application/json'
				) throw new SourceMutationError('refused')
				if (url.pathname !== ZEROPS_SOURCE_PROBE_RELAY_PATH) {
					const raw = mutationObject(
						await readSourcePrivateJson(request.body, signal, MAX_BYTES),
						url.pathname === ZEROPS_SOURCE_PROXY_HEALTH_PATH
							? ['namespaceId', 'proxyServiceId', 'proxyVersionId']
							: ['namespaceId', 'projectId', 'proxyServiceId', 'proxyVersionId'],
					)
					const bindings = options.proxyBindings?.filter(binding => binding.namespaceId === raw['namespaceId']) ?? []
					const binding = bindings.length === 1 ? bindings[0] : undefined, proxyVersionId = raw['proxyVersionId']
					if (
						!binding || binding.projectId !== options.projectId || binding.proxyServiceId !== raw['proxyServiceId']
						|| !/^[a-z0-9]{1,25}$/.test(binding.proxyHostname) || typeof proxyVersionId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(proxyVersionId)
					) throw new SourceMutationError('forbidden')
					if (url.pathname === ZEROPS_SOURCE_PROXY_ARTIFACT_ORIGIN_PATH && raw['projectId'] !== binding.projectId) {
						throw new SourceMutationError('forbidden')
					}
					let sourceVersionId: string | undefined
					const verify = async () => {
						const observedSourceVersion = await verifySourceDeployment(options.api, options.sourceServiceId, options.projectId, signal)
						if (sourceVersionId !== undefined && sourceVersionId !== observedSourceVersion) throw new SourceMutationError('conflict')
						sourceVersionId = observedSourceVersion
						const proxy = await options.api.getService({ serviceId: binding.proxyServiceId, signal })
						const version = await options.api.getAppVersion({ appVersionId: proxyVersionId, signal })
						if (
							proxy.id !== binding.proxyServiceId || proxy.projectId !== binding.projectId || proxy.name !== binding.proxyHostname
							|| proxy.status !== 'ACTIVE'
							|| proxy.activeAppVersionId !== proxyVersionId || version.id !== proxyVersionId || version.projectId !== binding.projectId
							|| version.serviceStackId !== binding.proxyServiceId || version.status !== 'ACTIVE'
						) throw new SourceMutationError('forbidden')
					}
					await verify()
					if (url.pathname === ZEROPS_SOURCE_PROXY_ARTIFACT_PATH || url.pathname === ZEROPS_SOURCE_PROXY_ARTIFACT_ORIGIN_PATH) {
						if (raw['projectId'] !== binding.projectId || !options.resolveProxyArtifactInspector) throw new SourceMutationError('forbidden')
						const recorded = await options.resolveProxyArtifactInspector(binding, signal), placement = recorded.placement
						if (placement.trustedProjectId !== binding.projectId || placement.allocation.request.proxyServiceId !== binding.proxyServiceId) {
							throw new SourceMutationError('forbidden')
						}
						const verifyInspector = async () => {
							const trusted = await options.api.getService({ serviceId: placement.allocation.trustedServiceId, signal })
							const version = await options.api.getAppVersion({ appVersionId: recorded.trustedVersionId, signal })
							if (
								trusted.id !== placement.allocation.trustedServiceId || trusted.name !== placement.runtimeRoles.trusted
								|| trusted.projectId !== binding.projectId
								|| trusted.status !== 'ACTIVE' || trusted.subdomainAccess !== false || trusted.activeAppVersionId !== recorded.trustedVersionId
								|| version.id !== recorded.trustedVersionId || version.serviceStackId !== trusted.id || version.projectId !== binding.projectId
								|| version.status !== 'ACTIVE'
							) throw new SourceMutationError('forbidden')
							const live = await options.resolveProxyArtifactInspector?.(binding, signal)
							if (JSON.stringify(live) !== JSON.stringify(recorded)) throw new SourceMutationError('conflict')
						}
						await verifyInspector()
						if (url.pathname === ZEROPS_SOURCE_PROXY_ARTIFACT_PATH) {
							const response = await sourceAbortable(
								(options.fetch ?? fetch)(
									new Request(`http://${placement.runtimeRoles.trusted}:8080${ZEROPS_PROXY_ARTIFACT_INSPECT_PATH}`, {
										method: 'POST',
										redirect: 'error',
										signal,
										headers: { 'content-type': 'application/json', 'x-fabrika-rollout-key': options.candidateProbeKey },
										body: JSON.stringify({
											namespaceId: binding.namespaceId,
											projectId: binding.projectId,
											proxyServiceId: binding.proxyServiceId,
											proxyVersionId,
										}),
									}),
								),
								signal,
							)
							if (response.status !== 200 || response.redirected) {
								void response.body?.cancel()
								throw new SourceMutationError('unavailable')
							}
							const proof = parseProxyArtifactProof(await readSourcePrivateJson(response.body, signal, PROXY_ARTIFACT_MAX_BYTES))
							if (!proof) throw new SourceMutationError('refused')
							await verifyInspector()
							await verify()
							return sourcePrivateResponse({
								sourceServiceId: options.sourceServiceId,
								projectId: binding.projectId,
								namespaceId: binding.namespaceId,
								proxyServiceId: binding.proxyServiceId,
								proxyVersionId,
								proof,
							}, PROXY_ARTIFACT_MAX_BYTES + MAX_BYTES)
						}
						await verify()
					}
					if (url.pathname === ZEROPS_SOURCE_PROXY_ARTIFACT_ORIGIN_PATH) {
						return sourcePrivateResponse({
							sourceServiceId: options.sourceServiceId,
							projectId: binding.projectId,
							namespaceId: binding.namespaceId,
							proxyServiceId: binding.proxyServiceId,
							proxyVersionId,
							origin: `http://${binding.proxyHostname}:8081`,
						}, MAX_BYTES)
					}
					const response = await sourceAbortable(
						(options.fetch ?? fetch)(new Request(`http://${binding.proxyHostname}:8081/healthz`, { redirect: 'error', signal })),
						signal,
					)
					if (response.status !== 200 || response.body === null) {
						void response.body?.cancel()
						throw new SourceMutationError('unavailable')
					}
					const reader = response.body.getReader(), chunks: Uint8Array[] = []
					let size = 0
					try {
						for (;;) {
							const chunk = await sourceAbortable(reader.read(), signal)
							if (chunk.done) break
							size += chunk.value.byteLength
							if (size > 16) throw new SourceMutationError('refused')
							chunks.push(chunk.value)
						}
						if (new TextDecoder().decode(Buffer.concat(chunks)) !== 'ok') throw new SourceMutationError('unavailable')
					} finally {
						void reader.cancel().catch(() => {})
						reader.releaseLock()
					}
					await verify()
					return sourcePrivateResponse({
						sourceServiceId: options.sourceServiceId,
						projectId: options.projectId,
						namespaceId: binding.namespaceId,
						proxyServiceId: binding.proxyServiceId,
						proxyVersionId,
						healthy: true,
					}, MAX_BYTES)
				}
				const raw = mutationObject(await readSourcePrivateJson(request.body, signal, MAX_BYTES), ['candidate', 'kernel', 'enrollment', 'challenge'])
				const candidate = parseZeropsCandidateIdentity(raw['candidate']),
					kernel = parseZeropsCandidateKernel(raw['kernel']),
					enrollment = parseZeropsCandidateEnrollment(raw['enrollment'])
				const challenge = raw['challenge']
				if (
					typeof challenge !== 'string' || !/^[a-f0-9-]{36}$/.test(challenge) || candidate.trustedProjectId !== options.projectId
				) throw new SourceMutationError('forbidden')
				const input = await options.registry.resolveProbeInputForSource(candidate.sourceIdentity, candidate.allocationSha256, signal)
				const registration = await options.registry.resolveProbeRegistration(input), placement = registration.placement, allocated = placement.allocation
				if (
					JSON.stringify(candidate.sourceIdentity) !== JSON.stringify(zeropsRuntimePlacementSourceIdentity(placement))
					|| candidate.appId !== placement.appId || candidate.env !== placement.env
					|| JSON.stringify(candidate.repository) !== JSON.stringify(placement.repository)
					|| candidate.sourceDescriptorSha256 !== placement.sourceDescriptorSha256 || candidate.trustedProjectId !== placement.trustedProjectId
					|| candidate.executionProjectId !== placement.executionProjectId || candidate.trustedServiceId !== allocated.trustedServiceId
					|| candidate.generatedServiceId !== allocated.generatedServiceId || candidate.postgresServiceId !== allocated.postgresServiceId
					|| candidate.trustedHostname !== placement.runtimeRoles.trusted || candidate.generatedHostname !== placement.runtimeRoles.generated
					|| candidate.trustedVersionId !== input.state.trustedVersionId || candidate.generatedVersionId !== input.state.generatedVersionId
					|| JSON.stringify(kernel) !== JSON.stringify(registration.kernel) || JSON.stringify(enrollment) !== JSON.stringify(registration.enrollment)
				) throw new SourceMutationError('conflict')
				let sourceVersionId: string | undefined
				const verifyNative = async () => {
					const observedSourceVersion = await verifySourceDeployment(options.api, options.sourceServiceId, options.projectId, signal)
					if (sourceVersionId !== undefined && sourceVersionId !== observedSourceVersion) throw new SourceMutationError('conflict')
					sourceVersionId = observedSourceVersion
					for (const role of ['trusted', 'generated']) {
						const trusted = role === 'trusted', serviceId = trusted ? candidate.trustedServiceId : candidate.generatedServiceId
						const versionId = trusted ? candidate.trustedVersionId : candidate.generatedVersionId,
							projectId = trusted ? candidate.trustedProjectId : candidate.executionProjectId
						const service = await options.api.getService({ serviceId, signal }),
							version = await options.api.getAppVersion({ appVersionId: versionId, signal })
						if (
							service.id !== serviceId || service.projectId !== projectId || service.status !== 'ACTIVE' || service.activeAppVersionId !== versionId
							|| service.name !== (trusted ? candidate.trustedHostname : candidate.generatedHostname) || (trusted && service.subdomainAccess !== false)
							|| version.id !== versionId || version.serviceStackId !== serviceId || version.projectId !== projectId || version.status !== 'ACTIVE'
						) throw new SourceMutationError('forbidden')
					}
				}
				await verifyNative()
				const target = `http://${placement.runtimeRoles.trusted}:8080${ZEROPS_CANDIDATE_PROBE_PATH}`
				const result = await sourceAbortable(
					(options.fetch ?? fetch)(
						new Request(target, {
							method: 'POST',
							redirect: 'error',
							signal,
							headers: { 'content-type': 'application/json', 'x-fabrika-rollout-key': options.candidateProbeKey },
							body: JSON.stringify({ candidate, kernel, enrollment, challenge }),
						}),
					),
					signal,
				)
				if (!result.ok) {
					void result.body?.cancel()
					throw new SourceMutationError('unavailable')
				}
				const receipt = parseZeropsCandidateReceipt(await readSourcePrivateJson(result.body, signal, MAX_BYTES))
				if (
					receipt.challenge !== challenge || JSON.stringify(receipt.candidate) !== JSON.stringify(candidate)
					|| JSON.stringify(receipt.kernel) !== JSON.stringify(kernel)
					|| JSON.stringify(receipt.enrollment) !== JSON.stringify(enrollment)
				) throw new SourceMutationError('conflict')
				await verifyNative()
				const live = await options.registry.resolveProbeRegistration(input)
				if (JSON.stringify(live) !== JSON.stringify(registration)) throw new SourceMutationError('conflict')
				return sourcePrivateResponse({ sourceServiceId: options.sourceServiceId, projectId: options.projectId, receipt }, MAX_BYTES)
			} catch (error) {
				const code = signal.aborted ? 'unavailable' : error instanceof SourceMutationError ? error.code : 'refused'
				return sourcePrivateResponse(
					{ error: { code } },
					MAX_BYTES,
					code === 'forbidden' ? 403 : code === 'conflict' ? 409 : code === 'refused' ? 400 : 503,
				)
			}
		},
	}
}

export function createHttpZeropsSourceProxyArtifactBridge(options: {
	readonly api: ProbeApi
	readonly baseUrl: string
	readonly projectId: string
	readonly sourceServiceId: string
	readonly relayKey: string
	readonly namespaceId: string
	readonly proxyServiceId: string
	readonly proxyVersionId: string
	readonly fetch?: ZeropsSourceProbeFetch
}): {
	readonly resolvePrivateOrigin: (
		input: { readonly namespaceId: string; readonly projectId: string; readonly proxyServiceId: string },
		signal: AbortSignal,
	) => Promise<string>
	readonly fetch: ZeropsSourceProbeFetch
} {
	const origin = sourcePrivateOrigin(options.baseUrl)
	sourcePrivateKeyDigest(options.relayKey)
	const coordinates = {
		namespaceId: options.namespaceId,
		projectId: options.projectId,
		proxyServiceId: options.proxyServiceId,
		proxyVersionId: options.proxyVersionId,
	}
	const read = async (path: string, signal: AbortSignal) => {
		const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)])
		const sourceVersionId = await verifySourceDeployment(options.api, options.sourceServiceId, options.projectId, deadline)
		const response = await sourceAbortable(
			(options.fetch ?? fetch)(`${origin}${path}`, {
				method: 'POST',
				redirect: 'error',
				signal: deadline,
				headers: { authorization: `Bearer ${options.relayKey}`, 'content-type': 'application/json' },
				body: JSON.stringify(coordinates),
			}),
			deadline,
		)
		if (!response.ok) {
			void response.body?.cancel()
			throw new SourceMutationError('unavailable')
		}
		const raw = mutationObject(await readSourcePrivateJson(response.body, deadline, PROXY_ARTIFACT_MAX_BYTES + MAX_BYTES), [
			'sourceServiceId',
			'projectId',
			'namespaceId',
			'proxyServiceId',
			'proxyVersionId',
			path === ZEROPS_SOURCE_PROXY_ARTIFACT_ORIGIN_PATH ? 'origin' : 'proof',
		])
		if (
			raw['sourceServiceId'] !== options.sourceServiceId || raw['projectId'] !== options.projectId || raw['namespaceId'] !== options.namespaceId
			|| raw['proxyServiceId'] !== options.proxyServiceId || raw['proxyVersionId'] !== options.proxyVersionId
		) throw new SourceMutationError('forbidden')
		if (await verifySourceDeployment(options.api, options.sourceServiceId, options.projectId, deadline) !== sourceVersionId) {
			throw new SourceMutationError('conflict')
		}
		return raw
	}
	const resolvePrivateOrigin = async (
		input: { readonly namespaceId: string; readonly projectId: string; readonly proxyServiceId: string },
		signal: AbortSignal,
	) => {
		if (input.namespaceId !== options.namespaceId || input.projectId !== options.projectId || input.proxyServiceId !== options.proxyServiceId) {
			throw new SourceMutationError('forbidden')
		}
		const raw = await read(ZEROPS_SOURCE_PROXY_ARTIFACT_ORIGIN_PATH, signal)
		if (typeof raw['origin'] !== 'string') throw new SourceMutationError('refused')
		const privateOrigin = new URL(raw['origin'])
		if (
			privateOrigin.protocol !== 'http:' || privateOrigin.port !== '8081' || privateOrigin.pathname !== '/' || privateOrigin.username
			|| privateOrigin.password
			|| privateOrigin.search || privateOrigin.hash || !/^[a-z0-9]{1,25}$/.test(privateOrigin.hostname)
		) throw new SourceMutationError('forbidden')
		const service = await options.api.getService({ serviceId: options.proxyServiceId, signal }),
			version = await options.api.getAppVersion({ appVersionId: options.proxyVersionId, signal })
		if (
			service.id !== options.proxyServiceId || service.projectId !== options.projectId || service.name !== privateOrigin.hostname
			|| service.status !== 'ACTIVE'
			|| service.activeAppVersionId !== options.proxyVersionId || version.id !== options.proxyVersionId
			|| version.serviceStackId !== options.proxyServiceId
			|| version.projectId !== options.projectId || version.status !== 'ACTIVE'
		) throw new SourceMutationError('forbidden')
		return privateOrigin.origin
	}
	return {
		resolvePrivateOrigin,
		fetch: async (input, init) => {
			const request = new Request(input, init)
			const privateOrigin = await resolvePrivateOrigin(coordinates, request.signal)
			if (
				request.method !== 'GET' || request.url !== `${privateOrigin}${PROXY_ARTIFACT_PATH}` || request.redirect !== 'error'
			) throw new SourceMutationError('forbidden')
			const raw = await read(ZEROPS_SOURCE_PROXY_ARTIFACT_PATH, request.signal)
			await resolvePrivateOrigin(coordinates, request.signal)
			const proof = parseProxyArtifactProof(raw['proof'])
			if (!proof) throw new SourceMutationError('refused')
			return sourcePrivateResponse(proof, PROXY_ARTIFACT_MAX_BYTES)
		},
	}
}

export function createHttpZeropsSourceProxyHealthProbe(options: {
	readonly api: ProbeApi
	readonly baseUrl: string
	readonly projectId: string
	readonly sourceServiceId: string
	readonly relayKey: string
	readonly fetch?: (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => Promise<Response>
}) {
	const origin = sourcePrivateOrigin(options.baseUrl)
	sourcePrivateKeyDigest(options.relayKey)
	return {
		async probe(input: { readonly namespaceId: string; readonly proxyServiceId: string; readonly proxyVersionId: string }, signal: AbortSignal) {
			const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)])
			const sourceVersionId = await verifySourceDeployment(options.api, options.sourceServiceId, options.projectId, deadline)
			const response = await sourceAbortable(
				(options.fetch ?? fetch)(`${origin}${ZEROPS_SOURCE_PROXY_HEALTH_PATH}`, {
					method: 'POST',
					redirect: 'error',
					signal: deadline,
					headers: { authorization: `Bearer ${options.relayKey}`, 'content-type': 'application/json' },
					body: JSON.stringify(input),
				}),
				deadline,
			)
			if (!response.ok) {
				void response.body?.cancel()
				throw new SourceMutationError('unavailable')
			}
			const raw = mutationObject(await readSourcePrivateJson(response.body, deadline, MAX_BYTES), [
				'sourceServiceId',
				'projectId',
				'namespaceId',
				'proxyServiceId',
				'proxyVersionId',
				'healthy',
			])
			if (
				raw['sourceServiceId'] !== options.sourceServiceId || raw['projectId'] !== options.projectId || raw['namespaceId'] !== input.namespaceId
				|| raw['proxyServiceId'] !== input.proxyServiceId || raw['proxyVersionId'] !== input.proxyVersionId || raw['healthy'] !== true
			) throw new SourceMutationError('forbidden')
			if (await verifySourceDeployment(options.api, options.sourceServiceId, options.projectId, deadline) !== sourceVersionId) {
				throw new SourceMutationError('conflict')
			}
			return { sourceServiceId: options.sourceServiceId, projectId: options.projectId, ...input, healthy: true }
		},
	}
}

export function createHttpZeropsSourceProbeBridge(options: {
	readonly api: ProbeApi
	readonly baseUrl: string
	readonly projectId: string
	readonly sourceServiceId: string
	readonly relayKey: string
	readonly candidateProbeKey: string
	readonly fetch?: (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => Promise<Response>
}): ZeropsPrivateProbeHttp {
	const origin = sourcePrivateOrigin(options.baseUrl)
	sourcePrivateKeyDigest(options.relayKey)
	return {
		projectId: options.projectId,
		key: options.candidateProbeKey,
		async fetch(request) {
			const signal = AbortSignal.any([request.signal, AbortSignal.timeout(30_000)])
			const raw = mutationObject(await readSourcePrivateJson(request.body, signal, MAX_BYTES), ['candidate', 'kernel', 'enrollment', 'challenge'])
			const candidate = parseZeropsCandidateIdentity(raw['candidate'])
			if (
				request.method !== 'POST' || request.url !== `http://${candidate.trustedHostname}:8080${ZEROPS_CANDIDATE_PROBE_PATH}`
				|| candidate.trustedProjectId !== options.projectId || request.headers.get('x-fabrika-rollout-key') !== options.candidateProbeKey
			) throw new SourceMutationError('forbidden')
			const sourceVersionId = await verifySourceDeployment(options.api, options.sourceServiceId, options.projectId, signal)
			const response = await sourceAbortable(
				(options.fetch ?? fetch)(`${origin}${ZEROPS_SOURCE_PROBE_RELAY_PATH}`, {
					method: 'POST',
					redirect: 'error',
					signal,
					headers: { authorization: `Bearer ${options.relayKey}`, 'content-type': 'application/json' },
					body: JSON.stringify(raw),
				}),
				signal,
			)
			if (!response.ok) {
				void response.body?.cancel()
				throw new SourceMutationError('unavailable')
			}
			const envelope = mutationObject(await readSourcePrivateJson(response.body, signal, MAX_BYTES), ['sourceServiceId', 'projectId', 'receipt'])
			if (envelope['sourceServiceId'] !== options.sourceServiceId || envelope['projectId'] !== options.projectId) {
				throw new SourceMutationError(
					'forbidden',
				)
			}
			const receipt = parseZeropsCandidateReceipt(envelope['receipt'])
			if (await verifySourceDeployment(options.api, options.sourceServiceId, options.projectId, signal) !== sourceVersionId) {
				throw new SourceMutationError('conflict')
			}
			return sourcePrivateResponse(receipt, MAX_BYTES)
		},
	}
}
