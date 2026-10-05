import type { D1Database, DurableObjectId, R2Bucket } from '@cloudflare/workers-types'
import type {
	CandidateProof,
	CandidateRegistration,
	NativeInstalledCandidateIdentity,
	NativeSerializedProxyActivationInput,
	NativeWorkerArtifact,
	PrivateCandidateVerifier,
	WorkerReceipt,
} from './runtime-rollout-contract'
import { nativeProbeRoutingReceipt } from './runtime-rollout-probe'

export const NATIVE_CANDIDATE_PROBE_PATH = '/__fabrika/private/candidate-probe'

export function nativeRolloutRefused(): Error {
	return new Error('Native runtime rollout refused or outcome unknown')
}

export function nativeObject(value: unknown, fields: readonly string[]): Record<string, unknown> {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) throw nativeRolloutRefused()
	const entries = Object.entries(value)
	if (entries.length !== fields.length || entries.some(([key]) => !fields.includes(key))) throw nativeRolloutRefused()
	return Object.fromEntries(entries)
}

export function nativeText(value: unknown): string {
	if (
		typeof value !== 'string' || value.length < 1 || value.length > 1024 || value.includes('*')
		|| Array.from(value).some(character => character.charCodeAt(0) < 32)
	) throw nativeRolloutRefused()
	return value
}

export function nativeVariableText(value: unknown): string {
	if (typeof value !== 'string' || value.length > 16_384 || new TextEncoder().encode(value).byteLength > 16_384) throw nativeRolloutRefused()
	return value
}

export function nativeDigestText(value: unknown): string {
	const text = nativeText(value)
	if (!/^[a-f0-9]{64}$/.test(text)) throw nativeRolloutRefused()
	return text
}

export async function nativeDigest(source: string): Promise<string> {
	const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(source))
	return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('')
}

export async function nativeWait<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
	if (signal.aborted) throw nativeRolloutRefused()
	let abort = () => {}
	const cancelled = new Promise<never>((_, reject) => {
		abort = () => reject(nativeRolloutRefused())
		signal.addEventListener('abort', abort, { once: true })
	})
	try {
		const value = await Promise.race([operation(), cancelled])
		if (signal.aborted) throw nativeRolloutRefused()
		return value
	} finally {
		signal.removeEventListener('abort', abort)
	}
}

export function nativeCanonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(nativeCanonical).join(',')}]`
	if (typeof value === 'object' && value !== null) {
		return `{${
			Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => `${JSON.stringify(key)}:${nativeCanonical(item)}`).join(
				',',
			)
		}}`
	}
	return JSON.stringify(value) ?? 'null'
}

export async function requireNativeRolloutKey(expected: string, supplied: string | null): Promise<void> {
	if (typeof expected !== 'string' || expected.length < 32 || typeof supplied !== 'string' || supplied.length < 32 || supplied.length > 1024) {
		throw nativeRolloutRefused()
	}
	const left = new DataView(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(expected)))
	const right = new DataView(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(supplied)))
	let difference = 0
	for (let index = 0; index < left.byteLength; index++) difference |= left.getUint8(index) ^ right.getUint8(index)
	if (difference !== 0) throw nativeRolloutRefused()
}

export interface NativeByteStream {
	getReader(): {
		read(): Promise<{ readonly done: true; readonly value?: Uint8Array } | { readonly done?: false; readonly value: Uint8Array }>
		cancel(): Promise<void>
		releaseLock(): void
	}
}

export async function nativeBoundedText(body: NativeByteStream | null, limit: number): Promise<string> {
	if (body === null) throw nativeRolloutRefused()
	const reader = body.getReader()
	const chunks: Uint8Array[] = []
	let size = 0
	try {
		for (;;) {
			const item = await reader.read()
			if (item.done) break
			if (!(item.value instanceof Uint8Array)) throw nativeRolloutRefused()
			size += item.value.byteLength
			if (size > limit) throw nativeRolloutRefused()
			chunks.push(item.value)
		}
		const bytes = new Uint8Array(size)
		let offset = 0
		for (const chunk of chunks) {
			bytes.set(chunk, offset)
			offset += chunk.byteLength
		}
		return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
	} catch {
		await reader.cancel().catch(() => {})
		throw nativeRolloutRefused()
	} finally {
		reader.releaseLock()
	}
}

export function nativeCandidateRegistration(value: unknown): CandidateRegistration {
	const { revision, logicalDatasetId, datasetName, actionModelDigest, bootstrapDigest, trustedDigest, generatedDigest, iamGeneration } = nativeObject(
		value,
		[
			'revision',
			'logicalDatasetId',
			'datasetName',
			'actionModelDigest',
			'bootstrapDigest',
			'trustedDigest',
			'generatedDigest',
			'iamGeneration',
		],
	)
	return {
		revision: nativeText(revision),
		logicalDatasetId: nativeText(logicalDatasetId),
		datasetName: nativeText(datasetName),
		actionModelDigest: nativeDigestText(actionModelDigest),
		bootstrapDigest: nativeDigestText(bootstrapDigest),
		trustedDigest: nativeDigestText(trustedDigest),
		generatedDigest: nativeDigestText(generatedDigest),
		iamGeneration: nativeText(iamGeneration),
	}
}

export function nativeWorkerReceipt(value: unknown): WorkerReceipt {
	const { name: rawName, version, digest } = nativeObject(value, ['name', 'version', 'digest'])
	return { name: workerName(rawName), version: nativeText(version), digest: nativeDigestText(digest) }
}

function workerName(value: unknown): string {
	const name = nativeText(value)
	if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)) throw nativeRolloutRefused()
	return name
}

export function nativeCandidateProof(value: unknown): CandidateProof {
	const {
		operation,
		revision,
		datasetId,
		actionModelDigest,
		iamGeneration,
		trustedVersion,
		generatedVersion,
		kernelHealthy,
		generatedHealthy,
		registrationEnabled,
	} = nativeObject(value, [
		'operation',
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
	if (kernelHealthy !== true || generatedHealthy !== true || registrationEnabled !== true) throw nativeRolloutRefused()
	return {
		operation: nativeText(operation),
		revision: nativeText(revision),
		datasetId: nativeText(datasetId),
		actionModelDigest: nativeDigestText(actionModelDigest),
		iamGeneration: nativeText(iamGeneration),
		trustedVersion: nativeText(trustedVersion),
		generatedVersion: nativeText(generatedVersion),
		kernelHealthy: true,
		generatedHealthy: true,
		registrationEnabled: true,
	}
}

export interface NativeProbeInput {
	readonly operation: string
	readonly registration: CandidateRegistration
	readonly datasetId: string
	readonly trusted: WorkerReceipt
	readonly generated: WorkerReceipt
}

export function nativeInstalledCandidateIdentity(value: unknown): NativeInstalledCandidateIdentity {
	const { operation, registration, datasetId, trusted, generated } = nativeObject(value, [
		'operation',
		'registration',
		'datasetId',
		'trusted',
		'generated',
	])
	const { name, digest } = nativeObject(trusted, ['name', 'digest'])
	const pin = {
		operation: nativeText(operation),
		registration: nativeCandidateRegistration(registration),
		datasetId: nativeText(datasetId),
		generated: nativeWorkerReceipt(generated),
		trusted: { name: workerName(name), digest: nativeDigestText(digest) },
	}
	if (pin.trusted.digest !== pin.registration.trustedDigest || pin.generated.digest !== pin.registration.generatedDigest) throw nativeRolloutRefused()
	return pin
}

export function readNativeCandidateIdentity(env: {
	readonly FABRIKA_CANDIDATE_IDENTITY_JSON: unknown
	readonly FABRIKA_DATABASE_ID: unknown
	readonly FABRIKA_VERSION: unknown
}): NativeProbeInput {
	try {
		const source = env.FABRIKA_CANDIDATE_IDENTITY_JSON
		if (typeof source !== 'string' || source.length > 16_384 || new TextEncoder().encode(source).byteLength > 16_384) throw nativeRolloutRefused()
		const pin = nativeInstalledCandidateIdentity(JSON.parse(source))
		const { id, tag, timestamp } = nativeObject(env.FABRIKA_VERSION, ['id', 'tag', 'timestamp'])
		nativeText(timestamp)
		if (nativeDigestText(tag) !== pin.trusted.digest || nativeText(env.FABRIKA_DATABASE_ID) !== pin.datasetId) throw nativeRolloutRefused()
		return nativeProbeInput({ ...pin, trusted: { ...pin.trusted, version: nativeText(id) } })
	} catch {
		throw nativeRolloutRefused()
	}
}

export function nativeProbeInput(value: unknown): NativeProbeInput {
	const { operation, registration: rawRegistration, datasetId, trusted, generated } = nativeObject(value, [
		'operation',
		'registration',
		'datasetId',
		'trusted',
		'generated',
	])
	const input = {
		operation: nativeText(operation),
		registration: nativeCandidateRegistration(rawRegistration),
		datasetId: nativeText(datasetId),
		trusted: nativeWorkerReceipt(trusted),
		generated: nativeWorkerReceipt(generated),
	}
	if (input.trusted.digest !== input.registration.trustedDigest || input.generated.digest !== input.registration.generatedDigest) {
		throw nativeRolloutRefused()
	}
	return input
}

export function proofFor(input: NativeProbeInput): CandidateProof {
	return {
		operation: input.operation,
		revision: input.registration.revision,
		datasetId: input.datasetId,
		actionModelDigest: input.registration.actionModelDigest,
		iamGeneration: input.registration.iamGeneration,
		trustedVersion: input.trusted.version,
		generatedVersion: input.generated.version,
		kernelHealthy: true,
		generatedHealthy: true,
		registrationEnabled: true,
	}
}

export interface NativeBootstrapApproval {
	/** Concrete compiler/registration receipt coordinate, not a pattern for future revision names. */
	readonly trustedName: string
	readonly registration: CandidateRegistration
	readonly key: string
}

export interface NativeBootstrapArtifactStore {
	get(key: Parameters<R2Bucket['get']>[0]): Promise<{ readonly size: number; readonly body: NativeByteStream } | null>
}

export function createNativeBootstrapPreparer(options: {
	readonly artifacts: NativeBootstrapArtifactStore
	readonly approvals: readonly NativeBootstrapApproval[]
}) {
	const approvals = options.approvals.map(item => ({ ...item, registration: nativeCandidateRegistration(item.registration) }))
	return async (trusted: NativeWorkerArtifact, expected: CandidateRegistration): Promise<NativeWorkerArtifact> => {
		try {
			trusted = structuredClone(trusted)
			expected = nativeCandidateRegistration(expected)
			const approved = approvals.filter(item => item.trustedName === trusted.name && nativeCanonical(item.registration) === nativeCanonical(expected))
			const [approval] = approved
			if (
				approved.length !== 1 || approval === undefined || trusted.role !== 'trusted' || trusted.databaseName !== expected.datasetName
				|| trusted.digest !== expected.trustedDigest || await nativeDigest(trusted.source) !== trusted.digest
			) throw nativeRolloutRefused()
			const stored = await options.artifacts.get(approval.key)
			if (stored === null || stored.size > 10_000_000) throw nativeRolloutRefused()
			const source = await nativeBoundedText(stored.body, 10_000_000)
			if (await nativeDigest(source) !== expected.bootstrapDigest) throw nativeRolloutRefused()
			return {
				role: 'bootstrap',
				name: trusted.name,
				module: trusted.module,
				source,
				digest: expected.bootstrapDigest,
				compatibilityDate: trusted.compatibilityDate,
				compatibilityFlags: [...trusted.compatibilityFlags],
				services: [],
				variables: {},
				databaseName: trusted.databaseName,
				priorVersion: null,
			}
		} catch {
			throw nativeRolloutRefused()
		}
	}
}

export interface NativeCandidateProbeBinding {
	readonly operation: string
	readonly registration: CandidateRegistration
	readonly trustedName: string
	readonly generatedName: string
	/** Must already reach this private candidate. The verifier does not create or retarget service bindings. */
	readonly binding: NativeCandidateProbeService
}

export interface NativeCandidateProbeService {
	fetch(request: Request): Promise<{
		readonly status: number
		readonly headers: { get(name: string): string | null }
		readonly body: NativeByteStream | null
	}>
}

export interface NativeCandidateProbeRequest {
	readonly url: string
	readonly method: string
	readonly headers: { get(name: string): string | null }
	readonly signal: AbortSignal
	readonly body: NativeByteStream | null
}

export function createNativeCandidateVerifier(options: {
	readonly key: string
	readonly candidates: readonly NativeCandidateProbeBinding[]
}): PrivateCandidateVerifier {
	const candidates = options.candidates.map(item => ({
		...item,
		operation: nativeText(item.operation),
		registration: nativeCandidateRegistration(item.registration),
	}))
	return {
		async verifyCandidate({ maxCalls, ...value }, sourceSignal) {
			try {
				const signal = AbortSignal.any([sourceSignal, AbortSignal.timeout(30_000)])
				await requireNativeRolloutKey(options.key, options.key)
				if (maxCalls !== 32) throw nativeRolloutRefused()
				const input = nativeProbeInput(value)
				const matches = candidates.filter(item =>
					item.operation === input.operation && item.trustedName === input.trusted.name && item.generatedName === input.generated.name
					&& nativeCanonical(item.registration) === nativeCanonical(input.registration)
				)
				const [candidate] = matches
				if (matches.length !== 1 || candidate === undefined) throw nativeRolloutRefused()
				const response = await nativeWait(signal, () =>
					candidate.binding.fetch(
						new Request(`https://candidate.invalid${NATIVE_CANDIDATE_PROBE_PATH}`, {
							method: 'POST',
							signal,
							redirect: 'error',
							headers: { 'content-type': 'application/json', 'x-fabrika-rollout-key': options.key },
							body: JSON.stringify(input),
						}),
					))
				if (response.status !== 200 || response.headers.get('content-type')?.split(';')[0] !== 'application/json') throw nativeRolloutRefused()
				const proof = nativeCandidateProof(JSON.parse(await nativeWait(signal, () => nativeBoundedText(response.body, 16_384))))
				if (signal.aborted || nativeCanonical(proof) !== nativeCanonical(proofFor(input))) throw nativeRolloutRefused()
				return proof
			} catch {
				throw nativeRolloutRefused()
			}
		},
	}
}

export type NativeProxyActivation = NativeSerializedProxyActivationInput
export interface NativeProxySelectionNamespace {
	idFromName(name: string): DurableObjectId
	get(id: DurableObjectId): { activate(key: string, value: NativeProxyActivation): Promise<string> }
}

export interface NativeProxyCurrentVersionInput {
	readonly accountId: string
	readonly scope: string
	readonly proxyName: string
}

export interface NativeProxyInitialVersion {
	readonly scope: string
	readonly proxyName: string
	readonly initialVersion: string
}

export interface NativeProxySelectionReadNamespace {
	idFromName(name: string): DurableObjectId
	get(id: DurableObjectId): { currentVersion(key: string, value: NativeProxyCurrentVersionInput): Promise<string> }
}

export function nativeProxyCurrentVersionInput(value: unknown): NativeProxyCurrentVersionInput {
	const { accountId, scope, proxyName } = nativeObject(value, ['accountId', 'scope', 'proxyName'])
	const parsed = { accountId: nativeText(accountId), scope: nativeText(scope), proxyName: nativeText(proxyName) }
	const segments = parsed.scope.split('/')
	if (
		segments.length !== 3 || segments[0] !== parsed.accountId || segments.slice(1).some(value => !/^[a-z0-9][a-z0-9-]{0,62}$/.test(value))
		|| !/^[a-z0-9][a-z0-9-]{0,62}$/.test(parsed.proxyName)
	) throw nativeRolloutRefused()
	return parsed
}

export function createNativeProxySelectionReader(options: {
	readonly accountId: string
	readonly key: string
	readonly namespace: NativeProxySelectionReadNamespace
}) {
	return {
		async currentVersion(value: Omit<NativeProxyCurrentVersionInput, 'accountId'>, signal: AbortSignal): Promise<string> {
			try {
				const input = nativeProxyCurrentVersionInput({ ...value, accountId: options.accountId })
				const stub = options.namespace.get(options.namespace.idFromName(nativeProxyResourceName(input.accountId, input.proxyName)))
				return nativeText(await nativeWait(signal, () => stub.currentVersion(options.key, input)))
			} catch {
				throw nativeRolloutRefused()
			}
		},
	}
}

export function nativeProxyActivation(value: unknown): NativeProxyActivation {
	const routed = typeof value === 'object' && value !== null && Object.hasOwn(value, 'probeRoute')
	const { operation, accountId, scope, expectedPriorVersion, candidate, proof, trusted, generated, probeRoute } = nativeObject(value, [
		'operation',
		'accountId',
		'scope',
		'expectedPriorVersion',
		'candidate',
		'proof',
		'trusted',
		'generated',
		...(routed ? ['probeRoute'] : []),
	])
	const parsed = {
		operation: nativeText(operation),
		accountId: nativeText(accountId),
		scope: nativeText(scope),
		expectedPriorVersion: nativeText(expectedPriorVersion),
		candidate: nativeWorkerReceipt(candidate),
		proof: nativeCandidateProof(proof),
		trusted: nativeWorkerReceipt(trusted),
		generated: nativeWorkerReceipt(generated),
		...(routed ? { probeRoute: nativeProbeRoutingReceipt(probeRoute) } : {}),
	}
	if (
		!parsed.scope.startsWith(`${parsed.accountId}/`) || parsed.proof.operation !== parsed.operation
		|| parsed.proof.trustedVersion !== parsed.trusted.version
		|| parsed.proof.generatedVersion !== parsed.generated.version || parsed.candidate.version === parsed.expectedPriorVersion
	) throw nativeRolloutRefused()
	if (
		parsed.probeRoute !== undefined
		&& (parsed.probeRoute.operation !== parsed.operation || parsed.probeRoute.accountId !== parsed.accountId || parsed.probeRoute.scope !== parsed.scope
			|| parsed.probeRoute.proxyName !== parsed.candidate.name || nativeCanonical(parsed.probeRoute.proof) !== nativeCanonical(parsed.proof)
			|| nativeCanonical(parsed.probeRoute.candidate.trusted) !== nativeCanonical(parsed.trusted)
			|| nativeCanonical(parsed.probeRoute.candidate.generated) !== nativeCanonical(parsed.generated))
	) throw nativeRolloutRefused()
	return parsed
}

export function nativeProxyResourceName(accountId: string, proxyName: string): string {
	return nativeCanonical({ accountId, proxyName })
}

export function createNativeProxyActivator(options: {
	readonly accountId: string
	readonly key: string
	readonly namespace: NativeProxySelectionNamespace
}) {
	return async (value: Omit<NativeProxyActivation, 'accountId'>, signal: AbortSignal): Promise<string> => {
		try {
			await requireNativeRolloutKey(options.key, options.key)
			signal.throwIfAborted()
			const input = nativeProxyActivation({ ...value, accountId: options.accountId })
			const stub = options.namespace.get(options.namespace.idFromName(nativeProxyResourceName(input.accountId, input.candidate.name)))
			const selected = nativeText(await nativeWait(signal, () => stub.activate(options.key, input)))
			if (selected !== input.candidate.version || signal.aborted) throw nativeRolloutRefused()
			return selected
		} catch {
			throw nativeRolloutRefused()
		}
	}
}

export interface NativeKernelBinding {
	readonly datasetId: string
	readonly revisionId: string
	readonly generation: string
	readonly executionFence: number
	readonly definitionDigest: string
}

export interface NativeCandidateRegistrationSnapshot {
	readonly revision: string
	readonly datasetId: string
	readonly actionModelDigest: string
	readonly iamGeneration: string
	readonly enabled: boolean
}

export interface NativeCandidateHealthReceipt {
	readonly challenge: string
	readonly proof: CandidateProof
	readonly kernel: NativeKernelBinding
}

/** Implemented in the trusted compiler wrapper, never by the generated application. */
export interface NativeCandidateRuntimeProbe {
	inspectRegistration(signal: AbortSignal): Promise<NativeCandidateRegistrationSnapshot>
	runReadOnlyHealth(challenge: string, signal: AbortSignal): Promise<NativeCandidateHealthReceipt>
}

export function createNativeCandidateProbeHandler(options: {
	readonly key: string
	readonly identity: NativeProbeInput
	readonly kernel: NativeKernelBinding
	readonly database: Pick<D1Database, 'prepare'>
	readonly runtime: NativeCandidateRuntimeProbe
}) {
	const identity = nativeProbeInput(options.identity)
	const kernel = {
		datasetId: nativeText(options.kernel.datasetId),
		revisionId: nativeText(options.kernel.revisionId),
		generation: nativeDigestText(options.kernel.generation),
		executionFence: options.kernel.executionFence,
		definitionDigest: nativeDigestText(options.kernel.definitionDigest),
	}
	if (!Number.isSafeInteger(kernel.executionFence) || kernel.executionFence < 1 || kernel.datasetId !== identity.registration.logicalDatasetId) {
		throw nativeRolloutRefused()
	}
	async function inspect(signal: AbortSignal): Promise<void> {
		const { dataset_id: datasetId, active_revision: revisionId, generation, execution_fence: executionFence, definition_digest: definitionDigest } =
			nativeObject(
				await options.database.prepare(`SELECT s.dataset_id, s.active_revision, s.generation, s.execution_fence, d.definition_digest
FROM data_dataset_state s JOIN data_definitions d ON d.dataset_id = s.dataset_id AND d.revision_id = s.active_revision AND d.generation = s.generation
WHERE s.dataset_id = ?`).bind(kernel.datasetId).first<unknown>(),
				['dataset_id', 'active_revision', 'generation', 'execution_fence', 'definition_digest'],
			)
		if (
			datasetId !== kernel.datasetId || revisionId !== kernel.revisionId || generation !== kernel.generation
			|| executionFence !== kernel.executionFence || definitionDigest !== kernel.definitionDigest
		) throw nativeRolloutRefused()
		const current = nativeObject(await nativeWait(signal, () => options.runtime.inspectRegistration(signal)), [
			'revision',
			'datasetId',
			'actionModelDigest',
			'iamGeneration',
			'enabled',
		])
		if (
			nativeCanonical(current)
				!== nativeCanonical({
					revision: identity.registration.revision,
					datasetId: identity.registration.logicalDatasetId,
					actionModelDigest: identity.registration.actionModelDigest,
					iamGeneration: identity.registration.iamGeneration,
					enabled: true,
				})
		) throw nativeRolloutRefused()
	}
	return {
		async fetch(request: NativeCandidateProbeRequest): Promise<Response> {
			try {
				await requireNativeRolloutKey(options.key, request.headers.get('x-fabrika-rollout-key'))
				const url = new URL(request.url)
				if (
					url.pathname !== NATIVE_CANDIDATE_PROBE_PATH || url.search || request.method !== 'POST'
					|| request.headers.get('content-type')?.split(';')[0] !== 'application/json'
				) throw nativeRolloutRefused()
				const signal = AbortSignal.any([request.signal, AbortSignal.timeout(30_000)])
				const input = nativeProbeInput(JSON.parse(await nativeWait(signal, () => nativeBoundedText(request.body, 16_384))))
				if (nativeCanonical(input) !== nativeCanonical(identity)) throw nativeRolloutRefused()
				await nativeWait(signal, () => inspect(signal))
				const challenge = crypto.randomUUID()
				const { challenge: receivedChallenge, proof, kernel: receivedKernel } = nativeObject(
					await nativeWait(signal, () => options.runtime.runReadOnlyHealth(challenge, signal)),
					[
						'challenge',
						'proof',
						'kernel',
					],
				)
				if (
					receivedChallenge !== challenge || nativeCanonical(nativeCandidateProof(proof)) !== nativeCanonical(proofFor(identity))
					|| nativeCanonical(nativeObject(receivedKernel, ['datasetId', 'revisionId', 'generation', 'executionFence', 'definitionDigest']))
						!== nativeCanonical(kernel)
				) {
					throw nativeRolloutRefused()
				}
				await nativeWait(signal, () => inspect(signal))
				if (signal.aborted) throw nativeRolloutRefused()
				return Response.json(proofFor(identity), { headers: { 'cache-control': 'no-store' } })
			} catch {
				return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } })
			}
		},
	}
}
