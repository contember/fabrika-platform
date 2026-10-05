import { PostgresJobConsumer, PostgresJobQueue } from '@fabrika/platform-node'
import { setTimeout as sleep } from 'node:timers/promises'
import type { BuilderExecutionRuntime } from '../execution-coordinator'
import { type QueueMessage, queueMessageSchema } from '../persistence/contracts'
import type { SqlBuilderStore } from '../persistence/repository'
import { type HostedLifecycleRecovery, maintainCloudflareBuilder } from './cloudflare-worker'

export function startBuilderWorker(store: SqlBuilderStore, runtime: BuilderExecutionRuntime, lifecycle?: HostedLifecycleRecovery) {
	const queue = new PostgresJobQueue<QueueMessage>(store.db, { queue: 'builder' })
	const consumer = new PostgresJobConsumer(queue, {
		decode: (payload) => queueMessageSchema.parse(payload),
		handler: async (job) => runtime.execute(queueMessageSchema.parse(job.payload)),
		visibilityTimeoutMs: runtime.maxOperationAgeMs + 60_000,
		onError: () => console.error('Builder execution deferred for durable recovery'),
		onAbandoned: () => console.warn('Builder queue delivery exhausted; durable outbox remains responsible for recovery'),
	})
	const stopping = new AbortController()
	const done = (async () => {
		let nextReconcile = 0
		while (!stopping.signal.aborted) {
			try {
				if (Date.now() >= nextReconcile) {
					nextReconcile = Date.now() + 30_000
					await maintainCloudflareBuilder(store, runtime, queue, lifecycle)
				} else {
					await store.dispatch(queue, 25)
				}
				if (stopping.signal.aborted) break
				await consumer.poll()
			} catch {
				console.error('Builder background pass requires recovery')
			}
			try {
				await sleep(1_000, undefined, { signal: stopping.signal })
			} catch {
				if (!stopping.signal.aborted) console.error('Builder background wait failed')
			}
		}
	})().catch(() => console.error('Builder background loop stopped unexpectedly'))
	return {
		async stop(): Promise<void> {
			stopping.abort()
			await done
			await consumer.stop()
		},
	}
}
