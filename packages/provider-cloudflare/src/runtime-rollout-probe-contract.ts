import type { DurableObjectId } from '@cloudflare/workers-types'
import type { CandidateProof, WorkerReceipt } from './runtime-rollout-contract'
import type { NativeProbeInput } from './runtime-rollout-native'

export interface NativeProbeRouterConfiguration {
	readonly name: string
	readonly initialVersion: string | null
}

export interface NativeProbeRoutingInput {
	readonly operation: string
	readonly accountId: string
	readonly routerName: string
	readonly scope: string
	readonly proxyName: string
	readonly expectedPriorVersion: string | null
	readonly candidate: NativeProbeInput
}

export interface NativeProbeRoutingReceipt {
	readonly operation: string
	readonly accountId: string
	readonly routerName: string
	readonly scope: string
	readonly proxyName: string
	readonly admission: string
	readonly router: WorkerReceipt
	readonly candidate: NativeProbeInput
	readonly proof: CandidateProof
}

export interface NativeProbeRoutingState {
	readonly accountId: string
	readonly routerName: string
	readonly scope: string
	readonly proxyName: string
	readonly pending: { readonly admission: string; readonly input: NativeProbeRoutingInput; readonly uploaded: NativeProbeRouterUpload | null } | null
	readonly routerVersion: string | null
	readonly receipt: NativeProbeRoutingReceipt | null
}

export interface NativeProbeRouterUpload {
	readonly router: WorkerReceipt
	readonly predecessorVersion: string
}

export interface NativeProbeRoutingNamespace {
	idFromName(name: string): DurableObjectId
	get(id: DurableObjectId): {
		route(key: string, input: NativeProbeRoutingInput): Promise<NativeProbeRoutingReceipt>
		verify(key: string, receipt: NativeProbeRoutingReceipt): Promise<CandidateProof>
		inspect(key: string, resource: { readonly accountId: string; readonly routerName: string }): Promise<NativeProbeRoutingState | null>
	}
}

export interface NativeProbeRouterDeployment {
	assertProxyVersion(name: string, version: string, signal: AbortSignal): Promise<void>
	upload(input: NativeProbeRoutingInput, signal: AbortSignal): Promise<NativeProbeRouterUpload>
	activate(input: NativeProbeRoutingInput, receipt: NativeProbeRouterUpload, signal: AbortSignal): Promise<void>
	assertActive(input: NativeProbeRoutingInput, receipt: WorkerReceipt, signal: AbortSignal): Promise<void>
}
