import type { SourceMutationStore } from './mutation-store'
import { sourceMutationDigest, SourceMutationError } from './mutation-store'

export async function runZeropsPreparedEffect<T>(options: {
	readonly store: SourceMutationStore
	readonly kind: 'install' | 'upload'
	readonly operationId?: string
	readonly resource: string
	readonly intent: unknown
	readonly signal: AbortSignal
	readonly parse: (value: unknown) => T
	readonly dispatch: () => Promise<T>
}): Promise<T> {
	options.signal.throwIfAborted()
	const intent = { kind: `zerops-prepared-${options.kind}`, input: options.intent }
	const operationId = options.operationId ?? `prepared-${options.kind}-${sourceMutationDigest(intent)}`
	const reserved = await options.store.reserve(operationId, options.resource, intent)
	if (reserved.state === 'complete' && reserved.receipt !== null) return options.parse(JSON.parse(reserved.receipt))
	if (reserved.state !== 'intent' || reserved.workerId !== null) throw new SourceMutationError('outcome-unknown')
	const workerId = crypto.randomUUID()
	const owned = await options.store.claim(operationId, workerId)
	try {
		if (owned.state !== 'intent') throw new SourceMutationError('outcome-unknown')
		options.signal.throwIfAborted()
		await options.store.prepareDispatch(operationId, workerId)
		options.signal.throwIfAborted()
		const receipt = options.parse(await options.dispatch())
		options.signal.throwIfAborted()
		await options.store.save(operationId, workerId, 'complete', null, receipt)
		return receipt
	} catch {
		throw new SourceMutationError('outcome-unknown')
	} finally {
		await options.store.release(operationId, workerId)
	}
}
