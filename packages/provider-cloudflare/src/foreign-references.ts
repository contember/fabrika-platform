// A Worker or queue a deploy binds by name without deploying it (a service, a Durable Object's or workflow's script, the
// script a migration takes classes from, a queue it produces to, consumes or dead-letters into) is adopted by no step,
// so no ownership check sees it, and with an empty resource-name prefix every name passes the bounds. So a
// deploy refuses such a reference to another installation: a Worker that carries another installation's mark, or a
// queue such a Worker binds or dead-letters into. A Worker outside Fabrika, and a queue no marked Worker of another
// installation binds, stay bindable. Without a prefix, a Worker the account does not hold yet could be created later by
// another installation, so the only missing Worker it binds is a connector's producer proxy, which the platform writes.
// A migration's transfer source may be missing: a transfer binds nothing, and one already applied names a removed Worker.

import { FABRIKA_IAM_ISSUER } from '@fabrika/auth-core'
import type { DeploymentBounds, NameReference } from './bounds'
import { type AccountQueue, accountQueues, deadLetteringScripts, queueScripts } from './resource-ownership'
import { readWorker, type WorkerMark } from './worker-ownership'
import type { WorkerSecretsOptions } from './worker-secrets'

/** The account reads of one run, each made once: a Worker's mark by name (a missing one again), and the queue list. */
export interface ForeignReferenceReads {
	readonly markOf: (script: string) => Promise<WorkerMark | null>
	readonly queues: () => Promise<readonly AccountQueue[]>
}

/**
 * The reads both checks of a run share. The queue list is read once: the queues of another installation it shows exist
 * before the run provisions anything, and a queue the run creates is its own.
 */
export function foreignReferenceReads(options: WorkerSecretsOptions, issuer: string, signal: AbortSignal): ForeignReferenceReads {
	const marks = new Map<string, Promise<WorkerMark | null>>()
	let queues: Promise<readonly AccountQueue[]> | undefined
	return {
		markOf: (script) => {
			const known = marks.get(script)
			if (known !== undefined) return known
			// A missing Worker is read again by the next check: another installation may create it in between.
			const read = readWorker(options, issuer, script, signal).then((worker) => {
				if (worker === null) marks.delete(script)
				return worker?.mark ?? null
			})
			marks.set(script, read)
			return read
		},
		queues: () => {
			queues ??= accountQueues(options, 'reading the queues of the account', signal)
			return queues
		},
	}
}

const foreignMark = `it carries another installation's ${FABRIKA_IAM_ISSUER}`

/**
 * Refuse each reference to another installation. `own` are the Workers the run deploys itself, which the Worker check
 * proved the installation's or free; they are never read here.
 */
export async function assertNoForeignReferences(
	reads: ForeignReferenceReads,
	references: readonly NameReference[],
	own: readonly string[],
	bounds: DeploymentBounds,
): Promise<void> {
	const foreign = async (script: string): Promise<boolean> => !own.includes(script) && await reads.markOf(script) === 'foreign'
	for (const reference of references) {
		if (reference.kind === 'worker') {
			if (own.includes(reference.remote)) continue
			const mark = await reads.markOf(reference.remote)
			if (mark === 'foreign') {
				throw new Error(
					`cloudflare: ${reference.subject}, a Worker of another Fabrika installation (${foreignMark}); an application references no Worker of another installation`,
				)
			}
			// A connector's producer may be registered after its consumer; Control admits the connection, not the application.
			const connector = reference.service !== undefined && bounds.connectors[reference.service] === reference.remote
			if (mark === null && bounds.namePrefix === '' && !connector && reference.transfer !== true) {
				throw new Error(
					`cloudflare: ${reference.subject}, a Worker the account does not hold; without a resource-name prefix another installation could create it later, so an application references by name only a Worker that exists`,
				)
			}
			continue
		}
		const queues = await reads.queues()
		const queue = queues.find((item) => item.queue_name === reference.remote)
		const holders: ReadonlyArray<{ readonly script: string; readonly how: string }> = [
			...[...(queue === undefined ? [] : queueScripts(queue))].map((script) => ({ script, how: 'binds' })),
			...[...deadLetteringScripts(queues, reference.remote)].map((script) => ({ script, how: 'dead-letters into' })),
		]
		for (const { script, how } of holders) {
			if (!await foreign(script)) continue
			throw new Error(
				`cloudflare: ${reference.subject}, a queue of another Fabrika installation: \`${script}\` ${how} it (${foreignMark}); an application binds no queue of another installation`,
			)
		}
	}
}
