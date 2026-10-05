import type { NativeProbeRoutingReceipt } from './runtime-rollout-probe-contract'

export interface NativeWorkerArtifact {
	readonly role: 'bootstrap' | 'generated' | 'trusted' | 'proxy' | 'probe-router'
	readonly name: string
	readonly module: string
	readonly source: string
	readonly digest: string
	readonly compatibilityDate: string
	readonly compatibilityFlags: readonly string[]
	readonly versionMetadataBinding?: 'FABRIKA_VERSION'
	readonly databaseIdBinding?: 'FABRIKA_DATABASE_ID'
	readonly candidateIdentityBinding?: 'FABRIKA_CANDIDATE_IDENTITY_JSON'
	readonly services: readonly { readonly binding: string; readonly service: string; readonly entrypoint?: string }[]
	readonly variables: Readonly<Record<string, string>>
	readonly databaseName: string | null
	readonly priorVersion: string | null
}

export interface CandidateRegistration {
	readonly revision: string
	readonly logicalDatasetId: string
	readonly datasetName: string
	readonly actionModelDigest: string
	readonly bootstrapDigest: string
	readonly trustedDigest: string
	readonly generatedDigest: string
	readonly iamGeneration: string
}

export interface RuntimeRolloutRecipe {
	readonly operation: string
	readonly revision: string
	readonly sourceDigest: string
	readonly expectedProxyVersion: string
	readonly registration: CandidateRegistration
	readonly bootstrap: { readonly configPath: string; readonly modulePath: string }
	readonly generated: { readonly configPath: string; readonly modulePath: string }
	readonly trusted: { readonly configPath: string; readonly modulePath: string }
	readonly proxy: { readonly configPath: string; readonly modulePath: string }
	readonly migrations: readonly { readonly path: string; readonly digest: string }[]
}

export interface WorkerReceipt {
	readonly name: string
	readonly version: string
	readonly digest: string
}

export interface NativeInstalledCandidateIdentity {
	readonly operation: string
	readonly registration: CandidateRegistration
	readonly datasetId: string
	readonly trusted: Pick<WorkerReceipt, 'name' | 'digest'>
	readonly generated: WorkerReceipt
}

export interface NativeTrustedCandidateDeployment {
	readonly operation: string
	readonly registration: CandidateRegistration
	readonly bootstrap: WorkerReceipt
	readonly generated: WorkerReceipt
}

export interface CandidateProof {
	readonly operation: string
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

export interface RolloutIntent {
	readonly logicalDatasetId?: string
	readonly accountId: string
	readonly proxyName: string
	readonly scope: string
	readonly operation: string
	readonly revision: string
	readonly fingerprint: string
	readonly trustedName: string
	readonly generatedName: string
	readonly datasetName: string
	readonly expectedProxyVersion: string
}

export interface RolloutRecord {
	readonly intent: RolloutIntent
	readonly completed: number
	readonly pending: boolean
	readonly datasetId: string | null
	readonly bootstrap: WorkerReceipt | null
	readonly generated: WorkerReceipt | null
	readonly trusted: WorkerReceipt | null
	readonly proxy: WorkerReceipt | null
	readonly proof: CandidateProof | null
	readonly selectedVersion: string | null
	readonly retainPredecessor: boolean
	readonly probeRoute?: NativeProbeRoutingReceipt
}

/** Atomic persistence; an in-flight effect must never be reassigned after a timeout or lease expiry. */
export interface RuntimeRolloutCustody {
	claim(intent: RolloutIntent): Promise<RolloutRecord>
	compareAndSet(previous: RolloutRecord, next: RolloutRecord): Promise<boolean>
}

export interface RuntimeRolloutReadableCustody extends RuntimeRolloutCustody {
	inspect(scope: string, operation: string, revision: string): Promise<RolloutRecord | null>
}

export interface RuntimeRolloutExecutionRecipe {
	readonly registration: CandidateRegistration
	readonly bootstrap: NativeWorkerArtifact
	readonly generated: NativeWorkerArtifact
	readonly trusted: NativeWorkerArtifact
	readonly proxy: NativeWorkerArtifact
	readonly migrations: readonly string[]
	readonly secrets: Readonly<Record<string, string>>
}

export interface NativeRuntimeDeployment {
	createDataset(name: string, signal: AbortSignal): Promise<string>
	initializeDataset(id: string, migrations: readonly string[], signal: AbortSignal): Promise<void>
	deployCandidate(
		artifact: NativeWorkerArtifact,
		datasetId: string,
		secrets: Readonly<Record<string, string>>,
		signal: AbortSignal,
		candidate?: NativeTrustedCandidateDeployment,
	): Promise<WorkerReceipt>
	verifyCandidate(input: {
		readonly operation: string
		readonly registration: CandidateRegistration
		readonly datasetId: string
		readonly trusted: WorkerReceipt
		readonly generated: WorkerReceipt
	}, signal: AbortSignal): Promise<CandidateProof>
	routeCandidate?(input: {
		readonly operation: string
		readonly scope: string
		readonly proxyName: string
		readonly registration: CandidateRegistration
		readonly datasetId: string
		readonly trusted: WorkerReceipt
		readonly generated: WorkerReceipt
	}, signal: AbortSignal): Promise<NativeProbeRoutingReceipt>
	selectProxy(input: {
		readonly operation: string
		readonly scope: string
		readonly expectedPriorVersion: string
		readonly candidate: WorkerReceipt
		readonly proof: CandidateProof
		readonly trusted: WorkerReceipt
		readonly generated: WorkerReceipt
		readonly probeRoute?: NativeProbeRoutingReceipt
	}, signal: AbortSignal): Promise<string>
}

export interface PrivateCandidateVerifier {
	/** Bound operator service verifies registry, IAM generation and synthetic authorized kernel/generated calls. No public HTTP fallback. */
	verifyCandidate(input: {
		readonly operation: string
		readonly registration: CandidateRegistration
		readonly datasetId: string
		readonly trusted: WorkerReceipt
		readonly generated: WorkerReceipt
		readonly maxCalls: 32
	}, signal: AbortSignal): Promise<unknown>
}

export interface ProxySelectionGuard {
	/** Serialize proxy writers and check the proof's IAM registration generation; never release an ambiguous write by age. */
	select<T>(
		resource: { readonly accountId: string; readonly proxyName: string },
		scope: string,
		expectedPriorVersion: string,
		proof: CandidateProof,
		effect: () => Promise<T>,
	): Promise<T>
}

export type NativeHTTPTransport = (url: string, init: RequestInit) => Promise<Response>
export type NativeSerializedProxyActivationInput = Parameters<NativeRuntimeDeployment['selectProxy']>[0] & { readonly accountId: string }
export type NativeSerializedProxyActivator = (input: NativeSerializedProxyActivationInput, signal: AbortSignal) => Promise<string>
