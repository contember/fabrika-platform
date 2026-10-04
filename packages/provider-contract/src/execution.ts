import type { ProviderCodec, ProviderEnvelope } from './json'

/** Credential-free opaque reference to provider-private custody, never external mutation authority. */
export type ExecutionHandle = ProviderEnvelope

export interface ExecutionAttempt {
	readonly installationId: string
	readonly operationId: string
	readonly attemptId: string
	readonly projectId: string
	readonly revisionId: string
	readonly revisionDigest: string
	readonly holder: string
	readonly fence: number
}

export interface ExecutionArtifact {
	readonly digest: string
	readonly revisionDigest: string
	readonly recipeDigest: string
	readonly executionProvider: string
	readonly format: string
	readonly bytes: number
}

export interface OfflineExecutionRecipe {
	readonly format: number
	readonly image: string
	readonly command: string
	readonly network: 'none'
	readonly uidContract: 'non-root'
	readonly memory: string
	readonly cpus: string
	readonly pids: number
}

export type ExecutionInput =
	| {
		readonly kind: 'check'
		readonly recipe: OfflineExecutionRecipe
		readonly recipeDigest: string
		readonly files: readonly { readonly path: string; readonly content: string }[]
		readonly timeoutMs: number
	}
	| {
		readonly kind: 'preview'
		readonly artifact: ExecutionArtifact
		readonly content: Uint8Array
		readonly placement: ProviderEnvelope
		readonly dataAllocationId: string
	}

/** Checks current orchestration ownership; it supplies neither actor authorization nor external fencing. */
export interface ExecutionAccess {
	readonly signal: AbortSignal
	assertCurrent(): Promise<void>
}

export interface ExecutionFailure {
	readonly category:
		| 'denied'
		| 'invalid-input'
		| 'ownership-mismatch'
		| 'incompatible'
		| 'capacity'
		| 'transport'
		| 'command-failed'
		| 'provider-refused'
		| 'cleanup-unconfirmed'
	readonly resolution: 'none' | 'inspect' | 'operator'
}

export interface ExecutionObservation {
	readonly state: 'prepared' | 'pending' | 'running' | 'succeeded' | 'failed' | 'stopped' | 'unknown'
	readonly health: 'pending' | 'healthy' | 'unhealthy' | null
	readonly artifact: ExecutionArtifact | null
	readonly failure: ExecutionFailure | null
}

export interface ExecutionInventoryItem {
	readonly handle: ExecutionHandle
	readonly attempt: ExecutionAttempt
	readonly observation: ExecutionObservation
}

export interface ExecutionInventoryScope {
	readonly installationId: string
	readonly after?: string
	readonly limit: number
}

export interface ExecutionInventory {
	readonly items: readonly ExecutionInventoryItem[]
	readonly next: string | null
}

export interface ExecutionProvider {
	readonly id: string
	/** Local-only idempotent metadata preparation keeps external effects behind durable admission. */
	prepare(input: { readonly attempt: ExecutionAttempt; readonly target: ProviderEnvelope }): Promise<ExecutionHandle>
	dispatch(handle: ExecutionHandle, input: ExecutionInput, access: ExecutionAccess): Promise<void>
	inspect(handle: ExecutionHandle, signal: AbortSignal): Promise<ExecutionObservation>
	readArtifact(handle: ExecutionHandle, signal: AbortSignal): Promise<Uint8Array>
	renew(handle: ExecutionHandle, access: ExecutionAccess): Promise<'renewed' | 'not-required' | 'expired' | 'unknown'>
	/** Confirmation requires a tombstone, closure of every prior admission, and external termination proof. */
	stop(handle: ExecutionHandle, access: ExecutionAccess): Promise<'confirmed' | 'unknown'>
	forward(handle: ExecutionHandle, request: Request, signal: AbortSignal): Promise<Response>
	inventory(scope: ExecutionInventoryScope, signal: AbortSignal): Promise<ExecutionInventory>
}

/**
 * Adapters validate artifact/source boundaries and durably bind mutation admission to input before HTTP.
 * Crashed, paused, or lost-response admissions stay unknown; clocks, TTLs, and new fences cannot reopen them.
 */
export interface ExecutionProviderDefinition<TId extends string, TTarget, THandle> {
	readonly id: TId
	readonly target: ProviderCodec<TTarget>
	readonly handle: ProviderCodec<THandle>
	prepare(input: { readonly attempt: ExecutionAttempt; readonly target: TTarget }): Promise<THandle>
	dispatch(handle: THandle, input: ExecutionInput, access: ExecutionAccess): Promise<void>
	inspect(handle: THandle, signal: AbortSignal): Promise<ExecutionObservation>
	readArtifact(handle: THandle, signal: AbortSignal): Promise<Uint8Array>
	renew(handle: THandle, access: ExecutionAccess): Promise<'renewed' | 'not-required' | 'expired' | 'unknown'>
	stop(handle: THandle, access: ExecutionAccess): Promise<'confirmed' | 'unknown'>
	forward(handle: THandle, request: Request, signal: AbortSignal): Promise<Response>
	inventory(scope: ExecutionInventoryScope, signal: AbortSignal): Promise<{
		readonly items: readonly {
			readonly handle: THandle
			readonly attempt: ExecutionAttempt
			readonly observation: ExecutionObservation
		}[]
		readonly next: string | null
	}>
}

export interface ExecutionProviderModule<TId extends string, TTarget> {
	readonly id: TId
	encodeTarget(value: TTarget): ProviderEnvelope
	readonly runtime: ExecutionProvider
}

/** Safe to expose without retaining provider identifiers, payloads, or upstream error details. */
export class ExecutionContractError extends Error {
	constructor(readonly category: ExecutionFailure['category']) {
		super('Execution contract rejected the operation')
		this.name = 'ExecutionContractError'
	}
}

const contractErrorCategory = (error: ExecutionContractError): ExecutionFailure['category'] => {
	try {
		const category = error.category
		switch (category) {
			case 'denied':
			case 'invalid-input':
			case 'ownership-mismatch':
			case 'incompatible':
			case 'capacity':
			case 'transport':
			case 'command-failed':
			case 'provider-refused':
			case 'cleanup-unconfirmed':
				return category
			default:
				return 'invalid-input'
		}
	} catch {
		return 'invalid-input'
	}
}

const decodeEnvelope = <T>(provider: string, envelope: ProviderEnvelope, codec: ProviderCodec<T>): T => {
	if (envelope.provider !== provider || envelope.version !== codec.version) {
		throw new ExecutionContractError('incompatible')
	}
	try {
		return codec.decode(envelope.payload)
	} catch (error) {
		if (error instanceof ExecutionContractError) {
			throw new ExecutionContractError(contractErrorCategory(error))
		}
		throw new ExecutionContractError('invalid-input')
	}
}

export const createExecutionProvider = <TId extends string, TTarget, THandle>(
	definition: ExecutionProviderDefinition<TId, TTarget, THandle>,
): ExecutionProviderModule<TId, TTarget> => {
	const envelope = <T>(codec: ProviderCodec<T>, value: T): ProviderEnvelope => ({
		provider: definition.id,
		version: codec.version,
		payload: codec.encode(value),
	})
	const decodeHandle = (handle: ExecutionHandle): THandle => decodeEnvelope(definition.id, handle, definition.handle)

	return {
		id: definition.id,
		encodeTarget: (value) => envelope(definition.target, value),
		runtime: {
			id: definition.id,
			prepare: async (input) => {
				const handle = await definition.prepare({
					attempt: input.attempt,
					target: decodeEnvelope(definition.id, input.target, definition.target),
				})
				return envelope(definition.handle, handle)
			},
			dispatch: async (handle, input, access) => definition.dispatch(decodeHandle(handle), input, access),
			inspect: async (handle, signal) => definition.inspect(decodeHandle(handle), signal),
			readArtifact: async (handle, signal) => definition.readArtifact(decodeHandle(handle), signal),
			renew: async (handle, access) => definition.renew(decodeHandle(handle), access),
			stop: async (handle, access) => definition.stop(decodeHandle(handle), access),
			forward: async (handle, request, signal) => definition.forward(decodeHandle(handle), request, signal),
			inventory: async (scope, signal) => {
				const inventory = await definition.inventory(scope, signal)
				return {
					items: inventory.items.map((item) => ({
						handle: envelope(definition.handle, item.handle),
						attempt: item.attempt,
						observation: item.observation,
					})),
					next: inventory.next,
				}
			},
		},
	}
}
