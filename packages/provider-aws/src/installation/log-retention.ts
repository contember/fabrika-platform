// The installation's log retention on the log groups Control's stacks made: every application environment's two
// (`resources.ts`) and every namespace proxy's two (`namespace.ts`). The platform's own groups are its stacks', which
// the run applies with the retention; Control renders each environment's and namespace's stack with it too, but only
// at that stack's next deploy or reconcile. So `platform install` and `upgrade` set it on every existing group at once,
// with the operator's credentials, once the services' stack runs a Control that renders the same value: the stacks'
// next updates then change nothing on the groups.
//
// A group created without a retention (`null`) is set too: nothing of the installation keeps its events forever.
//
// UNVERIFIED: that a retention set outside a stack stays until the stack's template changes it (CloudFormation's drift
// rules say so); not checked against an account.

import type { LogsClient } from '../aws/logs'

/** The prefixes of the log groups Control's stacks make: an environment's, a namespace proxy's. */
export const AWS_CONTROL_LOG_GROUP_PREFIXES: readonly string[] = ['/fabrika/apps/', '/fabrika/namespaces/']

export interface AwsLogRetentionInput {
	readonly logs: Pick<LogsClient, 'listLogGroups' | 'setRetention'>
	readonly retentionDays: number
	readonly signal: AbortSignal
	readonly log: (line: string) => void
}

/** Sets `retentionDays` on every group under the prefixes that holds another; answers how many it set. */
export async function convergeAwsLogRetention(input: AwsLogRetentionInput): Promise<number> {
	const { logs, retentionDays, signal, log } = input
	let set = 0
	for (const prefix of AWS_CONTROL_LOG_GROUP_PREFIXES) {
		for (const group of await logs.listLogGroups(prefix, signal)) {
			if (group.retentionDays === retentionDays) continue
			await logs.setRetention(group.name, retentionDays, signal)
			set += 1
		}
	}
	log(
		set === 0
			? `aws: every application and namespace log group keeps its events ${retentionDays} days`
			: `aws: set ${set} application and namespace log groups to keep their events ${retentionDays} days`,
	)
	return set
}
