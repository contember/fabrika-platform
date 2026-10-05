import type { JobQueue } from '@fabrika/platform'
import type { BuilderExecutionRuntime } from '../execution-coordinator'
import { type QueueMessage, queueMessageSchema } from '../persistence/contracts'
import type { SqlBuilderStore } from '../persistence/repository'

export interface BuilderQueueDelivery {
	body: unknown
	ack(): void
	retry(options?: { delaySeconds?: number }): void
}

export interface HostedLifecycleRecovery {
	recoverPreviews(limit: number): Promise<void>
}

export async function consumeBuilderDeliveries(runtime: BuilderExecutionRuntime, deliveries: readonly BuilderQueueDelivery[]): Promise<void> {
	for (const delivery of deliveries) {
		const parsed = queueMessageSchema.safeParse(delivery.body)
		if (!parsed.success) {
			console.error('Builder queue rejected an invalid delivery')
			delivery.ack()
			continue
		}
		try {
			await runtime.execute(parsed.data)
			delivery.ack()
		} catch {
			console.error('Builder execution deferred for durable recovery')
			delivery.retry({ delaySeconds: 30 })
		}
	}
}

export async function maintainCloudflareBuilder(
	store: SqlBuilderStore,
	runtime: BuilderExecutionRuntime,
	queue: JobQueue<QueueMessage>,
	lifecycle?: HostedLifecycleRecovery,
): Promise<void> {
	let recovered = true
	try {
		await runtime.reconcile()
	} catch {
		recovered = false
	}
	try {
		await lifecycle?.recoverPreviews(25)
	} catch {
		recovered = false
	}
	await store.dispatch(queue, 25)
	if (!recovered) throw new Error('Builder reconciliation requires durable recovery')
}
