// A Worker or queue a deploy binds by name without adopting it (a service, a Durable Object's or workflow's script, the
// script a migration takes classes from, a consumer's dead-letter queue) is checked by no ownership step, and with an
// empty resource-name prefix every name passes the bounds. So before provisioning, a deploy refuses such a reference to
// another installation: a Worker that carries another installation's mark, or a queue such a Worker binds. A Worker
// outside Fabrika, and a queue no marked Worker of another installation binds, stay bindable.

import { FABRIKA_IAM_ISSUER } from '@fabrika/auth-core'
import type { NameReference } from './bounds'
import { type AccountQueue, accountQueues, queueScripts } from './resource-ownership'
import { readWorker, type WorkerMark } from './worker-ownership'
import type { WorkerSecretsOptions } from './worker-secrets'

/**
 * Refuse each reference to another installation. `own` are the Workers the run deploys itself, which the Worker check
 * already proved the installation's or free; each other Worker is read once.
 */
export async function assertNoForeignReferences(
	options: WorkerSecretsOptions,
	issuer: string,
	references: readonly NameReference[],
	own: readonly string[],
	signal: AbortSignal,
): Promise<void> {
	const marks = new Map<string, WorkerMark | null>()
	const markOf = async (script: string): Promise<WorkerMark | null> => {
		if (!marks.has(script)) marks.set(script, (await readWorker(options, issuer, script, signal))?.mark ?? null)
		return marks.get(script) ?? null
	}
	let queues: Promise<readonly AccountQueue[]> | undefined
	for (const reference of references) {
		if (reference.kind === 'worker') {
			if (await markOf(reference.remote) === 'foreign') {
				throw new Error(
					`cloudflare: ${reference.subject}, a Worker of another Fabrika installation (it carries another installation's ${FABRIKA_IAM_ISSUER}); an application references no Worker of another installation`,
				)
			}
			continue
		}
		queues ??= accountQueues(options, `reading the queue ${reference.remote}`, signal)
		const queue = (await queues).find((item) => item.queue_name === reference.remote)
		if (queue === undefined) continue
		for (const script of queueScripts(queue)) {
			if (own.includes(script) || await markOf(script) !== 'foreign') continue
			throw new Error(
				`cloudflare: ${reference.subject}, a queue that \`${script}\`, a Worker of another Fabrika installation, binds (it carries another installation's ${FABRIKA_IAM_ISSUER}); an application dead-letters into no queue of another installation`,
			)
		}
	}
}
